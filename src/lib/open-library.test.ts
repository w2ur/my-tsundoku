import { describe, it, expect, vi, beforeEach } from "vitest";
import { searchBooks } from "./open-library";

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("searchBooks", () => {
  it("returns empty array for short queries", async () => {
    const results = await searchBooks("a");
    expect(results).toEqual([]);
  });

  it("sends query with author when provided", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ docs: [] }),
    });
    vi.stubGlobal("fetch", mockFetch);

    await searchBooks("Le Petit Prince", "Saint-Exupéry");

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain(encodeURIComponent("Le Petit Prince Saint-Exupéry"));
  });

  it("sends query without author when not provided", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ docs: [] }),
    });
    vi.stubGlobal("fetch", mockFetch);

    await searchBooks("Le Petit Prince");

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain(encodeURIComponent("Le Petit Prince"));
    expect(calledUrl).not.toContain("Saint");
  });

  it("uses custom limit when provided", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ docs: [] }),
    });
    vi.stubGlobal("fetch", mockFetch);

    await searchBooks("test", undefined, 3);

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain("limit=3");
  });

  it("defaults to limit=5", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ docs: [] }),
    });
    vi.stubGlobal("fetch", mockFetch);

    await searchBooks("test");

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain("limit=5");
  });

  // Regression: 2026-12-22 — the title search had no timeout, so a hanging Open
  // Library kept the search button waiting as long as the browser did.
  it("gives up after a timeout", async () => {
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ docs: [] }),
    });
    vi.stubGlobal("fetch", mockFetch);

    await searchBooks("test");

    expect(timeout).toHaveBeenCalledWith(8000);
    expect(mockFetch.mock.calls[0][1]?.signal).toBe(signal);
  });
});
