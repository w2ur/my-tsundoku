// @vitest-environment node
import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import { parseRequest, PROMPT_LIMITS } from "./request-guard";
import { buildModelInput } from "./prompt";

const NOW = 1_800_000_000_000;
// Each case builds a shelf of up to thousands of books and bisects it: seconds of work when the
// whole suite runs in parallel, so these two tests carry their own timeout.
const SLOW = 30_000;

const book = (i: number) =>
  fc.record({
    title: fc.string({ unit: "binary", maxLength: 500 }),
    author: fc.string({ unit: "binary", maxLength: 300 }),
    stage: fc.constantFrom("tsundoku", "bibliotheque", "revendre"),
    isReading: fc.boolean(),
    createdAt: fc.integer({ min: 0, max: NOW }),
  }).map((b) => ({ id: `b${i}`, ...b }));

const body = fc
  .integer({ min: 0, max: 400 })
  .chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => book(i))))
  .map((books) => ({ books }));

describe("parseRequest (property)", () => {
  it("for any valid body, an accepted request's user text stays within the ceiling", () => {
    fc.assert(
      fc.property(body, (b) => {
        const r = parseRequest(b, NOW);
        if (r.ok) {
          expect(buildModelInput(r.books, NOW).user.length).toBeLessThanOrEqual(PROMPT_LIMITS.userChars);
          expect(r.books.filter((x) => x.stage === "tsundoku" && !x.isReading).length).toBeGreaterThanOrEqual(2);
        } else {
          expect(r.error).toBe("pile_too_small");
        }
      }),
      { numRuns: 60 },
    );
  }, SLOW);

  it("invalid entries mixed in never throw and never come back as books", () => {
    const invalid = fc.oneof(
      fc.jsonValue(),
      fc.record({
        id: fc.oneof(fc.string(), fc.integer(), fc.constant(null)),
        title: fc.oneof(fc.string({ maxLength: 500 }), fc.integer()),
        author: fc.oneof(fc.string({ maxLength: 300 }), fc.integer()),
        stage: fc.oneof(fc.constantFrom("tsundoku", "bibliotheque", "revendre", "a_acheter"), fc.string()),
        isReading: fc.oneof(fc.boolean(), fc.string()),
        createdAt: fc.oneof(fc.integer(), fc.double(), fc.string()),
      }),
    );
    fc.assert(
      fc.property(body, fc.array(invalid, { maxLength: 20 }), (b, junk) => {
        const books = [...junk, ...b.books];
        let r: ReturnType<typeof parseRequest> | undefined;
        expect(() => { r = parseRequest({ books }, NOW); }).not.toThrow();
        if (r?.ok) {
          const ids = r.books.map((x) => x.id);
          expect(new Set(ids).size).toBe(ids.length);
          for (const x of r.books) {
            expect(typeof x.id === "string" && x.id !== "").toBe(true);
            expect(["tsundoku", "bibliotheque", "revendre"]).toContain(x.stage);
            expect(typeof x.isReading).toBe("boolean");
            expect(Number.isFinite(x.createdAt)).toBe(true);
            expect(Array.from(x.title).length).toBeLessThanOrEqual(PROMPT_LIMITS.title);
            expect(Array.from(x.author).length).toBeLessThanOrEqual(PROMPT_LIMITS.author);
          }
          expect(r.skipped).toBeGreaterThanOrEqual(0);
        } else if (r) {
          expect(["pile_too_small", "bad_request"]).toContain(r.error);
        }
      }),
      { numRuns: 60 },
    );
  }, SLOW);
});
