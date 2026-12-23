import { validateBookRecord } from "./book-validation";
import { db, type SyncFailure, type SyncQueueEntry } from "./db";
import { supabase } from "./supabase";
import type { Book, Stage } from "./types";

// ---- Field Mapping ----

export function mapBookToSupabase(book: Book, userId: string) {
  const now = new Date().toISOString();
  return {
    id: book.id,
    user_id: userId,
    title: book.title,
    author: book.author,
    cover_url: book.coverUrl ?? "",
    stage: book.stage,
    position: book.position ?? 0,
    is_reading: book.isReading ?? false,
    notes: book.notes ?? null,
    store_url: book.storeUrl ?? null,
    isbn: book.isbn ?? null,
    ol_work_id: book.olWorkId ?? null,
    created_at: book.createdAt ? new Date(book.createdAt).toISOString() : now,
    updated_at: book.updatedAt ? new Date(book.updatedAt).toISOString() : now,
    deleted_at: book.deletedAt ? new Date(book.deletedAt).toISOString() : null,
  };
}

export function mapSupabaseToBook(row: Record<string, unknown>): Book {
  const now = Date.now();
  const book: Book = {
    id: row.id as string,
    title: row.title as string,
    author: row.author as string,
    coverUrl: (row.cover_url as string) ?? "",
    stage: row.stage as Stage,
    position: (row.position as number) ?? 0,
    createdAt: row.created_at ? new Date(row.created_at as string).getTime() : now,
    updatedAt: row.updated_at ? new Date(row.updated_at as string).getTime() : now,
    isReading: (row.is_reading as boolean) ?? false,
  };

  if (row.notes) book.notes = row.notes as string;
  if (row.store_url) book.storeUrl = row.store_url as string;
  if (row.isbn) book.isbn = row.isbn as string;
  if (row.ol_work_id) book.olWorkId = row.ol_work_id as string;
  if (row.deleted_at) book.deletedAt = new Date(row.deleted_at as string).getTime();

  return book;
}

// ---- Sync State ----

export type SyncStatus = "synced" | "syncing" | "unsynced";

type SyncListener = (status: SyncStatus) => void;
const listeners = new Set<SyncListener>();
let currentStatus: SyncStatus = "synced";

export function onSyncStatusChange(listener: SyncListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSyncStatus(): SyncStatus {
  return currentStatus;
}

function setStatus(status: SyncStatus) {
  currentStatus = status;
  listeners.forEach((fn) => fn(status));
}

/**
 * Recomputes the status from what is actually on disk.
 *
 * `currentStatus` is module state initialised to "synced", so before this
 * existed every page load reported a clean sync no matter how many writes were
 * queued or refused — the UI could not have warned about either. Call on boot.
 */
export async function refreshSyncStatus(): Promise<{
  pending: number;
  rejected: number;
}> {
  if (typeof window === "undefined" || !db) return { pending: 0, rejected: 0 };

  const pending = await db.sync_queue.count();
  const rejected = await db.sync_failures.count();
  setStatus(pending > 0 || rejected > 0 ? "unsynced" : "synced");
  return { pending, rejected };
}

/** Books the cloud refused, newest first. Empty is the healthy case. */
export async function getSyncFailures(): Promise<SyncFailure[]> {
  if (typeof window === "undefined" || !db) return [];
  const failures = await db.sync_failures.toArray();
  return failures.sort((a, b) => b.at - a.at);
}

// ---- Queue Operations ----

/** `restoredAt` is for backup restores only: see importBooks. */
export async function enqueueUpsert(book: Book, restoredAt?: string): Promise<void> {
  if (typeof window === "undefined" || !db) return;
  await db.sync_queue.add({
    bookId: book.id,
    operation: "upsert",
    payload: book,
    createdAt: Date.now(),
    ...(restoredAt && { restoredAt }),
  });
  flushQueue();
}

export async function enqueueDelete(bookId: string): Promise<void> {
  if (typeof window === "undefined" || !db) return;
  await db.sync_queue.add({
    bookId,
    operation: "delete",
    payload: { id: bookId } as Partial<Book>,
    createdAt: Date.now(),
  });
  flushQueue();
}

// ---- Flush (Push) ----

// 408 (timeout) and 429 (rate limit) are 4xx but worth retrying.
const RETRYABLE_CLIENT_STATUSES = new Set([408, 429]);

/**
 * Classifies a Supabase response status as a permanent failure (drop the queue
 * entry) or a transient one (keep it for retry).
 *
 * Classify on status, never on the shape of the error object: postgrest-js
 * reports client-side fetch failures — offline, flaky network, aborted request —
 * as `{ status: 0, error: { code: "", ... } }`. The `code` key is always present,
 * so testing for it marked every network blip permanent and silently deleted the
 * book from the queue. Only PostgREST answering 4xx (RLS denial, constraint
 * violation, malformed row) means retrying can never help.
 */
export function isPermanentSyncError(status: number | undefined): boolean {
  if (typeof status !== "number") return false;
  return status >= 400 && status < 500 && !RETRYABLE_CLIENT_STATUSES.has(status);
}

/** Every queue entry of one book, reduced to the one worth sending. */
export interface QueueGroup {
  bookId: string;
  /** The newest entry: the only one whose state the cloud should end up with. */
  latest: SyncQueueEntry;
  /** Ids of all the book's entries, to clear once `latest` is settled. */
  ids: number[];
  /** The newest restore among the entries, kept when the book is edited after it. */
  restoredAt?: string;
}

/**
 * Collapses the queue to one entry per book, the newest.
 *
 * The queue is append-only: moving a book enqueues every book of the column, so
 * two moves leave two entries per book and only the second still matters. One
 * entry per book is also what makes a batch upsert legal — Postgres refuses an
 * `ON CONFLICT DO UPDATE` that touches the same row twice in one statement.
 *
 * `entries` must be in queue order (ascending id), which is what Dexie's
 * `toArray()` returns for the auto-increment primary key.
 */
export function coalesceQueue(entries: SyncQueueEntry[]): QueueGroup[] {
  const groups = new Map<string, QueueGroup>();
  for (const entry of entries) {
    const group = groups.get(entry.bookId);
    if (group) {
      group.latest = entry;
      group.restoredAt = entry.restoredAt ?? group.restoredAt;
      if (entry.id !== undefined) group.ids.push(entry.id);
    } else {
      groups.set(entry.bookId, {
        bookId: entry.bookId,
        latest: entry,
        restoredAt: entry.restoredAt,
        ids: entry.id !== undefined ? [entry.id] : [],
      });
    }
  }
  return [...groups.values()];
}

// One upsert request carries at most this many books, and at most this many
// characters of JSON. The second cap exists because a cover can be a base64
// `data:` URL stored in the row (resolveCoverUrl's offline fallback): a column
// of photographed covers would otherwise be one multi-megabyte request. Both
// values are a conservative choice, not a documented server limit.
export const UPSERT_BATCH_MAX_ROWS = 200;
export const UPSERT_BATCH_MAX_CHARS = 1_000_000;

/**
 * Splits `items` into consecutive batches of at most `maxItems` items and
 * `maxSize` total size. An item larger than `maxSize` on its own still gets a
 * batch to itself — it has to be sent somehow.
 */
export function chunkBySize<T>(
  items: T[],
  maxItems: number,
  maxSize: number,
  sizeOf: (item: T) => number,
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentSize = 0;
  for (const item of items) {
    const size = sizeOf(item);
    if (current.length > 0 && (current.length >= maxItems || currentSize + size > maxSize)) {
      chunks.push(current);
      current = [];
      currentSize = 0;
    }
    current.push(item);
    currentSize += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

type FlushResult = { flushed: number; failed: number };

// The flush in progress, if any. A call that arrives meanwhile is handed this
// same promise, so a caller that awaits flushQueue() always waits for a pass
// that started after its own entries were queued.
let activeFlush: Promise<FlushResult> | null = null;
// Set by a flushQueue() call that arrives while a flush is running: the running
// flush has already read the queue, so whatever that call was for needs a pass
// of its own. Without it the entry waits for the 5-minute timer, warning shown.
let flushRequested = false;

/**
 * Pushes the queue to the cloud. At most one flush runs at a time.
 *
 * The lock is taken before the first await. It used to be set only after the
 * session and the queue had been read, so every call made in that window passed
 * the guard and pushed the whole queue again: moving a book in a column of N
 * books enqueues N entries and fired N flushes of N requests each.
 *
 * `flushed` and `failed` count books, not queue entries: several entries for
 * one book are one push. A caller that joins a running flush gets the totals of
 * that whole run, which may include books queued by someone else.
 */
export function flushQueue(): Promise<FlushResult> {
  if (!supabase || !db) return Promise.resolve({ flushed: 0, failed: 0 });
  if (activeFlush) {
    flushRequested = true;
    return activeFlush;
  }
  activeFlush = runFlush();
  return activeFlush;
}

async function runFlush(): Promise<FlushResult> {
  let flushed = 0;
  let failed = 0;

  try {
    // Another pass only when a call came in during the last one — never because
    // entries failed, or a transient error would spin here instead of waiting.
    do {
      flushRequested = false;
      const pass = await flushPass();
      flushed += pass.flushed;
      failed += pass.failed;
    } while (flushRequested);
  } finally {
    // Released in the same synchronous step as the loop's last check. Clearing
    // it from a `.finally()` on the promise would leave a microtask gap in which
    // a new call could join a flush that will never run another pass.
    activeFlush = null;
  }
  return { flushed, failed };
}

/** Same book, apart from its position and its dates. An empty field is an absent one. */
function sameContent(one: Partial<Book>, other: Partial<Book>): boolean {
  const content = (book: Partial<Book>) =>
    JSON.stringify(
      mapBookToSupabase({ ...(book as Book), position: 0, createdAt: 1, updatedAt: 1, deletedAt: undefined }, ""),
      (_key, value) => (value === "" ? null : value),
    );
  return content(one) === content(other);
}

/**
 * Gives restored books the date the cloud kept for them.
 *
 * The cloud dates a restore after the copy it replaces, so later than the file does.
 * Until the device knows that date, the cloud takes whatever comes next from it (a
 * renumbered neighbour, a note written on a slow clock) for an older copy, refuses
 * it, and the next pull overwrites it. That includes changes queued while the
 * restore was being sent, hence the queue. Done before the restore leaves the queue,
 * so that a pull under way still leaves these books alone.
 *
 * Only when the cloud kept what was sent. A restore sent again after a lost answer is
 * refused, and the row that comes back may be a newer edit from another device: its
 * date on the old content would let this device overwrite it. The next pull brings it.
 */
async function adoptRestoreDates(groups: QueueGroup[], rows: Array<Record<string, unknown>>): Promise<void> {
  const kept = new Map(rows.map((row) => [row.id, mapSupabaseToBook(row)]));
  await db.transaction("rw", db.books, db.sync_queue, async () => {
    const queue = await db.sync_queue.toArray();
    for (const { bookId, latest, ids, restoredAt } of groups) {
      const sentDate = latest.payload.updatedAt;
      const keptBook = kept.get(bookId);
      if (!restoredAt || !keptBook || sentDate === undefined || !sameContent(keptBook, latest.payload)) continue;
      const keptDate = keptBook.updatedAt;
      if (keptDate <= sentDate) continue;
      // The copy that was sent takes the date; an edit made since stays after it.
      const redate = (date: number) => (date === sentDate ? keptDate : Math.max(date, keptDate + 1));

      const book = await db.books.get(bookId);
      if (book) await db.books.update(bookId, { updatedAt: redate(book.updatedAt) });
      for (const { id, bookId: queuedId, payload } of queue) {
        if (queuedId !== bookId || id === undefined || ids.includes(id) || payload.updatedAt === undefined) continue;
        await db.sync_queue.update(id, { payload: { ...payload, updatedAt: redate(payload.updatedAt) } });
      }
    }
  });
}

async function flushPass(): Promise<FlushResult> {
  if (!supabase || !db) return { flushed: 0, failed: 0 };

  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) return { flushed: 0, failed: 0 };

  const userId = session.user.id;
  const entries = await db.sync_queue.toArray();
  if (entries.length === 0) return { flushed: 0, failed: 0 };

  setStatus("syncing");

  const client = supabase;
  const queue = db.sync_queue;
  const failures = db.sync_failures;
  let flushed = 0;
  let failed = 0;

  const bookIdsOf = (groups: QueueGroup[]) => groups.map((group) => group.bookId);

  // One bulk delete per table rather than one delete per entry: a column moved
  // twice is hundreds of entries, and clearing them one transaction at a time
  // keeps the queue non-empty — and the warning due at the next launch — for as
  // long as it takes. If the delete fails the entries stay queued and are pushed
  // again, which an upsert makes harmless.
  const settle = async (groups: QueueGroup[]) => {
    await queue.bulkDelete(groups.flatMap((group) => group.ids));
    await failures.bulkDelete(bookIdsOf(groups));
    flushed += groups.length;
  };

  // Retrying cannot help, so the entries go — but record the refusal, or the
  // book silently exists on this device only, forever.
  const refuse = async (group: QueueGroup, status: number, message: string) => {
    await failures.put({
      bookId: group.bookId,
      title: (group.latest.payload as Book).title ?? group.bookId,
      status,
      message,
      at: Date.now(),
    });
    await queue.bulkDelete(group.ids);
    failed++;
  };

  // A thrown exception carries no status, so it cannot be shown to be
  // permanent — keep the entries and retry rather than risk losing a book.
  const keepAfterThrow = (groups: QueueGroup[], err: unknown) => {
    console.error("Sync flush threw for", bookIdsOf(groups), "(transient, will retry)", err);
    failed += groups.length;
  };

  type Response = { error: { message?: string } | null; status: number; data?: unknown };

  const outcomeOf = (res: Response, groups: QueueGroup[]): "ok" | "refused" | "retry" => {
    if (!res.error) return "ok";
    const permanent = isPermanentSyncError(res.status);
    console.error(
      "Sync flush error for",
      bookIdsOf(groups),
      `status ${res.status}`,
      permanent ? "(permanent)" : "(transient, will retry)",
      res.error,
    );
    return permanent ? "refused" : "retry";
  };

  type PendingUpsert = {
    group: QueueGroup;
    row: ReturnType<typeof mapBookToSupabase> & { restored_at?: string };
    size: number;
  };
  const upserts: PendingUpsert[] = [];
  const deletes: QueueGroup[] = [];

  for (const group of coalesceQueue(entries)) {
    try {
      if (group.latest.operation === "delete") {
        deletes.push(group);
        continue;
      }
      // A record the cloud cannot accept would either 400 forever or, with an
      // invalid date, throw inside mapBookToSupabase — and a throw counts as
      // transient, so it would be retried on every flush for good. Reject it
      // here instead, where it gets recorded and reported.
      const check = validateBookRecord(group.latest.payload);
      if (!check.ok) {
        console.error("Sync flush rejected book", group.bookId, check.reason);
        await refuse(group, 0, check.reason);
        continue;
      }
      const row = {
        ...mapBookToSupabase(group.latest.payload as Book, userId),
        ...(group.restoredAt && { restored_at: group.restoredAt }),
      };
      upserts.push({ group, row, size: JSON.stringify(row).length });
    } catch (err) {
      keepAfterThrow([group], err);
    }
  }

  // A batch is one statement: a single row Postgres refuses takes every other
  // row down with it. So a batch that is refused outright is sent again row by
  // row, which finds the offender and lets the rest through. A transient
  // failure is not split: the network would only fail that many more times.
  const pushUpserts = async (batch: PendingUpsert[]): Promise<void> => {
    const groups = batch.map((item) => item.group);
    try {
      const request = client.from("books").upsert(batch.map((item) => item.row));
      const restoring = groups.some((group) => group.restoredAt);
      const res: Response = await (restoring ? request.select("*") : request);
      const outcome = outcomeOf(res, groups);

      if (outcome === "ok") {
        if (restoring) await adoptRestoreDates(groups, (res.data ?? []) as Array<Record<string, unknown>>);
        await settle(groups);
      } else if (outcome === "retry") {
        failed += batch.length;
      } else if (batch.length > 1) {
        for (const item of batch) await pushUpserts([item]);
      } else {
        await refuse(groups[0], res.status, res.error?.message ?? "");
      }
    } catch (err) {
      keepAfterThrow(groups, err);
    }
  };

  const batches = chunkBySize(
    upserts,
    UPSERT_BATCH_MAX_ROWS,
    UPSERT_BATCH_MAX_CHARS,
    (item) => item.size,
  );
  for (const batch of batches) await pushUpserts(batch);

  for (const group of deletes) {
    try {
      // The server replaces both dates with its own (migration 010).
      const now = new Date().toISOString();
      const res: Response = await client
        .from("books")
        .update({ deleted_at: now, updated_at: now })
        .eq("id", group.bookId)
        .eq("user_id", userId);
      const outcome = outcomeOf(res, [group]);

      if (outcome === "ok") await settle([group]);
      else if (outcome === "retry") failed++;
      else await refuse(group, res.status, res.error?.message ?? "");
    } catch (err) {
      keepAfterThrow([group], err);
    }
  }

  await supabase.from("sync_metadata").upsert({
    user_id: userId,
    last_synced_at: new Date().toISOString(),
  });

  // Derive from disk rather than from `failed`: a rejection recorded on an
  // earlier run must keep the status dirty even if this run pushed cleanly.
  await refreshSyncStatus();
  return { flushed, failed };
}

// ---- Per-Device Sync Cursor ----

// A date of arrival in the cloud (books.synced_at), not of edit: the key is new
// since migration 010, so every device starts with one full pull.
export function syncCursorKey(userId: string): string {
  return `tsundoku_arrival_${userId}`;
}

export function resetLocalSyncCursor(userId: string): void {
  try {
    localStorage.removeItem(syncCursorKey(userId));
  } catch {
    // localStorage unavailable
  }
}

function getLocalSyncCursor(userId: string): string | null {
  try {
    return localStorage.getItem(syncCursorKey(userId));
  } catch {
    return null;
  }
}

// How far behind the newest arrival the cursor stays. synced_at is the server's
// date for the start of a write, so a write still in progress during a pull lands
// with a date the pull has already passed. Merging a row twice changes nothing.
const CURSOR_OVERLAP_MS = 30_000; // 30 seconds

// The newest arrival seen by the last pull that moved the cursor, and when that pull
// ended, on a clock nobody can set. In memory: a reload costs one more overlap.
let lastSeen: { userId: string; arrival: number; endedAt: number } | null = null;

/** `firstPage` and not every row: one written after its page was read is not in it. */
function setLocalSyncCursor(
  userId: string,
  firstPage: Array<Record<string, unknown>>,
  startedAt: number
): void {
  // The cursor only ever holds a date the server gave. Nothing received means
  // nothing to learn from, and a schema without synced_at (before migration 010)
  // leaves no cursor, so every pull stays a full one instead of failing.
  const arrivals = firstPage.map((r) => Date.parse(r.synced_at as string));
  if (arrivals.length === 0 || arrivals.some(Number.isNaN)) return;
  const arrival = Math.max(...arrivals);

  // Seen again by a pull that started a whole overlap after another had ended: any
  // write dated up to there has landed and has just been read. Without this, every
  // pull would download the last batch again, the whole library after an import.
  // The extra millisecond covers the microseconds a JavaScript date drops.
  const settled =
    lastSeen?.userId === userId &&
    lastSeen.arrival === arrival &&
    startedAt - lastSeen.endedAt >= CURSOR_OVERLAP_MS;
  if (lastSeen?.userId !== userId || lastSeen.arrival !== arrival) {
    lastSeen = { userId, arrival, endedAt: performance.now() };
  }

  try {
    const cursor = settled ? arrival + 1 : arrival - CURSOR_OVERLAP_MS;
    // Never back over what a settled cursor has already left behind.
    const current = Date.parse(getLocalSyncCursor(userId) ?? "");
    if (current >= cursor) return;
    localStorage.setItem(syncCursorKey(userId), new Date(cursor).toISOString());
  } catch {
    // localStorage unavailable
  }
}

// ---- Pull ----

let pulling = false;

/** A queued deletion or restore outranks any copy the cloud returns. */
const isDecidedHere = (group: QueueGroup) => group.latest.operation === "delete" || !!group.restoredAt;

export async function pullRemoteChanges(): Promise<void> {
  if (!supabase || !db || pulling) return;

  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) return;

  pulling = true;

  try {
    const userId = session.user.id;
    const localCursor = getLocalSyncCursor(userId);
    const startedAt = performance.now();

    // The rows fetched below may predate a deletion made here, which can reach the
    // cloud and leave the queue before they are merged: note what is here, and
    // what is waiting to be sent, before asking.
    const presentBefore = new Set(await db.books.toCollection().primaryKeys());
    const queuedBefore = coalesceQueue(await db.sync_queue.toArray());

    // On first pull (no local cursor) fetch ALL books. PostgREST caps rows per
    // request, so page through and gather every page before merging or moving the
    // cursor: a failed page aborts the pull with nothing applied, instead of
    // advancing the cursor past unread rows. The order is the id alone: a row
    // written during the pull changes its synced_at, and sorting on it would shift
    // the pages and skip a neighbour.
    const remoteRows: Array<Record<string, unknown>> = [];
    for (let page = 0; ; page++) {
      let query = supabase
        .from("books")
        .select("*")
        .eq("user_id", userId);

      if (localCursor) {
        query = query.gt("synced_at", localCursor);
      }

      const { data, error } = await query
        .order("id")
        .range(page * REMOTE_PAGE_SIZE, (page + 1) * REMOTE_PAGE_SIZE - 1);

      if (error || !data) return;
      remoteRows.push(...data);
      if (data.length < REMOTE_PAGE_SIZE) break;
    }

    // Read again: something may have been queued meanwhile.
    const queued = [...queuedBefore, ...coalesceQueue(await db.sync_queue.toArray())];
    const pending = new Set(queued.map((group) => group.bookId));
    const decided = new Set(queued.filter(isDecidedHere).map((group) => group.bookId));

    let allSucceeded = true;

    for (const row of remoteRows) {
      try {
        const remoteBook = mapSupabaseToBook(row);
        if (decided.has(remoteBook.id)) continue;

        if (remoteBook.deletedAt) {
          // A deletion always wins, whatever the dates: comparing them would let
          // a device whose clock runs ahead keep the book and push it back.
          await db.books.delete(remoteBook.id);
          continue;
        }

        // Here before the request and gone now: deleted here during the pull.
        const localBook = await db.books.get(remoteBook.id);
        const takeRemote = localBook
          ? remoteBook.updatedAt > localBook.updatedAt
          : !presentBefore.has(remoteBook.id);
        if (takeRemote) {
          await db.books.put(remoteBook);
        } else if (
          // Two edits can carry the same date (each is dated just after a copy that
          // came from a clock running ahead). The cloud kept the last one sent. The
          // position stays: adding a book renumbers its neighbours here only.
          localBook?.updatedAt === remoteBook.updatedAt &&
          !pending.has(remoteBook.id) &&
          !sameContent(localBook, remoteBook)
        ) {
          await db.books.put({ ...remoteBook, position: localBook.position });
        }
      } catch (err) {
        console.error("pullRemoteChanges: failed to write book", row.id, err);
        allSucceeded = false;
      }
    }

    // Only advance cursor if all writes succeeded — otherwise retry on next pull
    if (allSucceeded) {
      setLocalSyncCursor(userId, remoteRows.slice(0, REMOTE_PAGE_SIZE), startedAt);

      await supabase.from("sync_metadata").upsert({
        user_id: userId,
        last_synced_at: new Date().toISOString(),
      });
    }
  } finally {
    pulling = false;
  }
}

// ---- Full Sync (pull + flush) ----

export async function fullSync(): Promise<void> {
  await pullRemoteChanges();
  await flushQueue();
}

// ---- Reconcile (repair books that never reached the cloud) ----

// PostgREST caps rows per request; page through rather than trust one response.
// Shared by the pull and the reconcile pager.
const REMOTE_PAGE_SIZE = 1000;

/**
 * Re-queues every local book the cloud does not have, or has an older copy of.
 *
 * The push queue is fire-and-forget: a book is enqueued once when it is added or
 * edited, and nothing ever re-checks that it landed. Any entry dropped by the
 * pre-fix classification bug (see isPermanentSyncError) is therefore invisible
 * and unrecoverable — the book stays local-only forever, on that device only.
 * This walks local state against remote state and repairs the divergence.
 *
 * Call after pullRemoteChanges(), so remote deletes have already been applied
 * locally and cannot be mistaken for books missing from the cloud.
 */
export async function reconcileLocalBooks(): Promise<{ queued: number }> {
  if (!supabase || !db) return { queued: 0 };

  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) return { queued: 0 };

  const userId = session.user.id;
  const remoteUpdatedAt = new Map<string, number>();
  const tombstoned = new Set<string>();

  for (let page = 0; ; page++) {
    const { data, error } = await supabase
      .from("books")
      .select("id,updated_at,deleted_at")
      .eq("user_id", userId)
      .order("id")
      .range(page * REMOTE_PAGE_SIZE, (page + 1) * REMOTE_PAGE_SIZE - 1);

    // A partial remote picture would re-upload books that already exist. Upsert
    // makes that harmless, but bail anyway rather than act on unknown state.
    if (error || !data) return { queued: 0 };

    for (const row of data) {
      const id = row.id as string;
      remoteUpdatedAt.set(id, row.updated_at ? new Date(row.updated_at as string).getTime() : 0);
      if (row.deleted_at) tombstoned.add(id);
    }

    if (data.length < REMOTE_PAGE_SIZE) break;
  }

  const localBooks = await db.books.toArray();
  const diverged = localBooks.filter((book) => {
    // Remotely deleted: pullRemoteChanges owns that decision and has already run.
    if (tombstoned.has(book.id)) return false;
    const remote = remoteUpdatedAt.get(book.id);
    return remote === undefined || book.updatedAt > remote;
  });

  for (const book of diverged) {
    await db.sync_queue.add({
      bookId: book.id,
      operation: "upsert" as const,
      payload: book,
      createdAt: Date.now(),
    });
  }

  return { queued: diverged.length };
}

/**
 * Full repair: drop the pull cursor, re-pull everything, then push whatever the
 * cloud is missing. Backs the "force resync" action in Settings.
 */
export async function forceReconcile(
  userId: string,
): Promise<{ queued: number; flushed: number; failed: number }> {
  resetLocalSyncCursor(userId);
  await pullRemoteChanges();
  const { queued } = await reconcileLocalBooks();
  const { flushed, failed } = await flushQueue();
  return { queued, flushed, failed };
}

// ---- Online/Offline listeners ----

export function startSyncListeners(): () => void {
  if (typeof window === "undefined") return () => {};

  const handleOnline = () => {
    fullSync();
  };

  window.addEventListener("online", handleOnline);

  const interval = setInterval(() => {
    if (navigator.onLine) fullSync();
  }, 5 * 60 * 1000);

  return () => {
    window.removeEventListener("online", handleOnline);
    clearInterval(interval);
  };
}
