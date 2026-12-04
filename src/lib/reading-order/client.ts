import { db } from "../db";
import { supabase } from "../supabase";
import type { Book, Stage } from "../types";
import { SENDABLE_STAGES, type ReadingOrderResult, type ShelfBook } from "./types";

const ENDPOINT = "/api/reading-order";
const LAST_KEY = "readingOrder:last";
const CONSENT_PREFIX = "readingOrder:consent:";
/** Past this, the browser gives up: the server's own model call ends well before. */
const CLIENT_TIMEOUT_MS = 70_000;

export type ReadingOrderErrorKind = "pile_too_small" | "offline" | "failed" | "quota_user" | "quota_global";

export class ReadingOrderError extends Error {
  readonly kind: ReadingOrderErrorKind;
  /** Requests left today, when the server said so (a 502 carries it). */
  readonly remaining?: number;
  constructor(kind: ReadingOrderErrorKind, remaining?: number) {
    super(kind);
    this.name = "ReadingOrderError";
    this.kind = kind;
    this.remaining = remaining;
  }
}

export interface StoredAnswer {
  result: ReadingOrderResult;
  truncated: boolean;
}

/** What the route answers. The count is shown for the answer just received, never stored. */
export interface ReadingOrderAnswer extends StoredAnswer {
  remaining: number;
}

export interface StoredReadingOrder extends StoredAnswer {
  at: number;
}

/** The signed-in account's id, or null. */
export async function currentUserId(): Promise<string | null> {
  return (await accessToken())?.userId ?? null;
}

export async function hasConsent(userId: string): Promise<boolean> {
  if (!db) return false;
  try {
    const row = await db.settings.get(CONSENT_PREFIX + userId);
    const value: unknown = row?.value;
    return typeof value === "object" && value !== null && typeof (value as { at?: unknown }).at === "number";
  } catch {
    return false;
  }
}

export async function giveConsent(userId: string): Promise<void> {
  if (!db) return;
  await db.settings.put({ key: CONSENT_PREFIX + userId, value: { at: Date.now() } });
}

async function accessToken(): Promise<{ token: string; userId: string } | null> {
  if (!supabase) return null;
  const {
    data: { session },
  } = await supabase.auth.getSession();
  return session ? { token: session.access_token, userId: session.user.id } : null;
}

let enabledCache: { userId: string; promise: Promise<boolean> } | null = null;

/** Forgets the memoised answer: on sign-out, and between tests. */
export function resetReadingOrderEnabled(): void {
  enabledCache = null;
}

async function fetchEnabled(token: string): Promise<boolean> {
  const response = await fetch(ENDPOINT, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  // Only a 200 is final. Anything else (a 401 from the server's session-check timeout, a 5xx) is a
  // failed check, so it throws and the entry is forgotten.
  if (!response.ok) throw new Error("check failed");
  const body: unknown = await response.json();
  return typeof body === "object" && body !== null && (body as { enabled?: unknown }).enabled === true;
}

/**
 * One GET per page load for a signed-in user (the promise is kept per user id).
 * False on any error. Only a 200 answer is remembered until the page is reloaded; a
 * rejected request, a 401 and any other status are forgotten, so a later mount asks again.
 */
export async function isReadingOrderEnabled(): Promise<boolean> {
  try {
    const session = await accessToken();
    if (!session) {
      enabledCache = null;
      return false;
    }
    if (enabledCache?.userId === session.userId) return enabledCache.promise;
    const attempt = fetchEnabled(session.token);
    const entry = { userId: session.userId, promise: attempt.catch(() => false) };
    enabledCache = entry;
    attempt.catch(() => {
      if (enabledCache === entry) enabledCache = null;
    });
    return entry.promise;
  } catch {
    return false;
  }
}

function toShelfBook(book: Book): ShelfBook {
  return {
    id: book.id,
    title: book.title,
    author: book.author,
    stage: book.stage,
    isReading: Boolean(book.isReading),
    createdAt: book.createdAt,
  };
}

function isAnswer(value: unknown): value is StoredAnswer {
  if (typeof value !== "object" || value === null) return false;
  const { result, truncated } = value as { result?: Partial<ReadingOrderResult>; truncated?: unknown };
  return (
    typeof truncated === "boolean" &&
    typeof result === "object" &&
    result !== null &&
    Array.isArray(result.next) &&
    Array.isArray(result.threads) &&
    Array.isArray(result.unknown)
  );
}

/** Asks the route for a reading order. Sends title, author, pile, reading flag and date only. */
export async function requestReadingOrder(books: Book[], signal: AbortSignal): Promise<ReadingOrderAnswer> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, CLIENT_TIMEOUT_MS);
  try {
    const session = await accessToken();
    if (!session) throw new ReadingOrderError("failed");

    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        books: books.filter((b) => (SENDABLE_STAGES as readonly Stage[]).includes(b.stage)).map(toShelfBook),
        consent: true,
      }),
      cache: "no-store",
      signal: controller.signal,
    });

    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      const code = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : null;
      if (response.status === 429 && (code === "quota_user" || code === "quota_global")) {
        throw new ReadingOrderError(code);
      }
      if (response.status === 400 && code === "pile_too_small") throw new ReadingOrderError("pile_too_small");
      const left = typeof body === "object" && body !== null ? (body as { remaining?: unknown }).remaining : undefined;
      throw new ReadingOrderError("failed", response.status === 502 && typeof left === "number" ? left : undefined);
    }
    const body: unknown = await response.json();
    const remaining = typeof body === "object" && body !== null ? (body as { remaining?: unknown }).remaining : undefined;
    if (!isAnswer(body) || typeof remaining !== "number") throw new ReadingOrderError("failed");
    return { result: body.result, truncated: body.truncated, remaining };
  } catch (error) {
    if (error instanceof ReadingOrderError) throw error;
    const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    // Only the browser's own word makes it offline: a fetch killed while online (a phone that slept
    // mid-call) also throws a TypeError, and "no connection" would be false.
    if (!aborted && navigator.onLine === false) throw new ReadingOrderError("offline");
    throw new ReadingOrderError("failed");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

export async function getLast(): Promise<StoredReadingOrder | null> {
  if (!db) return null;
  try {
    const row = await db.settings.get(LAST_KEY);
    const value: unknown = row?.value;
    if (!isAnswer(value)) return null;
    const at = (value as { at?: unknown }).at;
    if (typeof at !== "number") return null;
    return { at, result: value.result, truncated: value.truncated };
  } catch {
    return null;
  }
}

export async function setLast(value: StoredReadingOrder): Promise<void> {
  if (!db) return;
  await db.settings.put({ key: LAST_KEY, value });
}
