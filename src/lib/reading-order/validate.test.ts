// @vitest-environment node
import { describe, it, expect } from "vitest";
import { validateResult } from "./validate";
import type { ShelfBook } from "./types";

function mk(n: number, reading: number[] = []): Map<string, ShelfBook> {
  const m = new Map<string, ShelfBook>();
  for (let i = 1; i <= n; i++) {
    const s = `p${String(i).padStart(2, "0")}`;
    m.set(s, {
      id: `book-${i}`,
      title: `T${i}`,
      author: "A",
      stage: "tsundoku",
      isReading: reading.includes(i),
      createdAt: 0,
    });
  }
  return m;
}
const nx = (id: string, extra: object = {}) => ({ id, reason: "r", basis: "cycle", ...extra });

describe("validateResult", () => {
  it("maps short ids to app book ids", () => {
    const r = validateResult({ next: [nx("p02")], threads: [], unknown: [] }, mk(3));
    expect(r.next).toEqual([{ bookId: "book-2", reason: "r", basis: "cycle" }]);
  });

  it("drops an id that was not in the submitted pile", () => {
    const r = validateResult({ next: [nx("x99"), nx("p01")], threads: [], unknown: [] }, mk(3));
    expect(r.next.map((n) => n.bookId)).toEqual(["book-1"]);
  });

  it("drops a book marked as being read", () => {
    const r = validateResult({ next: [nx("p01"), nx("p02")], threads: [], unknown: ["p01"] }, mk(3, [1]));
    expect(r.next.map((n) => n.bookId)).toEqual(["book-2"]);
    expect(r.unknown).toEqual([]);
  });

  // Regression: cff1bff — one book could be both suggested and listed as "not recognised".
  it("an id in both next and unknown is kept in next only", () => {
    const r = validateResult({ next: [nx("p01")], threads: [], unknown: ["p01", "p02"] }, mk(3));
    expect(r.next.map((n) => n.bookId)).toEqual(["book-1"]);
    expect(r.unknown).toEqual(["book-2"]);
  });

  it("an id in both a thread and unknown is kept in the thread only", () => {
    const r = validateResult({ next: [], threads: [{ title: "F", ids: ["p01", "p02"], why: "w" }], unknown: ["p02", "p03"] }, mk(3));
    expect(r.unknown).toEqual(["book-3"]);
  });

  it("drops a duplicate", () => {
    const r = validateResult({ next: [nx("p01"), nx("p01"), nx("p02")], threads: [], unknown: [] }, mk(3));
    expect(r.next.map((n) => n.bookId)).toEqual(["book-1", "book-2"]);
  });

  it("caps next at 10 and threads at 3", () => {
    const pile = mk(30);
    const ids = [...pile.keys()];
    const threads = Array.from({ length: 5 }, (_, i) => ({
      title: `F${i}`,
      ids: [ids[i * 2], ids[i * 2 + 1]],
      why: "w",
    }));
    const r = validateResult({ next: ids.map((id) => nx(id)), threads, unknown: [] }, pile);
    expect(r.next).toHaveLength(10);
    expect(r.threads).toHaveLength(3);
  });

  it("keeps a thread only if 2 to 4 valid ids remain", () => {
    const t = (ids: string[]) => ({ title: "t", ids, why: "w" });
    const r = validateResult(
      {
        next: [],
        threads: [
          t(["p01"]), // 1 -> dropped
          t(["p01", "x99"]), // 1 valid -> dropped
          t(["p01", "p02"]), // 2 -> kept
          t(["p03", "p04", "p05", "p06", "p07"]), // 5 -> dropped
        ],
        unknown: [],
      },
      mk(8),
    );
    expect(r.threads).toEqual([{ title: "t", bookIds: ["book-1", "book-2"], why: "w" }]);
  });

  it("maps an unknown basis to autre", () => {
    const r = validateResult(
      { next: [nx("p01", { basis: "magie" }), nx("p02", { basis: "dialogue" })], threads: [], unknown: [] },
      mk(3),
    );
    expect(r.next.map((n) => n.basis)).toEqual(["autre", "dialogue"]);
  });

  it("unknown keeps pile ids only", () => {
    const r = validateResult({ next: [], threads: [], unknown: ["p01", "x99", "p01", 5, "p02"] }, mk(3));
    expect(r.unknown).toEqual(["book-1", "book-2"]);
  });

  it("cuts a reason at 240 characters", () => {
    const r = validateResult({ next: [nx("p01", { reason: "é".repeat(500) })], threads: [], unknown: [] }, mk(2));
    expect(r.next[0].reason).toHaveLength(240);
  });

  it("returns an empty result for null, a string, an array", () => {
    for (const raw of [null, "texte", [], 42, undefined]) {
      expect(validateResult(raw, mk(3))).toEqual({ next: [], threads: [], unknown: [] });
    }
  });

  it("ignores malformed entries", () => {
    const r = validateResult({ next: [null, "p01", { id: 3 }, nx("p02")], threads: "x", unknown: {} }, mk(3));
    expect(r.next.map((n) => n.bookId)).toEqual(["book-2"]);
    expect(r.threads).toEqual([]);
    expect(r.unknown).toEqual([]);
  });
});
