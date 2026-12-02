import { db } from "../db";
import { supabase } from "../supabase";
import type { Book, Stage } from "../types";
import type { ReadingOrderResult, ShelfBook } from "./types";

const ENDPOINT = "/api/reading-order";
const LAST_KEY = "readingOrder:last";
/** Past this, the browser gives up: the server's own model call ends well before. */
const CLIENT_TIMEOUT_MS = 70_000;
/** The only piles the route accepts; the wish list never leaves the device. */
const SENDABLE_STAGES: ReadonlySet<Stage> = new Set<Stage>(["tsundoku", "bibliotheque", "revendre"]);

export type ReadingOrderErrorKind = "pile_too_small" | "offline" | "failed";

export class ReadingOrderError extends Error {
  readonly kind: ReadingOrderErrorKind;
  constructor(kind: ReadingOrderErrorKind) {
    super(kind);
    this.name = "ReadingOrderError";
    this.kind = kind;
  }
}

export interface ReadingOrderAnswer {
  result: ReadingOrderResult;
  truncated: boolean;
}

export interface StoredReadingOrder extends ReadingOrderAnswer {
  at: number;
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
  if (!response.ok) return false;
  const body: unknown = await response.json();
  return typeof body === "object" && body !== null && (body as { enabled?: unknown }).enabled === true;
}

/**
 * One GET per page load for a signed-in user (the promise is kept per user id).
 * False on any error, and a failed check is not remembered, so a later mount retries.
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

function isAnswer(value: unknown): value is ReadingOrderAnswer {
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
      body: JSON.stringify({ books: books.filter((b) => SENDABLE_STAGES.has(b.stage)).map(toShelfBook) }),
      cache: "no-store",
      signal: controller.signal,
    });

    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      const code = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : null;
      throw new ReadingOrderError(response.status === 400 && code === "pile_too_small" ? "pile_too_small" : "failed");
    }
    const body: unknown = await response.json();
    if (!isAnswer(body)) throw new ReadingOrderError("failed");
    return { result: body.result, truncated: body.truncated };
  } catch (error) {
    if (error instanceof ReadingOrderError) throw error;
    const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    if (!aborted && (navigator.onLine === false || error instanceof TypeError)) throw new ReadingOrderError("offline");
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
