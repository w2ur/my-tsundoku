import type { Basis, ReadingOrderResult, ShelfBook } from "./types";

const BASES: ReadonlySet<string> = new Set<Basis>([
  "cycle",
  "prerequis",
  "dialogue",
  "respiration",
  "suite_lecture_en_cours",
  "autre",
]);

const MAX_NEXT = 10;
const MAX_THREADS = 3;
const MIN_THREAD = 2;
const MAX_THREAD = 4;
const MAX_REASON = 240;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cut(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  if (v.length <= max) return v;
  let s = v.slice(0, max);
  // Never leave half of a surrogate pair at the cut.
  const last = s.charCodeAt(s.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1);
  return s;
}

/**
 * Turns whatever the model returned into a result that can only name books of
 * the submitted pile that are not being read. Never throws.
 */
export function validateResult(
  raw: unknown,
  shortToBook: Map<string, ShelfBook>,
): ReadingOrderResult {
  const out: ReadingOrderResult = { next: [], threads: [], unknown: [] };
  if (!isRecord(raw)) return out;

  const resolve = (short: unknown): ShelfBook | null => {
    if (typeof short !== "string") return null;
    const b = shortToBook.get(short);
    return b && !b.isReading ? b : null;
  };

  const seen = new Set<string>();
  if (Array.isArray(raw.next)) {
    for (const item of raw.next) {
      if (out.next.length >= MAX_NEXT) break;
      if (!isRecord(item)) continue;
      const b = resolve(item.id);
      if (!b || seen.has(b.id)) continue;
      seen.add(b.id);
      out.next.push({
        bookId: b.id,
        reason: cut(item.reason, MAX_REASON),
        basis: typeof item.basis === "string" && BASES.has(item.basis) ? (item.basis as Basis) : "autre",
      });
    }
  }

  if (Array.isArray(raw.threads)) {
    for (const item of raw.threads) {
      if (out.threads.length >= MAX_THREADS) break;
      if (!isRecord(item) || !Array.isArray(item.ids)) continue;
      const ids: string[] = [];
      for (const short of item.ids) {
        const b = resolve(short);
        if (b && !ids.includes(b.id)) ids.push(b.id);
      }
      if (ids.length < MIN_THREAD || ids.length > MAX_THREAD) continue;
      out.threads.push({ title: cut(item.title, 120), bookIds: ids, why: cut(item.why, MAX_REASON) });
    }
  }

  if (Array.isArray(raw.unknown)) {
    // A book already suggested or placed in a thread is not also "not recognised".
    const known = new Set<string>([...out.next.map((n) => n.bookId), ...out.threads.flatMap((t) => t.bookIds)]);
    for (const short of raw.unknown) {
      const b = resolve(short);
      if (b && !known.has(b.id)) {
        known.add(b.id);
        out.unknown.push(b.id);
      }
    }
  }

  return out;
}
