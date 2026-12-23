import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Book } from "./types";

// ---- Hoisted mock factories ----

const { mockDb, mockSupabase } = vi.hoisted(() => {
  // bulkDelete forwards to delete, one call per key, so every assertion written
  // against `delete` still sees — or still fails to see — each removal.
  const queueDelete = vi.fn().mockResolvedValue(undefined);
  const failuresDelete = vi.fn().mockResolvedValue(undefined);
  return {
  mockDb: {
    sync_queue: {
      add: vi.fn().mockResolvedValue(undefined),
      toArray: vi.fn().mockResolvedValue([]),
      delete: queueDelete,
      bulkDelete: vi.fn(async (ids: number[]) => {
        for (const id of ids) await queueDelete(id);
      }),
      count: vi.fn().mockResolvedValue(0),
    },
    sync_failures: {
      put: vi.fn().mockResolvedValue(undefined),
      delete: failuresDelete,
      bulkDelete: vi.fn(async (bookIds: string[]) => {
        for (const bookId of bookIds) await failuresDelete(bookId);
      }),
      toArray: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    books: {
      get: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      toArray: vi.fn().mockResolvedValue([]),
    },
  },
  mockSupabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
    },
    from: vi.fn(),
  },
  };
});

vi.mock("./db", () => ({ db: mockDb }));
vi.mock("./supabase", () => ({ supabase: mockSupabase }));

import {
  mapBookToSupabase,
  mapSupabaseToBook,
  onSyncStatusChange,
  getSyncStatus,
  enqueueUpsert,
  enqueueDelete,
  flushQueue,
  pullRemoteChanges,
  startSyncListeners,
  reconcileLegacyTombstones,
  isPermanentSyncError,
  reconcileLocalBooks,
  refreshSyncStatus,
  getSyncFailures,
} from "./sync";

// ---- Helpers ----

/** Creates a chainable, awaitable mock mimicking the Supabase query builder. */
function mockChain(result: Record<string, unknown> = { data: null, error: null }) {
  const chain: Record<string, unknown> = {};
  for (const method of ["select", "eq", "gt", "upsert", "update", "range", "order"]) {
    (chain as Record<string, unknown>)[method] = vi.fn().mockReturnValue(chain);
  }
  chain.then = (
    resolve: (v: unknown) => void,
    reject?: (e: unknown) => void,
  ) => Promise.resolve(result).then(resolve, reject);
  return chain;
}

const testBook: Book = {
  id: "b1",
  title: "Test",
  author: "Author",
  coverUrl: "",
  stage: "tsundoku",
  position: 0,
  createdAt: 1700000000000,
  updatedAt: 1700001000000,
};

function mockSession(userId = "u1") {
  return { data: { session: { user: { id: userId } } } };
}

// ============================================================
// Existing: field mapping
// ============================================================

describe("sync field mapping", () => {
  const localBook: Book = {
    id: "abc-123",
    title: "Test Book",
    author: "Test Author",
    coverUrl: "https://example.com/cover.jpg",
    stage: "tsundoku",
    position: 2,
    createdAt: 1700000000000,
    updatedAt: 1700001000000,
    isReading: true,
    notes: "Great book",
    storeUrl: "https://store.com",
    isbn: "9780306406157",
    olWorkId: "/works/OL123W",
  };

  it("maps local Book to Supabase row (camelCase to snake_case)", () => {
    const row = mapBookToSupabase(localBook, "user-456");
    expect(row.id).toBe("abc-123");
    expect(row.user_id).toBe("user-456");
    expect(row.cover_url).toBe("https://example.com/cover.jpg");
    expect(row.is_reading).toBe(true);
    expect(row.store_url).toBe("https://store.com");
    expect(row.ol_work_id).toBe("/works/OL123W");
    expect(row.created_at).toBe("2023-11-14T22:13:20.000Z");
    expect(row.updated_at).toBe("2023-11-14T22:30:00.000Z");
    expect(row.deleted_at).toBeNull();
  });

  it("maps Supabase row back to local Book (snake_case to camelCase)", () => {
    const row = {
      id: "abc-123",
      user_id: "user-456",
      title: "Test Book",
      author: "Test Author",
      cover_url: "https://example.com/cover.jpg",
      stage: "tsundoku",
      position: 2,
      is_reading: true,
      notes: "Great book",
      store_url: "https://store.com",
      isbn: "9780306406157",
      ol_work_id: "/works/OL123W",
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-14T22:30:00.000Z",
      deleted_at: null,
    };
    const book = mapSupabaseToBook(row);
    expect(book.id).toBe("abc-123");
    expect(book.coverUrl).toBe("https://example.com/cover.jpg");
    expect(book.isReading).toBe(true);
    expect(book.storeUrl).toBe("https://store.com");
    expect(book.olWorkId).toBe("/works/OL123W");
    expect(book.createdAt).toBe(1700000000000);
    expect(book.updatedAt).toBe(1700001000000);
    expect(book.deletedAt).toBeUndefined();
  });

  it("maps deleted_at correctly", () => {
    const row = {
      id: "abc",
      user_id: "u",
      title: "T",
      author: "A",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      notes: null,
      store_url: null,
      isbn: null,
      ol_work_id: null,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-14T22:13:20.000Z",
      deleted_at: "2023-11-15T00:00:00.000Z",
    };
    const book = mapSupabaseToBook(row);
    expect(book.deletedAt).toBe(new Date("2023-11-15T00:00:00.000Z").getTime());
  });

  it("uses safe defaults for undefined position and coverUrl", () => {
    const book = {
      id: "bad",
      title: "Bad",
      author: "Author",
      stage: "tsundoku" as const,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    } as Book;
    const row = mapBookToSupabase(book, "user-1");
    expect(row.position).toBe(0);
    expect(row.cover_url).toBe("");
  });

  it("uses current time for undefined createdAt/updatedAt", () => {
    const book = {
      id: "no-dates",
      title: "No Dates",
      author: "Author",
      coverUrl: "",
      stage: "tsundoku" as const,
      position: 0,
    } as Book;
    const row = mapBookToSupabase(book, "user-1");
    // Should be valid ISO strings (not "Invalid Date")
    expect(() => new Date(row.created_at)).not.toThrow();
    expect(new Date(row.created_at).getTime()).not.toBeNaN();
    expect(() => new Date(row.updated_at)).not.toThrow();
    expect(new Date(row.updated_at).getTime()).not.toBeNaN();
  });

  it("mapSupabaseToBook uses safe defaults for null/missing dates", () => {
    const row = {
      id: "null-dates",
      title: "Null Dates",
      author: "Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: null,
      updated_at: null,
      deleted_at: null,
    };
    const book = mapSupabaseToBook(row);
    expect(book.createdAt).not.toBeNaN();
    expect(book.updatedAt).not.toBeNaN();
    expect(book.createdAt).toBeGreaterThan(0);
    expect(book.updatedAt).toBeGreaterThan(0);
  });

  it("handles missing optional fields gracefully", () => {
    const minimalBook: Book = {
      id: "min",
      title: "Min",
      author: "Author",
      coverUrl: "",
      stage: "a_acheter",
      position: 0,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    };
    const row = mapBookToSupabase(minimalBook, "user-1");
    expect(row.is_reading).toBe(false);
    expect(row.notes).toBeNull();
    expect(row.store_url).toBeNull();
    expect(row.isbn).toBeNull();
    expect(row.ol_work_id).toBeNull();
  });
});

// ============================================================
// 3a: Sync status listeners
// ============================================================

describe("sync status", () => {
  it("initial status is synced", () => {
    expect(getSyncStatus()).toBe("synced");
  });

  it("listener receives status changes", async () => {
    const statuses: string[] = [];
    const unsub = onSyncStatusChange((s) => statuses.push(s));

    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(mockChain({ error: null }));

    await flushQueue();
    unsub();

    expect(statuses).toContain("syncing");
    expect(statuses).toContain("synced");
  });

  it("unsubscribe removes listener", async () => {
    const statuses: string[] = [];
    const unsub = onSyncStatusChange((s) => statuses.push(s));
    unsub();

    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(mockChain({ error: null }));

    await flushQueue();

    expect(statuses).toHaveLength(0);
  });

  it("multiple listeners all fire", async () => {
    const s1: string[] = [];
    const s2: string[] = [];
    const unsub1 = onSyncStatusChange((s) => s1.push(s));
    const unsub2 = onSyncStatusChange((s) => s2.push(s));

    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(mockChain({ error: null }));

    await flushQueue();
    unsub1();
    unsub2();

    expect(s1).toEqual(s2);
    expect(s1.length).toBeGreaterThanOrEqual(2);
  });
});

// ============================================================
// 3b: Queue operations
// ============================================================

describe("queue operations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // flushQueue (fire-and-forget from enqueue) returns early: no session
    mockSupabase.auth.getSession.mockResolvedValue({ data: { session: null } });
  });

  it("enqueueUpsert adds upsert entry to sync_queue", async () => {
    await enqueueUpsert(testBook);

    expect(mockDb.sync_queue.add).toHaveBeenCalledWith(
      expect.objectContaining({
        bookId: "b1",
        operation: "upsert",
        payload: testBook,
      }),
    );
  });

  it("enqueueDelete adds delete entry to sync_queue", async () => {
    await enqueueDelete("b1");

    expect(mockDb.sync_queue.add).toHaveBeenCalledWith(
      expect.objectContaining({
        bookId: "b1",
        operation: "delete",
        payload: { id: "b1" },
      }),
    );
  });
});

// ============================================================
// 3c: flushQueue
// ============================================================

describe("flushQueue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns early if no session", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce({ data: { session: null } });

    await flushQueue();

    expect(mockDb.sync_queue.toArray).not.toHaveBeenCalled();
  });

  it("returns early if queue is empty", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([]);

    await flushQueue();

    expect(mockSupabase.from).not.toHaveBeenCalled();
  });

  it("processes upsert: calls supabase upsert then deletes queue entry", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    const chain = mockChain({ error: null });
    mockSupabase.from.mockReturnValue(chain);

    await flushQueue();

    expect(mockSupabase.from).toHaveBeenCalledWith("books");
    expect(chain.upsert).toHaveBeenCalled();
    expect(mockDb.sync_queue.delete).toHaveBeenCalledWith(1);
  });

  it("announces a restore only for a book that comes from a backup", async () => {
    mockSupabase.auth.getSession.mockResolvedValue(mockSession());
    const restoredAt = "2026-01-01T00:00:00.000Z";
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: 1, restoredAt },
      { id: 2, bookId: "b2", operation: "upsert", payload: { ...testBook, id: "b2" }, createdAt: 2 },
    ]);
    const chain = mockChain({ error: null, status: 201 });
    mockSupabase.from.mockReturnValue(chain);

    await flushQueue();

    const rows = vi.mocked(chain.upsert as (rows: Record<string, unknown>[]) => unknown).mock.calls[0][0];
    expect(rows[0].restored_at).toBe(restoredAt);
    expect(rows[1]).not.toHaveProperty("restored_at");
  });

  it("processes delete: calls supabase update with deleted_at", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 2, bookId: "b1", operation: "delete", payload: { id: "b1" }, createdAt: Date.now() },
    ]);
    const chain = mockChain({ error: null });
    mockSupabase.from.mockReturnValue(chain);

    await flushQueue();

    expect(chain.update).toHaveBeenCalledWith(
      expect.objectContaining({ deleted_at: expect.any(String) }),
    );
    expect(chain.eq).toHaveBeenCalledWith("id", "b1");
    expect(chain.eq).toHaveBeenCalledWith("user_id", "u1");
    expect(mockDb.sync_queue.delete).toHaveBeenCalledWith(2);
  });

  it("processes delete: update payload sets updated_at to the same value as deleted_at", async () => {
    // Regression: d53abf6 — soft-delete only stamped deleted_at, leaving updated_at
    // stale, so the incremental pull query (gt("updated_at", cursor)) never
    // surfaced the tombstone to other devices.
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 2, bookId: "b1", operation: "delete", payload: { id: "b1" }, createdAt: Date.now() },
    ]);
    const chain = mockChain({ error: null });
    mockSupabase.from.mockReturnValue(chain);

    await flushQueue();

    const updateCall = (chain.update as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(updateCall.deleted_at).toBeTruthy();
    expect(updateCall.updated_at).toBe(updateCall.deleted_at);
  });

  it("sets status to syncing then synced on success", async () => {
    const statuses: string[] = [];
    const unsub = onSyncStatusChange((s) => statuses.push(s));

    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(mockChain({ error: null }));

    await flushQueue();
    unsub();

    expect(statuses[0]).toBe("syncing");
    expect(statuses[statuses.length - 1]).toBe("synced");
  });

  it("updates sync_metadata after successful flush", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    const chain = mockChain({ error: null });
    mockSupabase.from.mockReturnValue(chain);

    await flushQueue();

    expect(mockSupabase.from).toHaveBeenCalledWith("sync_metadata");
    expect(chain.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: "u1" }),
    );
  });

  it("deletes queue entry on permanent error (Supabase constraint) and continues", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
      { id: 2, bookId: "b2", operation: "upsert", payload: { ...testBook, id: "b2" }, createdAt: Date.now() },
    ]);
    // PostgREST answered 4xx — retrying can never help, so drop the entry
    mockSupabase.from.mockReturnValue(
      mockChain({ error: { message: "constraint violation", code: "23505" }, status: 409 }),
    );
    // Both entries end up in the failure log, which is what keeps status dirty
    mockDb.sync_failures.count.mockResolvedValueOnce(2);

    const result = await flushQueue();

    expect(getSyncStatus()).toBe("unsynced");
    // Permanent errors: entries deleted from queue (poison pill removal)
    expect(mockDb.sync_queue.delete).toHaveBeenCalledWith(1);
    expect(mockDb.sync_queue.delete).toHaveBeenCalledWith(2);
    // Both entries processed (not stopped at first error)
    expect(result).toEqual({ flushed: 0, failed: 2 });

    vi.restoreAllMocks();
  });

  it("keeps queue entry on transient error (network) for retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    // A thrown exception carries no status — treated as transient
    const throwingChain = mockChain({ error: null });
    (throwingChain.upsert as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new TypeError("Failed to fetch");
    });
    mockSupabase.from
      .mockReturnValueOnce(throwingChain) // books table — throws
      .mockReturnValue(mockChain({ error: null })); // sync_metadata — normal
    // The entry was kept, so the queue is still non-empty after the flush
    mockDb.sync_queue.count.mockResolvedValueOnce(1);

    const result = await flushQueue();

    expect(getSyncStatus()).toBe("unsynced");
    // Transient error: entry NOT deleted — kept for retry
    expect(mockDb.sync_queue.delete).not.toHaveBeenCalled();
    expect(result).toEqual({ flushed: 0, failed: 1 });

    vi.restoreAllMocks();
  });

  it("returns flushed/failed counts on mixed success", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
      { id: 2, bookId: "b2", operation: "upsert", payload: { ...testBook, id: "b2" }, createdAt: Date.now() },
    ]);
    // Both books travel in one batch. The cloud refuses the batch because of
    // b2, so each row is sent again alone: b1 goes through, b2 is refused.
    const successChain = mockChain({ error: null });
    const refusal = () =>
      mockChain({
        error: { message: "constraint violation", code: "23505" },
        status: 409,
      });
    mockSupabase.from
      .mockReturnValueOnce(refusal()) // batch [b1, b2]
      .mockReturnValueOnce(successChain) // b1 alone
      .mockReturnValueOnce(refusal()) // b2 alone
      .mockReturnValue(mockChain({ error: null })); // sync_metadata
    mockDb.sync_failures.count.mockResolvedValueOnce(1);

    const result = await flushQueue();

    expect(result).toEqual({ flushed: 1, failed: 1 });
    expect(getSyncStatus()).toBe("unsynced");

    vi.restoreAllMocks();
  });

  it("returns { flushed, failed } on success", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(mockChain({ error: null }));

    const result = await flushQueue();

    expect(result).toEqual({ flushed: 1, failed: 0 });
  });

  it("counts a pushed batch as failed, not half-flushed, when the queue cannot be cleared", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
      { id: 2, bookId: "b2", operation: "upsert", payload: { ...testBook, id: "b2" }, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(mockChain({ error: null }));
    // IndexedDB refuses the write (quota, aborted transaction): the entries
    // stay queued and are simply pushed again — an upsert is idempotent.
    mockDb.sync_queue.bulkDelete.mockRejectedValueOnce(new Error("QuotaExceededError"));

    const result = await flushQueue();

    expect(result).toEqual({ flushed: 0, failed: 2 });
    expect(mockDb.sync_failures.put).not.toHaveBeenCalled();

    vi.restoreAllMocks();
  });

  it("returns { flushed: 0, failed: 0 } when no session", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce({ data: { session: null } });

    const result = await flushQueue();

    expect(result).toEqual({ flushed: 0, failed: 0 });
  });
});

// ============================================================
// 3d: pullRemoteChanges
// ============================================================

describe("pullRemoteChanges", () => {
  const storage: Record<string, string> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    // Mock localStorage (jsdom may not support .clear())
    for (const key of Object.keys(storage)) delete storage[key];
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage[key] ?? null,
      setItem: (key: string, value: string) => { storage[key] = value; },
      removeItem: (key: string) => { delete storage[key]; },
    });
  });

  it("returns early if no session", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce({ data: { session: null } });

    await pullRemoteChanges();

    expect(mockSupabase.from).not.toHaveBeenCalled();
  });

  it("first pull: fetches all books (no cursor filter)", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const chain = mockChain({ data: [], error: null });
    mockSupabase.from.mockReturnValue(chain);

    await pullRemoteChanges();

    expect(chain.select).toHaveBeenCalledWith("*");
    expect(chain.eq).toHaveBeenCalledWith("user_id", "u1");
    expect(chain.gt).not.toHaveBeenCalled();
  });

  it("subsequent pull: uses cursor for incremental fetch", async () => {
    const cursor = "2023-11-14T22:30:00.000Z";
    storage["tsundoku_last_synced_u1"] = cursor;

    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const chain = mockChain({ data: [], error: null });
    mockSupabase.from.mockReturnValue(chain);

    await pullRemoteChanges();

    expect(chain.gt).toHaveBeenCalledWith("updated_at", cursor);
  });

  // Regression: my-tsundoku-pull-unpaginated — one unordered, unranged select was
  // capped by PostgREST max_rows, and the cursor then moved past the rows left out.
  describe("pagination", () => {
    const row = (i: number) => ({
      id: `p${i}`,
      title: "T",
      author: "A",
      cover_url: "",
      stage: "tsundoku",
      position: i,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-14T22:30:00.000Z",
      deleted_at: null,
    });

    // A chain whose awaited result is taken from a queue, one entry per page.
    function pagedChain(results: Array<Record<string, unknown>>) {
      const chain = mockChain();
      const queue = [...results];
      chain.then = (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
        Promise.resolve(queue.shift() ?? { data: [], error: null }).then(resolve, reject);
      return chain;
    }

    it("orders by updated_at then id and fetches every page until a short one", async () => {
      mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
      const full = Array.from({ length: 1000 }, (_, i) => row(i));
      const chain = pagedChain([
        { data: full, error: null },
        { data: [row(1000)], error: null },
      ]);
      mockSupabase.from.mockReturnValue(chain);
      mockDb.books.get.mockResolvedValue(undefined);

      await pullRemoteChanges();

      expect(chain.order).toHaveBeenCalledWith("updated_at");
      expect(chain.order).toHaveBeenCalledWith("id");
      expect(chain.range).toHaveBeenNthCalledWith(1, 0, 999);
      expect(chain.range).toHaveBeenNthCalledWith(2, 1000, 1999);
      expect(mockDb.books.put).toHaveBeenCalledTimes(1001);
      expect(storage["tsundoku_last_synced_u1"]).toBeDefined();
    });

    it("applies nothing and keeps the cursor when a later page fails", async () => {
      mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
      const full = Array.from({ length: 1000 }, (_, i) => row(i));
      const chain = pagedChain([
        { data: full, error: null },
        { data: null, error: { message: "boom" } },
      ]);
      mockSupabase.from.mockReturnValue(chain);
      mockDb.books.get.mockResolvedValue(undefined);

      await pullRemoteChanges();

      expect(mockDb.books.put).not.toHaveBeenCalled();
      expect(storage["tsundoku_last_synced_u1"]).toBeUndefined();
    });
  });

  it("inserts new remote books into local db", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const remoteRow = {
      id: "new-book",
      title: "Remote Book",
      author: "Remote Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-14T22:30:00.000Z",
      deleted_at: null,
    };
    const chain = mockChain({ data: [remoteRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValueOnce(undefined);

    await pullRemoteChanges();

    expect(mockDb.books.put).toHaveBeenCalledWith(
      expect.objectContaining({ id: "new-book", title: "Remote Book" }),
    );
  });

  it("updates local book when remote is newer", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const remoteRow = {
      id: "b1",
      title: "Updated Title",
      author: "Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-15T00:00:00.000Z",
      deleted_at: null,
    };
    const chain = mockChain({ data: [remoteRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValueOnce({ ...testBook, updatedAt: 1700001000000 });

    await pullRemoteChanges();

    expect(mockDb.books.put).toHaveBeenCalledWith(
      expect.objectContaining({ id: "b1", title: "Updated Title" }),
    );
  });

  it("skips update when local is newer", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const remoteRow = {
      id: "b1",
      title: "Old Title",
      author: "Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-14T22:00:00.000Z",
      deleted_at: null,
    };
    const chain = mockChain({ data: [remoteRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValueOnce({ ...testBook, updatedAt: 1700100000000 });

    await pullRemoteChanges();

    expect(mockDb.books.put).not.toHaveBeenCalled();
  });

  it("deletes local book when remote has deletedAt", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const remoteRow = {
      id: "b1",
      title: "Deleted Book",
      author: "Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-14T22:30:00.000Z",
      deleted_at: "2023-11-15T00:00:00.000Z",
    };
    const chain = mockChain({ data: [remoteRow], error: null });
    mockSupabase.from.mockReturnValue(chain);

    await pullRemoteChanges();

    expect(mockDb.books.delete).toHaveBeenCalledWith("b1");
    expect(mockDb.books.put).not.toHaveBeenCalled();
  });

  it("does not apply a remote delete when the local edit is strictly newer, and re-pushes it", async () => {
    // Regression: b9d7fe8 — remote soft-delete was applied without comparing updatedAt,
    // destroying a newer local edit
    mockSupabase.auth.getSession.mockResolvedValue(mockSession());
    const remoteRow = {
      id: "b1",
      title: "Deleted Book",
      author: "Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-14T22:30:00.000Z",
      deleted_at: "2023-11-14T22:30:00.000Z", // T1
    };
    const localBook = {
      ...testBook,
      updatedAt: new Date("2023-11-15T00:00:00.000Z").getTime(), // T2 > T1
    };
    const chain = mockChain({ data: [remoteRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValueOnce(localBook);

    await pullRemoteChanges();

    expect(mockDb.books.delete).not.toHaveBeenCalled();
    expect(mockDb.books.put).not.toHaveBeenCalled();
    expect(mockDb.sync_queue.add).toHaveBeenCalledWith(
      expect.objectContaining({ bookId: "b1", operation: "upsert", payload: localBook }),
    );
  });

  it("applies a remote delete when it is newer than the local edit", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const remoteRow = {
      id: "b1",
      title: "Deleted Book",
      author: "Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-15T00:00:00.000Z",
      deleted_at: "2023-11-15T00:00:00.000Z", // T2
    };
    const localBook = {
      ...testBook,
      updatedAt: new Date("2023-11-14T22:30:00.000Z").getTime(), // T1 < T2
    };
    const chain = mockChain({ data: [remoteRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValueOnce(localBook);

    await pullRemoteChanges();

    expect(mockDb.books.delete).toHaveBeenCalledWith("b1");
    expect(mockDb.books.put).not.toHaveBeenCalled();
  });

  it("applies a remote delete when timestamps are equal (tie-break favours the delete)", async () => {
    const tie = "2023-11-14T22:30:00.000Z";
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const remoteRow = {
      id: "b1",
      title: "Deleted Book",
      author: "Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: tie,
      deleted_at: tie,
    };
    const localBook = { ...testBook, updatedAt: new Date(tie).getTime() };
    const chain = mockChain({ data: [remoteRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValueOnce(localBook);

    await pullRemoteChanges();

    expect(mockDb.books.delete).toHaveBeenCalledWith("b1");
    expect(mockDb.books.put).not.toHaveBeenCalled();
  });

  it("sets localStorage cursor after successful pull", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const chain = mockChain({ data: [], error: null });
    mockSupabase.from.mockReturnValue(chain);

    await pullRemoteChanges();

    const cursor = storage["tsundoku_last_synced_u1"];
    expect(cursor).toBeTruthy();
    expect(new Date(cursor).getTime()).not.toBeNaN();
  });

  it("sets cursor to max(updated_at) minus 30 s to absorb clock skew", async () => {
    // Regression: cursor was set to client now(), so changes from devices with
    // a clock slightly ahead were permanently skipped on the next pull.
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const earlierRow = {
      id: "book-a",
      title: "Earlier",
      author: "Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:00:00.000Z",
      updated_at: "2023-11-14T22:00:00.000Z",
      deleted_at: null,
    };
    const laterRow = {
      ...earlierRow,
      id: "book-b",
      title: "Later",
      updated_at: "2023-11-14T23:00:00.000Z",
    };
    const chain = mockChain({ data: [earlierRow, laterRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValue(undefined);

    await pullRemoteChanges();

    const cursor = storage["tsundoku_last_synced_u1"];
    expect(cursor).toBeTruthy();
    // max(updated_at) = 23:00:00 → cursor = 23:00:00 - 30 s = 22:59:30
    const maxUpdatedAt = new Date("2023-11-14T23:00:00.000Z").getTime();
    const expectedCursor = new Date(maxUpdatedAt - 30_000).toISOString();
    expect(cursor).toBe(expectedCursor);
  });

  it("does not advance cursor when a Dexie write fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    // Set an existing cursor
    storage["tsundoku_last_synced_u1"] = "2023-11-14T00:00:00.000Z";
    const originalCursor = storage["tsundoku_last_synced_u1"];

    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const remoteRow = {
      id: "new-book",
      title: "Remote Book",
      author: "Remote Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-14T22:30:00.000Z",
      deleted_at: null,
    };
    const chain = mockChain({ data: [remoteRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValueOnce(undefined);
    mockDb.books.put.mockRejectedValueOnce(new Error("IndexedDB quota exceeded"));

    await pullRemoteChanges();

    // Cursor should NOT have advanced
    expect(storage["tsundoku_last_synced_u1"]).toBe(originalCursor);

    vi.restoreAllMocks();
  });
});

// ============================================================
// reconcileLegacyTombstones
// ============================================================

describe("reconcileLegacyTombstones", () => {
  const storage: Record<string, string> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    // Mock localStorage (jsdom may not support .clear())
    for (const key of Object.keys(storage)) delete storage[key];
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage[key] ?? null,
      setItem: (key: string, value: string) => { storage[key] = value; },
      removeItem: (key: string) => { delete storage[key]; },
    });
  });

  it("first call removes the existing cursor and sets the reconcile flag", () => {
    storage["tsundoku_last_synced_u1"] = "2023-11-14T22:30:00.000Z";

    reconcileLegacyTombstones("u1");

    expect(storage["tsundoku_last_synced_u1"]).toBeUndefined();
    expect(storage["tsundoku_tombstone_reconcile_v1_u1"]).toBeTruthy();
  });

  it("second call is a no-op: a cursor set after the first call survives", () => {
    reconcileLegacyTombstones("u1");

    // Simulate a pull that set a fresh cursor after the reconcile
    storage["tsundoku_last_synced_u1"] = "2023-11-15T00:00:00.000Z";

    reconcileLegacyTombstones("u1");

    expect(storage["tsundoku_last_synced_u1"]).toBe("2023-11-15T00:00:00.000Z");
  });

  it("reconciling one user does not suppress reconcile for another, nor touch their cursor", () => {
    storage["tsundoku_last_synced_u2"] = "2023-11-14T22:30:00.000Z";

    reconcileLegacyTombstones("u1");

    expect(storage["tsundoku_tombstone_reconcile_v1_u2"]).toBeUndefined();
    expect(storage["tsundoku_last_synced_u2"]).toBe("2023-11-14T22:30:00.000Z");

    reconcileLegacyTombstones("u2");

    expect(storage["tsundoku_last_synced_u2"]).toBeUndefined();
    expect(storage["tsundoku_tombstone_reconcile_v1_u2"]).toBeTruthy();
  });
});

// ============================================================
// Legacy tombstone pull behavior (no cursor, deletedAt < stale updatedAt)
// ============================================================

describe("pullRemoteChanges: legacy tombstones", () => {
  const storage: Record<string, string> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(storage)) delete storage[key];
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage[key] ?? null,
      setItem: (key: string, value: string) => { storage[key] = value; },
      removeItem: (key: string) => { delete storage[key]; },
    });
  });

  it("deletes a local record when a legacy tombstone (updated_at older than deleted_at) is pulled with no cursor", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const legacyTombstoneRow = {
      id: "b1",
      title: "Deleted Book",
      author: "Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      // Stale: pre-fix soft-delete only stamped deleted_at, so updated_at
      // stayed at its last edit, strictly before the delete itself.
      updated_at: "2023-11-14T22:00:00.000Z",
      deleted_at: "2023-11-14T22:30:00.000Z",
    };
    const chain = mockChain({ data: [legacyTombstoneRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValueOnce(undefined);

    await pullRemoteChanges();

    expect(chain.gt).not.toHaveBeenCalled(); // no cursor: full re-pull
    expect(mockDb.books.delete).toHaveBeenCalledWith("b1");
  });

  it("does not delete a local record whose updatedAt is newer than the legacy tombstone's deletedAt", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const legacyTombstoneRow = {
      id: "b1",
      title: "Deleted Book",
      author: "Author",
      cover_url: "",
      stage: "tsundoku",
      position: 0,
      is_reading: false,
      created_at: "2023-11-14T22:13:20.000Z",
      updated_at: "2023-11-14T22:00:00.000Z",
      deleted_at: "2023-11-14T22:30:00.000Z", // T2
    };
    const localBook = {
      ...testBook,
      updatedAt: new Date("2023-11-15T00:00:00.000Z").getTime(), // T3 > T2
    };
    const chain = mockChain({ data: [legacyTombstoneRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValueOnce(localBook);

    await pullRemoteChanges();

    expect(mockDb.books.delete).not.toHaveBeenCalled();
    expect(mockDb.sync_queue.add).toHaveBeenCalledWith(
      expect.objectContaining({ bookId: "b1", operation: "upsert", payload: localBook }),
    );
  });
});

// ============================================================
// Purged tombstones (migration 007): content stripped, row kept
// ============================================================

describe("pullRemoteChanges: purged tombstones", () => {
  const storage: Record<string, string> = {};
  // What purge_soft_deleted_books() leaves behind after the retention period.
  const purgedRow = {
    id: "b1",
    user_id: "u1",
    title: "",
    author: "",
    cover_url: "",
    stage: "tsundoku",
    position: 0,
    is_reading: false,
    notes: null,
    store_url: null,
    isbn: null,
    ol_work_id: null,
    created_at: "2023-11-14T22:13:20.000Z",
    updated_at: "2023-11-14T22:30:00.000Z",
    deleted_at: "2023-11-15T00:00:00.000Z",
    purged_at: "2023-12-20T03:30:00.000Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(storage)) delete storage[key];
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage[key] ?? null,
      setItem: (key: string, value: string) => { storage[key] = value; },
      removeItem: (key: string) => { delete storage[key]; },
    });
  });

  it("deletes the stale local copy of a device that did not sync for over 30 days", async () => {
    // Cursor older than the delete: the incremental query still returns the row.
    storage["tsundoku_last_synced_u1"] = "2023-11-01T00:00:00.000Z";
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    const chain = mockChain({ data: [purgedRow], error: null });
    mockSupabase.from.mockReturnValue(chain);
    mockDb.books.get.mockResolvedValueOnce({
      ...testBook,
      id: "b1",
      updatedAt: new Date("2023-11-14T22:30:00.000Z").getTime(),
    });

    await pullRemoteChanges();

    expect(chain.gt).toHaveBeenCalledWith("updated_at", "2023-11-01T00:00:00.000Z");
    expect(mockDb.books.delete).toHaveBeenCalledWith("b1");
    expect(mockDb.books.put).not.toHaveBeenCalled();
    expect(mockDb.sync_queue.add).not.toHaveBeenCalled();
  });

  it("never stores a stripped tombstone locally, so the app cannot display it", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockSupabase.from.mockReturnValue(mockChain({ data: [purgedRow], error: null }));
    mockDb.books.get.mockResolvedValueOnce(undefined);

    await pullRemoteChanges();

    expect(mockDb.books.put).not.toHaveBeenCalled();
  });

  it("maps a stripped tombstone to a book that carries deletedAt", () => {
    const book = mapSupabaseToBook(purgedRow);
    expect(book.deletedAt).toBe(new Date("2023-11-15T00:00:00.000Z").getTime());
    expect(book.title).toBe("");
  });
});

// ============================================================
// 3e: startSyncListeners
// ============================================================

describe("startSyncListeners", () => {
  it("returns a cleanup function", () => {
    const cleanup = startSyncListeners();
    expect(typeof cleanup).toBe("function");
    cleanup();
  });

  it("adds online event listener", () => {
    const spy = vi.spyOn(window, "addEventListener");
    const cleanup = startSyncListeners();

    expect(spy).toHaveBeenCalledWith("online", expect.any(Function));

    cleanup();
    spy.mockRestore();
  });

  it("sets up 5-minute interval", () => {
    const spy = vi.spyOn(globalThis, "setInterval");
    const cleanup = startSyncListeners();

    expect(spy).toHaveBeenCalledWith(expect.any(Function), 5 * 60 * 1000);

    cleanup();
    spy.mockRestore();
  });

  it("cleanup removes listener and clears interval", () => {
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");

    const cleanup = startSyncListeners();
    cleanup();

    expect(removeSpy).toHaveBeenCalledWith("online", expect.any(Function));
    expect(clearSpy).toHaveBeenCalled();

    removeSpy.mockRestore();
    clearSpy.mockRestore();
  });
});

describe("isPermanentSyncError", () => {
  it("classifies a client-side fetch failure as transient", () => {
    // Regression: 2dd5e10 — postgrest-js returns { status: 0, error: { code: "" } }
    // for offline/flaky-network failures. The old check was `"code" in err`, and
    // the key is always present, so every network blip was called permanent.
    expect(isPermanentSyncError(0)).toBe(false);
  });

  it("classifies PostgREST 4xx as permanent", () => {
    expect(isPermanentSyncError(400)).toBe(true);
    expect(isPermanentSyncError(401)).toBe(true);
    expect(isPermanentSyncError(403)).toBe(true);
    expect(isPermanentSyncError(409)).toBe(true);
  });

  it("classifies timeout and rate-limit as transient despite being 4xx", () => {
    expect(isPermanentSyncError(408)).toBe(false);
    expect(isPermanentSyncError(429)).toBe(false);
  });

  it("classifies server errors as transient", () => {
    expect(isPermanentSyncError(500)).toBe(false);
    expect(isPermanentSyncError(503)).toBe(false);
  });

  it("classifies a missing status as transient", () => {
    expect(isPermanentSyncError(undefined)).toBe(false);
  });
});

describe("flushQueue — network failure retention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the queue entry when postgrest reports a fetch failure", async () => {
    // Regression: 2dd5e10 — this exact response shape silently deleted the book
    // from the sync queue, losing it permanently on the only device that had it.
    vi.spyOn(console, "error").mockImplementation(() => {});

    mockSupabase.auth.getSession.mockResolvedValueOnce({
      data: { session: { user: { id: "u1" } } },
    });
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(
      mockChain({
        error: {
          message: "TypeError: Failed to fetch",
          details: "",
          hint: "",
          code: "",
        },
        status: 0,
        data: null,
      }),
    );

    const result = await flushQueue();

    expect(mockDb.sync_queue.delete).not.toHaveBeenCalled();
    expect(result).toEqual({ flushed: 0, failed: 1 });

    vi.restoreAllMocks();
  });
});

describe("reconcileLocalBooks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function signedIn() {
    mockSupabase.auth.getSession.mockResolvedValue({
      data: { session: { user: { id: "u1" } } },
    });
  }

  it("queues local books the cloud has never seen", async () => {
    signedIn();
    mockSupabase.from.mockReturnValue(mockChain({ data: [], error: null }));
    mockDb.books.toArray.mockResolvedValueOnce([testBook]);

    const { queued } = await reconcileLocalBooks();

    expect(queued).toBe(1);
    expect(mockDb.sync_queue.add).toHaveBeenCalledWith(
      expect.objectContaining({ bookId: "b1", operation: "upsert" }),
    );
  });

  it("skips books the cloud already has at the same version", async () => {
    signedIn();
    mockSupabase.from.mockReturnValue(
      mockChain({
        data: [{ id: "b1", updated_at: new Date(testBook.updatedAt).toISOString(), deleted_at: null }],
        error: null,
      }),
    );
    mockDb.books.toArray.mockResolvedValueOnce([testBook]);

    const { queued } = await reconcileLocalBooks();

    expect(queued).toBe(0);
    expect(mockDb.sync_queue.add).not.toHaveBeenCalled();
  });

  it("queues books whose local copy is newer than the cloud copy", async () => {
    signedIn();
    mockSupabase.from.mockReturnValue(
      mockChain({
        data: [
          {
            id: "b1",
            updated_at: new Date(testBook.updatedAt - 10_000).toISOString(),
            deleted_at: null,
          },
        ],
        error: null,
      }),
    );
    mockDb.books.toArray.mockResolvedValueOnce([testBook]);

    const { queued } = await reconcileLocalBooks();

    expect(queued).toBe(1);
  });

  it("does not resurrect books tombstoned in the cloud", async () => {
    signedIn();
    mockSupabase.from.mockReturnValue(
      mockChain({
        data: [
          {
            id: "b1",
            updated_at: new Date(testBook.updatedAt).toISOString(),
            deleted_at: new Date(testBook.updatedAt).toISOString(),
          },
        ],
        error: null,
      }),
    );
    mockDb.books.toArray.mockResolvedValueOnce([testBook]);

    const { queued } = await reconcileLocalBooks();

    expect(queued).toBe(0);
    expect(mockDb.sync_queue.add).not.toHaveBeenCalled();
  });

  it("queues nothing when the remote read fails", async () => {
    signedIn();
    mockSupabase.from.mockReturnValue(
      mockChain({ data: null, error: { message: "network down" } }),
    );
    mockDb.books.toArray.mockResolvedValueOnce([testBook]);

    const { queued } = await reconcileLocalBooks();

    expect(queued).toBe(0);
    expect(mockDb.sync_queue.add).not.toHaveBeenCalled();
  });

  it("queues nothing when signed out", async () => {
    mockSupabase.auth.getSession.mockResolvedValue({ data: { session: null } });

    const { queued } = await reconcileLocalBooks();

    expect(queued).toBe(0);
  });
});

describe("sync failure log", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.sync_queue.count.mockResolvedValue(0);
    mockDb.sync_failures.count.mockResolvedValue(0);
    mockDb.sync_failures.toArray.mockResolvedValue([]);
  });

  it("records a refused push so the book is not lost silently", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(
      mockChain({
        error: { message: 'invalid input syntax for type uuid: "w-reco-000"', code: "22P02" },
        status: 400,
      }),
    );

    await flushQueue();

    expect(mockDb.sync_failures.put).toHaveBeenCalledWith(
      expect.objectContaining({
        bookId: "b1",
        title: "Test",
        status: 400,
        message: 'invalid input syntax for type uuid: "w-reco-000"',
      }),
    );
    vi.restoreAllMocks();
  });

  it("does not record a transient failure — it stays queued instead", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(
      mockChain({ error: { message: "TypeError: Failed to fetch", code: "" }, status: 0 }),
    );

    await flushQueue();

    expect(mockDb.sync_failures.put).not.toHaveBeenCalled();
    expect(mockDb.sync_queue.delete).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("clears a book's recorded failure once it pushes successfully", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(mockChain({ error: null }));

    await flushQueue();

    expect(mockDb.sync_failures.delete).toHaveBeenCalledWith("b1");
  });

  it("getSyncFailures returns newest first", async () => {
    mockDb.sync_failures.toArray.mockResolvedValueOnce([
      { bookId: "old", title: "Old", status: 400, message: "m", at: 1000 },
      { bookId: "new", title: "New", status: 400, message: "m", at: 5000 },
    ]);

    const failures = await getSyncFailures();

    expect(failures.map((f) => f.bookId)).toEqual(["new", "old"]);
  });
});

describe("refreshSyncStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports unsynced when writes are still queued", async () => {
    mockDb.sync_queue.count.mockResolvedValueOnce(3);
    mockDb.sync_failures.count.mockResolvedValueOnce(0);

    const result = await refreshSyncStatus();

    expect(result).toEqual({ pending: 3, rejected: 0 });
    expect(getSyncStatus()).toBe("unsynced");
  });

  it("reports unsynced when the queue is empty but books were refused", async () => {
    // Regression: currentStatus is module state initialised to "synced", so a
    // reload used to report a clean sync while books sat permanently refused.
    mockDb.sync_queue.count.mockResolvedValueOnce(0);
    mockDb.sync_failures.count.mockResolvedValueOnce(2);

    const result = await refreshSyncStatus();

    expect(result).toEqual({ pending: 0, rejected: 2 });
    expect(getSyncStatus()).toBe("unsynced");
  });

  it("reports synced only when nothing is queued and nothing was refused", async () => {
    mockDb.sync_queue.count.mockResolvedValueOnce(0);
    mockDb.sync_failures.count.mockResolvedValueOnce(0);

    expect(await refreshSyncStatus()).toEqual({ pending: 0, rejected: 0 });
    expect(getSyncStatus()).toBe("synced");
  });
});

describe("flushQueue — unsyncable payload guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.sync_queue.count.mockResolvedValue(0);
    mockDb.sync_failures.count.mockResolvedValue(0);
  });

  it("records and drops a book the cloud can never accept, without calling Supabase", async () => {
    // An invalid date makes mapBookToSupabase throw, and a throw is classified
    // transient — so this entry would otherwise be retried on every flush for
    // ever, never pushed and never reported.
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      {
        id: 1,
        bookId: "b1",
        operation: "upsert",
        payload: { ...testBook, createdAt: NaN },
        createdAt: Date.now(),
      },
    ]);
    mockSupabase.from.mockReturnValue(mockChain({ error: null }));

    const result = await flushQueue();

    expect(mockSupabase.from).not.toHaveBeenCalledWith("books");
    expect(mockDb.sync_failures.put).toHaveBeenCalledWith(
      expect.objectContaining({ bookId: "b1", message: "invalid createdAt" }),
    );
    expect(mockDb.sync_queue.delete).toHaveBeenCalledWith(1);
    expect(result).toEqual({ flushed: 0, failed: 1 });

    vi.restoreAllMocks();
  });

  it("lets a valid book through to Supabase", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "upsert", payload: testBook, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(mockChain({ error: null }));

    const result = await flushQueue();

    expect(mockSupabase.from).toHaveBeenCalledWith("books");
    expect(mockDb.sync_failures.put).not.toHaveBeenCalled();
    expect(result).toEqual({ flushed: 1, failed: 0 });
  });

  it("does not validate delete entries — their payload is only an id", async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce(mockSession());
    mockDb.sync_queue.toArray.mockResolvedValueOnce([
      { id: 1, bookId: "b1", operation: "delete", payload: { id: "b1" }, createdAt: Date.now() },
    ]);
    mockSupabase.from.mockReturnValue(mockChain({ error: null }));

    const result = await flushQueue();

    expect(mockDb.sync_failures.put).not.toHaveBeenCalled();
    expect(result).toEqual({ flushed: 1, failed: 0 });
  });
});
