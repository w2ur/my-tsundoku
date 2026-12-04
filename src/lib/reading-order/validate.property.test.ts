// @vitest-environment node
import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import { validateResult } from "./validate";
import type { ShelfBook } from "./types";

const pile = new Map<string, ShelfBook>();
for (let i = 1; i <= 12; i++) {
  pile.set(`p${String(i).padStart(2, "0")}`, {
    id: `book-${i}`,
    title: `T${i}`,
    author: "A",
    stage: "tsundoku",
    isReading: i % 4 === 0, // p04, p08, p12 are being read
    createdAt: 0,
  });
}
const allowed = new Set([...pile.values()].filter((b) => !b.isReading).map((b) => b.id));

// Hostile ids: pile ids, being-read ids, ids outside the pile, non-strings.
const arbId = fc.oneof(
  fc.constantFrom(...pile.keys()),
  fc.constantFrom("x99", "p00", "p13", "", "__proto__", "book-1", "constructor"),
  fc.string(),
  fc.integer(),
  fc.constant(null),
);
const arbBasis = fc.oneof(
  fc.constantFrom("cycle", "prerequis", "dialogue", "respiration", "suite_lecture_en_cours", "autre"),
  fc.string(),
  fc.integer(),
);
const arbNext = fc.oneof(
  fc.record({ id: arbId, reason: fc.string({ maxLength: 600 }), basis: arbBasis }),
  fc.jsonValue(),
);
const arbThread = fc.oneof(
  fc.record({ title: fc.string(), ids: fc.array(arbId, { maxLength: 8 }), why: fc.string() }),
  fc.jsonValue(),
);
const arbRaw = fc.oneof(
  fc.record({
    next: fc.array(arbNext, { maxLength: 30 }),
    threads: fc.array(arbThread, { maxLength: 8 }),
    unknown: fc.array(arbId, { maxLength: 20 }),
  }),
  fc.jsonValue(),
);

describe("validateResult properties", () => {
  it("every bookId in the result belongs to the submitted pile and is not being read", () => {
    fc.assert(
      fc.property(arbRaw, (raw) => {
        const r = validateResult(raw, pile);
        const ids = [
          ...r.next.map((n) => n.bookId),
          ...r.threads.flatMap((t) => t.bookIds),
          ...r.unknown,
        ];
        expect(ids.every((id) => allowed.has(id))).toBe(true);
        expect(new Set(r.next.map((n) => n.bookId)).size).toBe(r.next.length);
        expect(r.next.length).toBeLessThanOrEqual(10);
        expect(r.threads.length).toBeLessThanOrEqual(3);
        expect(r.threads.every((t) => t.bookIds.length >= 2 && t.bookIds.length <= 4)).toBe(true);
        expect(r.next.every((n) => n.reason.length <= 240)).toBe(true);
        const placed = new Set([...r.next.map((n) => n.bookId), ...r.threads.flatMap((t) => t.bookIds)]);
        expect(r.unknown.some((id) => placed.has(id))).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  it("never throws on arbitrary JSON", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (raw) => {
        expect(() => validateResult(raw, pile)).not.toThrow();
      }),
      { numRuns: 500 },
    );
  });
});
