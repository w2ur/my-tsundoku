// @vitest-environment node
import { describe, it, expect } from "vitest";
import { parseRequest, PROMPT_LIMITS } from "./request-guard";
import { buildModelInput } from "./prompt";

const NOW = 1_800_000_000_000;
type Stage = "tsundoku" | "bibliotheque" | "revendre";
const mk = (i: number, over: Record<string, unknown> = {}) => ({
  id: `b${i}`,
  title: `Titre ${i}`,
  author: "Auteur",
  stage: "tsundoku" as Stage,
  isReading: false,
  createdAt: NOW - i * 864e5,
  ...over,
});
const pile = (n: number) => Array.from({ length: n }, (_, i) => mk(i));

describe("parseRequest", () => {
  // Changed intent: a 10,000-character title used to fail the whole request; it now only skips that book
  // (see the skipped-book tests below). The body-level checks stay fatal.
  it("rejects a non-object and a missing list", () => {
    for (const body of [null, 5, "x", [], {}, { books: "x" }, { books: [], extra: 1 }]) {
      expect(parseRequest(body, NOW)).toEqual({ ok: false, status: 400, error: "bad_request" });
    }
  });

  // Changed intent: one malformed book used to answer 400 bad_request, so the reader could never get an
  // answer again; it is now skipped and counted.
  it("skips malformed books: wrong types, empty or duplicate id, bad stage, non-finite date", () => {
    const cases = [
      mk(1, { id: "" }),
      mk(1, { id: 3 }),
      mk(1, { stage: "a_acheter" }),
      mk(1, { stage: "x" }),
      mk(1, { createdAt: Infinity }),
      mk(1, { createdAt: "0" }),
      mk(1, { isReading: "no" }),
      mk(1, { title: 4 }),
      null,
    ];
    for (const c of cases) {
      const r = parseRequest({ books: [...pile(3), c] }, NOW);
      expect(r).toMatchObject({ ok: true, skipped: 1, truncated: false });
      if (r.ok) expect(r.books).toHaveLength(3);
    }
    const dup = parseRequest({ books: [mk(1), mk(2), mk(1)] }, NOW);
    expect(dup).toMatchObject({ ok: true, skipped: 1 });
  });

  // Regression: cff1bff — one over-limit book made parseRequest answer 400 bad_request on every attempt.
  it("a book with an over-limit title is skipped and the rest is kept", () => {
    const r = parseRequest({ books: [...pile(3), mk(9, { title: "a".repeat(10_000) })] }, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.skipped).toBe(1);
    expect(r.books.map((b) => b.id)).toEqual(["b0", "b1", "b2"]);
  });

  it("a book with a non-finite createdAt is skipped", () => {
    const r = parseRequest({ books: [...pile(3), mk(9, { createdAt: Infinity }), mk(8, { createdAt: Number.NaN })] }, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.skipped).toBe(2);
    expect(r.books).toHaveLength(3);
  });

  it("skipping below the minimum pile answers pile_too_small", () => {
    const r = parseRequest({ books: [mk(1), mk(2, { title: "a".repeat(10_000) }), mk(3, { stage: "x" })] }, NOW);
    expect(r).toEqual({ ok: false, status: 400, error: "pile_too_small" });
  });

  it("counts nothing as skipped on a clean request", () => {
    expect(parseRequest({ books: pile(3) }, NOW)).toMatchObject({ ok: true, skipped: 0 });
  });

  it("rejects more than 5,000 books", () => {
    expect(parseRequest({ books: pile(5001) }, NOW)).toMatchObject({ ok: false, error: "bad_request" });
  });

  it("rejects a pile with fewer than two eligible books with pile_too_small", () => {
    expect(parseRequest({ books: [mk(1)] }, NOW)).toEqual({ ok: false, status: 400, error: "pile_too_small" });
    expect(parseRequest({ books: [mk(1), mk(2, { isReading: true }), mk(3, { stage: "bibliotheque" })] }, NOW)).toMatchObject({
      ok: false,
      error: "pile_too_small",
    });
  });

  it("leaves a small request whole with truncated: false, cutting long fields", () => {
    const books = [...pile(4), mk(7, { title: "t".repeat(400), author: "a".repeat(200) })];
    const r = parseRequest({ books }, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.truncated).toBe(false);
    expect(r.books).toHaveLength(5);
    expect(Array.from(r.books[4].title)).toHaveLength(PROMPT_LIMITS.title);
    expect(Array.from(r.books[4].author)).toHaveLength(PROMPT_LIMITS.author);
  });

  it("a 1,000-book request of 500-character CJK titles stays within the ceiling and is truncated", () => {
    const stages: Stage[] = ["tsundoku", "bibliotheque", "revendre"];
    const books = Array.from({ length: 1000 }, (_, i) => mk(i, { title: "書".repeat(500), stage: stages[i % 3] }));
    // control: without the guard the text is far over the ceiling
    const raw = buildModelInput(books.map((b) => ({ ...b, title: Array.from(b.title).slice(0, 150).join("") })), NOW);
    expect(raw.user.length).toBeGreaterThan(PROMPT_LIMITS.userChars);
    const r = parseRequest({ books }, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.truncated).toBe(true);
    expect(buildModelInput(r.books, NOW).user.length).toBeLessThanOrEqual(PROMPT_LIMITS.userChars);
  });

  it("drops resold books (oldest first), then library books, before any pile book", () => {
    const filler = "x".repeat(140);
    const mkStage = (stage: Stage, n: number, base: number) =>
      Array.from({ length: n }, (_, i) => mk(base + i, { stage, title: `${i}${filler}`, createdAt: base + i }));
    const piled = mkStage("tsundoku", 60, 0);
    // resold alone cannot cover the excess: library books must go too, the pile must not
    const books = [...piled, ...mkStage("bibliotheque", 400, 1000), ...mkStage("revendre", 20, 2000)];
    expect(buildModelInput(books, NOW).user.length).toBeGreaterThan(PROMPT_LIMITS.userChars); // control
    const r = parseRequest({ books }, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.truncated).toBe(true);
    const ids = new Set(r.books.map((x) => x.id));
    expect(r.books.filter((x) => x.stage === "revendre")).toHaveLength(0);
    expect(r.books.filter((x) => x.stage === "tsundoku")).toHaveLength(60);
    const lib = r.books.filter((x) => x.stage === "bibliotheque");
    expect(lib.length).toBeGreaterThan(0);
    expect(lib.length).toBeLessThan(400);
    // oldest first: the survivors are the newest ones
    expect(ids.has("b1399")).toBe(true);
    expect(ids.has("b1000")).toBe(false);
  });

  it("keeps resold books when dropping a few of them is enough, oldest going first", () => {
    const filler = "x".repeat(140);
    const books = [
      ...Array.from({ length: 60 }, (_, i) => mk(i, { title: `${i}${filler}` })),
      ...Array.from({ length: 330 }, (_, i) => mk(2000 + i, { stage: "revendre", title: `${i}${filler}`, createdAt: 2000 + i })),
    ];
    expect(buildModelInput(books, NOW).user.length).toBeGreaterThan(PROMPT_LIMITS.userChars);
    const r = parseRequest({ books }, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const resold = r.books.filter((x) => x.stage === "revendre");
    expect(resold.length).toBeGreaterThan(0);
    expect(resold.length).toBeLessThan(330);
    expect(r.books.some((x) => x.id === "b2329")).toBe(true);
    expect(r.books.some((x) => x.id === "b2000")).toBe(false);
  });

  it("drops pile books from the end of the submitted order once the library is gone", () => {
    const books = Array.from({ length: 600 }, (_, i) => mk(i, { title: "書".repeat(150) }));
    const r = parseRequest({ books }, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.truncated).toBe(true);
    expect(r.books.map((b) => b.id)).toEqual(books.slice(0, r.books.length).map((b) => b.id));
  });

  it("applies pile_too_small to what remains after cutting", () => {
    const books = [mk(1), mk(2), ...Array.from({ length: 400 }, (_, i) => mk(10 + i, { stage: "bibliotheque", title: "書".repeat(150), isReading: true }))];
    const r = parseRequest({ books }, NOW);
    expect(r.ok).toBe(true);
    // books being read in the library go last, but the pile of 2 survives
    if (r.ok) expect(r.books.filter((b) => b.stage === "tsundoku")).toHaveLength(2);
  });

  describe("minimal cut", () => {
    type B = ReturnType<typeof mk>;
    const cjk = (i: number, over: Record<string, unknown> = {}) => mk(i, { title: "書".repeat(150), ...over });
    const stages: Stage[] = ["tsundoku", "bibliotheque", "revendre"];
    // Distinct three-digit ages, so lines of one class have one length and the drop order is unambiguous.
    const mixed = Array.from({ length: 600 }, (_, i) =>
      cjk(i, { stage: stages[i % 3], isReading: i % 17 === 0, createdAt: NOW - (100 + i) * 864e5 }));
    // The book given up last, by the documented order, in each scenario.
    const lastDropped: Array<[string, B[], (dropped: B[]) => B]> = [
      ["600 pile books", Array.from({ length: 600 }, (_, i) => cjk(i)), (d) => d[0]],
      ["5,000 pile books", Array.from({ length: 5000 }, (_, i) => cjk(i)), (d) => d[0]],
      [
        "mixed pile, library and to-sell books",
        mixed,
        (d) => d.filter((b) => b.stage === "bibliotheque" && !b.isReading).sort((x, y) => y.createdAt - x.createdAt)[0],
      ],
    ];
    it.each(lastDropped)("keeps as many books as fit: adding back the next dropped book exceeds the ceiling (%s)", (_n, books, pick) => {
      const r = parseRequest({ books }, NOW);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.truncated).toBe(true);
      const kept = new Set(r.books.map((b) => b.id));
      const dropped = books.filter((b) => !kept.has(b.id));
      if (books === mixed) {
        expect(r.books.some((b) => b.stage === "revendre")).toBe(false);
        expect(dropped.some((b) => b.stage === "bibliotheque")).toBe(true);
      }
      const next = pick(dropped);
      const cutTitle = { ...next, title: Array.from(next.title).slice(0, PROMPT_LIMITS.title).join("") };
      expect(buildModelInput(r.books, NOW).user.length).toBeLessThanOrEqual(PROMPT_LIMITS.userChars);
      expect(buildModelInput([...r.books, cutTitle], NOW).user.length).toBeGreaterThan(PROMPT_LIMITS.userChars);
    });
  });
});
