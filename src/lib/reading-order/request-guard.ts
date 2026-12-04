import { BOOK_LIMITS } from "../book-validation";
import { buildModelInput } from "./prompt";
import { SENDABLE_STAGES, type ShelfBook } from "./types";

/** Ceiling of one model call: per-field cuts and the size of the user text (UTF-16 units). */
export const PROMPT_LIMITS = { title: 150, author: 80, userChars: 60_000 } as const;

/** More books than this is refused without being looked at. */
const MAX_BOOKS = 5_000;

export type ParseResult =
  | { ok: true; books: ShelfBook[]; truncated: boolean; skipped: number }
  | { ok: false; status: 400; error: "bad_request" | "pile_too_small" };

const bad = (): ParseResult => ({ ok: false, status: 400, error: "bad_request" });

function cut(value: string, max: number): string {
  const points = Array.from(value);
  return points.length > max ? points.slice(0, max).join("") : value;
}

function isStage(v: unknown): v is ShelfBook["stage"] {
  return typeof v === "string" && (SENDABLE_STAGES as readonly string[]).includes(v);
}

function readBook(raw: unknown): ShelfBook | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id === "") return null;
  if (typeof r.title !== "string" || typeof r.author !== "string") return null;
  if (!isStage(r.stage)) return null;
  if (typeof r.isReading !== "boolean") return null;
  if (typeof r.createdAt !== "number" || !Number.isFinite(r.createdAt)) return null;
  if (Array.from(r.title).length > BOOK_LIMITS.title) return null;
  if (Array.from(r.author).length > BOOK_LIMITS.author) return null;
  return {
    id: r.id,
    title: cut(r.title, PROMPT_LIMITS.title),
    author: cut(r.author, PROMPT_LIMITS.author),
    stage: r.stage,
    isReading: r.isReading,
    createdAt: r.createdAt,
  };
}

/** Books in the order they are given up: resold, then kept, then the pile from its end; readers last in each group. */
function dropOrder(books: ShelfBook[]): ShelfBook[] {
  const oldestFirst = (a: ShelfBook, b: ShelfBook) => a.createdAt - b.createdAt;
  const group = (stage: ShelfBook["stage"], newestSubmittedFirst: boolean) => {
    const g = books.filter((b) => b.stage === stage);
    const sorted = newestSubmittedFirst ? g.reverse() : g.sort(oldestFirst);
    return [...sorted.filter((b) => !b.isReading), ...sorted.filter((b) => b.isReading)];
  };
  return [...group("revendre", false), ...group("bibliotheque", false), ...group("tsundoku", true)];
}

const textLength = (books: ShelfBook[], now: number) => buildModelInput(books, now).user.length;

const eligible = (books: ShelfBook[]) =>
  books.filter((b) => b.stage === "tsundoku" && !b.isReading).length;

export function parseRequest(body: unknown, now: number): ParseResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return bad();
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "books") return bad();
  const list = (body as { books: unknown }).books;
  if (!Array.isArray(list) || list.length > MAX_BOOKS) return bad();

  // An invalid entry (or a repeated id) is skipped, not fatal: one bad book must not shut the reader out.
  const books: ShelfBook[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const raw of list) {
    const b = readBook(raw);
    if (!b || seen.has(b.id)) {
      skipped += 1;
      continue;
    }
    seen.add(b.id);
    books.push(b);
  }

  let kept = books;
  let truncated = false;

  if (textLength(books, now) > PROMPT_LIMITS.userChars) {
    truncated = true;
    // Removing a book always shortens the text, so the number of books given up is
    // searched by bisection: the smallest prefix of the drop order that fits.
    // About log2(n) real builds, never one per book, and no hand-kept line arithmetic.
    const order = dropOrder(books);
    let lo = 1; // dropping 0 books does not fit
    let hi = order.length; // dropping all of them always fits
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const gone = new Set(order.slice(0, mid).map((b) => b.id));
      if (textLength(books.filter((b) => !gone.has(b.id)), now) <= PROMPT_LIMITS.userChars) hi = mid;
      else lo = mid + 1;
    }
    const gone = new Set(order.slice(0, lo).map((b) => b.id));
    kept = books.filter((b) => !gone.has(b.id));
  }

  if (eligible(kept) < 2) return { ok: false, status: 400, error: "pile_too_small" };
  return { ok: true, books: kept, truncated, skipped };
}
