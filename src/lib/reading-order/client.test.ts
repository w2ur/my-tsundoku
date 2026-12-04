import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("../supabase", () => ({ supabase: { auth: { getSession } } }));

import {
  isReadingOrderEnabled,
  requestReadingOrder,
  resetReadingOrderEnabled,
  getLast,
  setLast,
  hasConsent,
  giveConsent,
} from "./client";
import { db } from "../db";
import type { Book } from "../types";

const session = (id = "user-1") => ({ data: { session: { access_token: `token-${id}`, user: { id } } } });
const fetchMock = vi.fn();

const book = (over: Partial<Book>): Book => ({
  id: "b1",
  title: "Alpha",
  author: "Author A",
  coverUrl: "https://example.test/cover.jpg",
  stage: "tsundoku",
  position: 3,
  createdAt: 111,
  updatedAt: 222,
  notes: "private note",
  isbn: "9780000000000",
  storeUrl: "https://shop.test/x",
  ...over,
});

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(async () => {
  resetReadingOrderEnabled();
  fetchMock.mockReset();
  getSession.mockReset();
  getSession.mockResolvedValue(session());
  vi.stubGlobal("fetch", fetchMock);
  await db.settings.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe("requestReadingOrder", () => {
  it("sends title, author, stage, reading flag and createdAt only", async () => {
    fetchMock.mockResolvedValue(reply(200, { result: { next: [], threads: [], unknown: [] }, truncated: false, remaining: 1 }));
    const books = [
      book({ id: "b1", isReading: true }),
      book({ id: "b2", stage: "a_acheter" }),
      book({ id: "b3", stage: "revendre" }),
    ];
    await requestReadingOrder(books, new AbortController().signal);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/reading-order");
    expect(init.headers.Authorization).toBe("Bearer token-user-1");
    expect(JSON.parse(init.body)).toEqual({
      consent: true,
      books: [
        { id: "b1", title: "Alpha", author: "Author A", stage: "tsundoku", isReading: true, createdAt: 111 },
        { id: "b3", title: "Alpha", author: "Author A", stage: "revendre", isReading: false, createdAt: 111 },
      ],
    });
  });

  it("maps a 400 pile_too_small to its kind", async () => {
    fetchMock.mockResolvedValue(reply(400, { error: "pile_too_small" }));
    await expect(requestReadingOrder([book({})], new AbortController().signal)).rejects.toMatchObject({
      kind: "pile_too_small",
    });
  });

  it("sends consent true", async () => {
    fetchMock.mockResolvedValue(reply(200, { result: { next: [], threads: [], unknown: [] }, truncated: false, remaining: 0 }));
    await requestReadingOrder([book({})], new AbortController().signal);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).consent).toBe(true);
  });

  it("returns the remaining count of the answer", async () => {
    fetchMock.mockResolvedValue(reply(200, { result: { next: [], threads: [], unknown: [] }, truncated: false, remaining: 1 }));
    await expect(requestReadingOrder([book({})], new AbortController().signal)).resolves.toMatchObject({ remaining: 1 });
  });

  it.each([
    ["quota_user", "quota_user"],
    ["quota_global", "quota_global"],
  ])("maps a 429 %s to its kind", async (code, kind) => {
    fetchMock.mockResolvedValue(reply(429, { error: code }));
    await expect(requestReadingOrder([book({})], new AbortController().signal)).rejects.toMatchObject({ kind });
  });

  it("maps a 429 with an unknown code to failed", async () => {
    fetchMock.mockResolvedValue(reply(429, { error: "other" }));
    await expect(requestReadingOrder([book({})], new AbortController().signal)).rejects.toMatchObject({ kind: "failed" });
  });

  it("maps a 503 quota_unavailable and consent_required to failed", async () => {
    for (const [status, error] of [[503, "quota_unavailable"], [400, "consent_required"]] as const) {
      fetchMock.mockResolvedValue(reply(status, { error }));
      await expect(requestReadingOrder([book({})], new AbortController().signal)).rejects.toMatchObject({ kind: "failed" });
    }
  });

  it("carries the remaining count of a 502", async () => {
    fetchMock.mockResolvedValue(reply(502, { error: "model_failed", remaining: 1 }));
    await expect(requestReadingOrder([book({})], new AbortController().signal)).rejects.toMatchObject({
      kind: "failed",
      remaining: 1,
    });
  });

  it.each([401, 403, 500, 502])("maps a %i to failed", async (status) => {
    fetchMock.mockResolvedValue(reply(status, { error: "x" }));
    await expect(requestReadingOrder([book({})], new AbortController().signal)).rejects.toMatchObject({
      kind: "failed",
    });
  });

  // Regression: e7ec402 — any TypeError was called "offline", so a phone that slept mid-call
  // (fetch killed with a TypeError while still online) told the reader "no connection".
  // The intent changed: only navigator.onLine === false means offline.
  it("maps a network failure to offline only when the browser says it is offline", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
      await expect(requestReadingOrder([book({})], new AbortController().signal)).rejects.toMatchObject({
        kind: "offline",
      });
    } finally {
      online.mockRestore();
    }
  });

  it("a TypeError while online is \"failed\"", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    try {
      fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
      await expect(requestReadingOrder([book({})], new AbortController().signal)).rejects.toMatchObject({
        kind: "failed",
      });
    } finally {
      online.mockRestore();
    }
  });

  it("maps a caller abort to failed, not offline", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    const pending = requestReadingOrder([book({})], controller.signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: "failed" });
  });

  it("gives up after 70 seconds", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation((_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      });
      const pending = requestReadingOrder([book({})], new AbortController().signal);
      const outcome = expect(pending).rejects.toMatchObject({ kind: "failed" });
      await vi.advanceTimersByTimeAsync(70_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails without a session and without calling the route", async () => {
    getSession.mockResolvedValue({ data: { session: null } });
    await expect(requestReadingOrder([book({})], new AbortController().signal)).rejects.toMatchObject({
      kind: "failed",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an answer of the wrong shape", async () => {
    fetchMock.mockResolvedValue(reply(200, { result: { next: "nope" }, truncated: false, remaining: 1 }));
    await expect(requestReadingOrder([book({})], new AbortController().signal)).rejects.toMatchObject({
      kind: "failed",
    });
  });
});

describe("isReadingOrderEnabled", () => {
  it("is false when signed out, on a 401 and on a network error", async () => {
    getSession.mockResolvedValue({ data: { session: null } });
    expect(await isReadingOrderEnabled()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    getSession.mockResolvedValue(session());
    fetchMock.mockResolvedValue(reply(401, { error: "unauthorized" }));
    expect(await isReadingOrderEnabled()).toBe(false);

    resetReadingOrderEnabled();
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await isReadingOrderEnabled()).toBe(false);
  });

  it("is true when the route says enabled", async () => {
    fetchMock.mockResolvedValue(reply(200, { enabled: true }));
    expect(await isReadingOrderEnabled()).toBe(true);
  });

  it("asks once per user, again for another user, and again after a sign-out", async () => {
    fetchMock.mockResolvedValue(reply(200, { enabled: true }));
    await isReadingOrderEnabled();
    await isReadingOrderEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    getSession.mockResolvedValue(session("user-2"));
    fetchMock.mockResolvedValue(reply(200, { enabled: false }));
    expect(await isReadingOrderEnabled()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    getSession.mockResolvedValue({ data: { session: null } });
    await isReadingOrderEnabled();
    getSession.mockResolvedValue(session("user-2"));
    fetchMock.mockResolvedValue(reply(200, { enabled: true }));
    expect(await isReadingOrderEnabled()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not remember a failed check", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await isReadingOrderEnabled()).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    fetchMock.mockResolvedValue(reply(200, { enabled: true }));
    expect(await isReadingOrderEnabled()).toBe(true);
  });
});

describe("isReadingOrderEnabled caching by status", () => {
  // Regression: cff1bff — any non-ok response was cached as false for the life of the page, so a 401 from
  // the server's session-check timeout hid the entry until a reload.
  it("a 401 is not remembered: the next call asks again", async () => {
    fetchMock.mockResolvedValueOnce(reply(401, { error: "unauthorized" }));
    expect(await isReadingOrderEnabled()).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    fetchMock.mockResolvedValue(reply(200, { enabled: true }));
    expect(await isReadingOrderEnabled()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a 500 is not remembered", async () => {
    fetchMock.mockResolvedValueOnce(reply(500, { error: "internal" }));
    expect(await isReadingOrderEnabled()).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    fetchMock.mockResolvedValue(reply(200, { enabled: true }));
    expect(await isReadingOrderEnabled()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // The server no longer answers 403 (Stage 2): a stray one is a failed check like any other status.
  it("a 403 is not remembered", async () => {
    fetchMock.mockResolvedValueOnce(reply(403, { error: "forbidden" }));
    expect(await isReadingOrderEnabled()).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    fetchMock.mockResolvedValue(reply(200, { enabled: true }));
    expect(await isReadingOrderEnabled()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a 200 {enabled:false} is remembered", async () => {
    fetchMock.mockResolvedValue(reply(200, { enabled: false }));
    expect(await isReadingOrderEnabled()).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(await isReadingOrderEnabled()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("getLast / setLast", () => {
  it("round-trips the stored answer and ignores a malformed row", async () => {
    expect(await getLast()).toBeNull();
    const value = { at: 5, result: { next: [], threads: [], unknown: ["x"] }, truncated: true };
    await setLast(value);
    expect(await getLast()).toEqual(value);
    await db.settings.put({ key: "readingOrder:last", value: { at: "yesterday" } });
    expect(await getLast()).toBeNull();
  });
});

describe("hasConsent / giveConsent", () => {
  it("is false until given, then true for that account only", async () => {
    expect(await hasConsent("user-1")).toBe(false);
    await giveConsent("user-1");
    expect(await hasConsent("user-1")).toBe(true);
    expect(await hasConsent("user-2")).toBe(false);
    expect((await db.settings.get("readingOrder:consent:user-1"))?.value).toEqual({ at: expect.any(Number) });
  });

  it("ignores a malformed row", async () => {
    await db.settings.put({ key: "readingOrder:consent:user-1", value: true });
    expect(await hasConsent("user-1")).toBe(false);
  });
});
