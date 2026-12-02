import { BOOK_LIMITS } from "../book-validation";
import { buildModelInput } from "./prompt";
import type { ShelfBook } from "./types";

/** Ceiling of one model call: per-field cuts and the size of the user text (UTF-16 units). */
export const PROMPT_LIMITS = { title: 150, author: 80, userChars: 60_000 } as const;

/** More books than this is refused without being looked at. */
const MAX_BOOKS = 5_000;

const STAGES = ["tsundoku", "bibliotheque", "revendre"] as const;
const DAY_MS = 864e5;

export type ParseResult =
  | { ok: true; books: ShelfBook[]; truncated: boolean }
  | { ok: false; status: 400; error: "bad_request" | "pile_too_small" };

const bad = (): ParseResult => ({ ok: false, status: 400, error: "bad_request" });

function cut(value: string, max: number): string {
  const points = Array.from(value);
  return points.length > max ? points.slice(0, max).join("") : value;
}

function isStage(v: unknown): v is ShelfBook["stage"] {
  return typeof v === "string" && (STAGES as readonly string[]).includes(v);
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

/** Characters this book adds to the user text (a slight over-estimate is fine: the result is verified). */
function weight(b: ShelfBook, now: number, idWidth: number): number {
  const base = Array.from(`${b.title} — ${b.author}`).join("").length;
  const days = String(Math.round((now - b.createdAt) / DAY_MS)).length;
  let w = 0;
  if (b.stage === "tsundoku") w += idWidth + 3 + base + 3 + days + 2 + (b.isReading ? 11 : 0);
  else w += base + 1;
  if (b.isReading) w += base + 1;
  return w;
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

const eligible = (books: ShelfBook[]) =>
  books.filter((b) => b.stage === "tsundoku" && !b.isReading).length;

export function parseRequest(body: unknown, now: number): ParseResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return bad();
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "books") return bad();
  const list = (body as { books: unknown }).books;
  if (!Array.isArray(list) || list.length > MAX_BOOKS) return bad();

  const books: ShelfBook[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const b = readBook(raw);
    if (!b || seen.has(b.id)) return bad();
    seen.add(b.id);
    books.push(b);
  }

  let kept = books;
  let user = buildModelInput(kept, now).user;
  let truncated = false;

  if (user.length > PROMPT_LIMITS.userChars) {
    truncated = true;
    const order = dropOrder(books);
    const idWidth = Math.max(2, String(books.length).length);
    const dropped = new Set<string>();
    let next = 0;
    // Drop in chunks sized from per-book weights, then check with one real build; repeat on the remainder.
    while (user.length > PROMPT_LIMITS.userChars && next < order.length) {
      let need = user.length - PROMPT_LIMITS.userChars;
      do {
        const b = order[next++];
        dropped.add(b.id);
        need -= weight(b, now, idWidth);
      } while (need > 0 && next < order.length);
      kept = books.filter((b) => !dropped.has(b.id));
      user = buildModelInput(kept, now).user;
    }
  }

  if (eligible(kept) < 2) return { ok: false, status: 400, error: "pile_too_small" };
  return { ok: true, books: kept, truncated };
}
