import { isAllowed } from "./allowlist";
import type { verifyBearer as VerifyBearer } from "./auth";
import { ModelError, type ModelErrorKind, type callModel as CallModel } from "./model";
import { buildModelInput } from "./prompt";
import { parseRequest } from "./request-guard";
import { validateResult } from "./validate";

/** A body larger than this many characters is refused before it is parsed. */
const MAX_BODY_CHARS = 2_000_000;

export interface HandlerDeps {
  env: Record<string, string | undefined>;
  verifyBearer: typeof VerifyBearer;
  callModel: typeof CallModel;
  now: () => number;
}

type ErrorCode =
  | "server_misconfigured"
  | "bad_request"
  | "pile_too_small"
  | "unauthorized"
  | "forbidden"
  | "model_failed"
  | "internal";

function json(body: unknown, status: number, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

const fail = (error: ErrorCode, status: number) => json({ error }, status);

interface LogFields {
  outcome: string;
  status: number;
  inputTokens?: number;
  outputTokens?: number;
  books?: number;
  truncated?: boolean;
  skipped?: number;
  kind?: ModelErrorKind;
  errorClass?: string;
  model?: string;
  fallback?: boolean;
  returned?: number;
  next?: number;
  upstreamStatus?: number;
  errorType?: string;
}

/**
 * The reading-order endpoint, behind a Supabase session and an allowlist. It
 * fails closed: the model is called only when every check before it cleared.
 * Responses never echo the request or an upstream message, and the single log
 * line per POST carries counts and durations only.
 */
export async function handleReadingOrder(req: Request, deps: HandlerDeps): Promise<Response> {
  // One reading per request: the text measured against the size bound is the text sent.
  const started = deps.now();
  const log = (fields: LogFields) => {
    // One line per POST; a GET is logged only when it ends in an unexpected exception.
    if (req.method !== "POST" && fields.outcome !== "error") return;
    console.info("[reading-order]", { ...fields, ms: deps.now() - started });
  };
  const reply = (error: ErrorCode, status: number, extra: Partial<LogFields> = {}) => {
    log({ outcome: error, status, ...extra });
    return fail(error, status);
  };

  try {
    // The route exports only GET and POST, so this guards other callers of handleReadingOrder.
    if (req.method !== "GET" && req.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405, { Allow: "GET, POST" });
    }

    const { env } = deps;
    const apiKey = env.ANTHROPIC_API_KEY?.trim();
    const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
    const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
    if (!apiKey || !url || !anonKey) return reply("server_misconfigured", 500);

    const session = (header: string | null) => deps.verifyBearer(header, { url, anonKey });

    if (req.method === "GET") {
      const who = await session(req.headers.get("authorization"));
      if (!who) return fail("unauthorized", 401);
      return json({ enabled: isAllowed(who.userId, env.READING_ORDER_USER_IDS) }, 200);
    }

    // POST: body guard first (cheap, no network), then session, then allowlist.
    const text = await req.text();
    if (text.length > MAX_BODY_CHARS) return reply("bad_request", 400);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return reply("bad_request", 400);
    }
    const parsed = parseRequest(body, started);
    if (!parsed.ok) return reply(parsed.error, parsed.status);
    const counts = { books: parsed.books.length, truncated: parsed.truncated, skipped: parsed.skipped };

    const who = await session(req.headers.get("authorization"));
    if (!who) return reply("unauthorized", 401, counts);
    if (!isAllowed(who.userId, env.READING_ORDER_USER_IDS)) return reply("forbidden", 403, counts);

    const { system, user, schema, shortToBook } = buildModelInput(parsed.books, started);
    let answer;
    try {
      answer = await deps.callModel({ system, user, schema }, { apiKey });
    } catch (error) {
      if (error instanceof ModelError) {
        return reply("model_failed", 502, {
          ...counts,
          kind: error.kind,
          upstreamStatus: error.status,
          errorType: error.errorType,
          errorClass: error.errorClass,
        });
      }
      const errorClass = error instanceof Error ? error.constructor.name : typeof error;
      return reply("model_failed", 502, { ...counts, kind: "unexpected", errorClass });
    }

    const result = validateResult(answer.raw, shortToBook);
    const proposed = (answer.raw as { next?: unknown } | null)?.next;
    log({
      outcome: "ok",
      status: 200,
      ...counts,
      model: answer.model,
      fallback: answer.fallback,
      returned: Array.isArray(proposed) ? proposed.length : 0,
      next: result.next.length,
      inputTokens: answer.usage.input,
      outputTokens: answer.usage.output,
    });
    return json({ result, truncated: parsed.truncated }, 200);
  } catch (error) {
    const name = error instanceof Error ? error.constructor.name : typeof error;
    log({ outcome: "error", status: 500, errorClass: name });
    return fail("internal", 500);
  }
}
