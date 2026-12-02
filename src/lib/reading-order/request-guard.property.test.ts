// @vitest-environment node
import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import { parseRequest, PROMPT_LIMITS } from "./request-guard";
import { buildModelInput } from "./prompt";

const NOW = 1_800_000_000_000;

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
  });
});
