import Anthropic from "@anthropic-ai/sdk";

export type ModelErrorKind = "refusal" | "max_tokens" | "timeout" | "bad_output" | "api" | "unexpected";

/**
 * The only error the route sees from the model call. Messages are fixed text:
 * never the SDK's message and never the request, which holds the reader's shelf.
 */
export class ModelError extends Error {
  readonly kind: ModelErrorKind;
  /** HTTP status of an API error, for the log. */
  readonly status?: number;
  /** The API's error type string (for instance `invalid_request_error`), for the log. */
  readonly errorType?: string;
  /** Class name of an unexpected throw, for the log. Never its message. */
  readonly errorClass?: string;
  constructor(
    kind: ModelErrorKind,
    message: string,
    detail: { status?: number; errorType?: string; errorClass?: string } = {},
  ) {
    super(message);
    this.name = "ModelError";
    this.kind = kind;
    this.status = detail.status;
    this.errorType = detail.errorType;
    this.errorClass = detail.errorClass;
  }
}

const MODEL = "claude-sonnet-5-5";

/** One paid request, never retried: a retry would double the bill on a slow answer. */
export async function callModel(
  input: { system: string; user: string; schema: object },
  cfg: { apiKey: string },
): Promise<{
  raw: unknown;
  usage: { input: number; output: number };
  /** The model that answered, as the response names it. */
  model: string;
  /** True when the response shows a server-side fallback attempt ran. */
  fallback: boolean;
}> {
  const client = new Anthropic({ apiKey: cfg.apiKey, maxRetries: 0, timeout: 50_000 });

  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 6000,
      system: input.system,
      messages: [{ role: "user", content: input.user }],
      output_config: {
        effort: "medium",
        format: { type: "json_schema", schema: input.schema as Record<string, unknown> },
      },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
  } catch (error) {
    if (error instanceof Anthropic.APIConnectionTimeoutError) {
      throw new ModelError("timeout", "Model call timed out");
    }
    if (error instanceof Anthropic.APIError) {
      const { status } = error;
      const errorType = typeof error.type === "string" ? error.type : undefined;
      throw new ModelError("api", status ? `Model call failed (status ${status})` : "Model call failed", {
        status,
        errorType,
      });
    }
    throw new ModelError("unexpected", "Model call failed", {
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
    });
  }

  if (response.stop_reason === "refusal") throw new ModelError("refusal", "Model refused the request");
  if (response.stop_reason === "max_tokens") throw new ModelError("max_tokens", "Model answer was cut off");

  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ModelError("bad_output", "Model answer is not valid JSON");
  }

  // `usage.iterations` lists one entry per attempt: `message` for an attempt that ran on the
  // requested model (a declined one included), `fallback_message` for the fallback model that
  // served the answer. The top-level counts are used when the list is absent or empty.
  const attempts = (response.usage.iterations ?? []).filter(
    (entry) => entry.type === "message" || entry.type === "fallback_message",
  );
  const usage =
    attempts.length > 0
      ? {
          input: attempts.reduce((sum, entry) => sum + entry.input_tokens, 0),
          output: attempts.reduce((sum, entry) => sum + entry.output_tokens, 0),
        }
      : { input: response.usage.input_tokens, output: response.usage.output_tokens };
  const fallback = attempts.some((entry) => entry.type === "fallback_message");

  return { raw, usage, model: response.model, fallback };
}
