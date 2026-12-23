import "fake-indexeddb/auto";
import Dexie from "dexie";
import { IDBFactory } from "fake-indexeddb";
import type { PGlite } from "@electric-sql/pglite";
import { vi } from "vitest";
import { createHarness, migration, migrationsUpTo, withMicroseconds, withoutCron } from "../../supabase/migrations/pglite-harness";
import type { Book } from "./types";

// Several devices and one cloud, for the sync suites: the real books.ts and sync.ts,
// one Dexie, one localStorage and one clock per device, and a real Postgres (PGlite)
// holding the real migrations, whose clock follows none of the devices. Only the
// HTTP layer is a stand-in. Synthetic data only.

type Row = Record<string, unknown>;
type Answer = { data: unknown; error: { message: string; code: string } | null; status: number };

const UID = "11111111-1111-4111-8111-111111111111";
const START = Date.UTC(2026, 0, 10, 12);
const MINUTE = 60_000;

export interface CloudRow extends Row {
  title: string;
  notes: string | null;
  deleted_at: Date | null;
}

export async function createCloud({ schema = "010", then = "" }: { schema?: string; then?: string } = {}) {
  const { db: pg, as }: { db: PGlite; as: Awaited<ReturnType<typeof createHarness>>["as"] } = await createHarness();
  for (const file of migrationsUpTo(schema)) {
    const text = withoutCron(migration(file));
    await pg.exec(file.startsWith("010") ? withMicroseconds(text) : text);
  }
  if (then) await pg.exec(withMicroseconds(then));
  await pg.query("INSERT INTO auth.users (id, email) VALUES ($1, 'reader@example.test')", [UID]);

  let now = START;
  let skew = 0;
  let offline = false;
  let currentStore = new Map<string, string>();
  const refusals: string[] = [];
  let downloaded = 0;
  let afterAnswer: ((request: string) => Promise<void>) | null = null;

  const onDeviceTime = () => vi.setSystemTime(now + skew);

  // PGlite reads the same Date as the code under test, so the server's time is set
  // around each statement, one statement at a time.
  let lock: Promise<unknown> = Promise.resolve();
  function sql(text: string, params: unknown[]): Promise<Row[]> {
    const statement = lock.then(async () => {
      vi.setSystemTime(now);
      try {
        return (await as("authenticated", UID, () => pg.query<Row>(text, params))).rows;
      } finally {
        onDeviceTime();
      }
    });
    lock = statement.catch(() => {});
    return statement;
  }

  const quoted = (name: string) => `"${name}"`;

  /** The part of the Supabase query builder that sync.ts uses, sent to Postgres. */
  function from(table: string) {
    const params: unknown[] = [];
    const filters: string[] = [];
    const order: string[] = [];
    let columns = "*";
    let page = "";
    let request = "select";
    let write: ((where: string) => Promise<Row[]>) | null = null;
    let returning = "";
    const param = (value: unknown) => `$${params.push(value)}`;

    async function send(): Promise<Answer> {
      if (offline) return { data: null, error: { message: "Failed to fetch", code: "" }, status: 0 };
      const where = filters.length > 0 ? ` WHERE ${filters.join(" AND ")}` : "";
      const sorted = order.length > 0 ? ` ORDER BY ${order.join(", ")}` : "";
      try {
        const rows = write
          ? await write(where)
          : await sql(`SELECT ${columns} FROM ${table}${where}${sorted}${page}`, params);
        if (table === "books" && !write) downloaded += rows.length;
        // PostgREST answers in JSON: dates are strings.
        return { data: JSON.parse(JSON.stringify(rows)), error: null, status: 200 };
      } catch (err) {
        const { message, code } = err as { message: string; code: string };
        refusals.push(message);
        return { data: null, error: { message, code }, status: 400 };
      }
    }

    const query = {
      select: (names = "*") => ((columns = names), (returning = ` RETURNING ${names}`), query),
      eq: (name: string, value: unknown) => (filters.push(`${quoted(name)} = ${param(value)}`), query),
      gt: (name: string, value: unknown) => (filters.push(`${quoted(name)} > ${param(value)}`), query),
      order: (name: string) => (order.push(quoted(name)), query),
      range: (first: number, last: number) => ((page = ` LIMIT ${last - first + 1} OFFSET ${first}`), query),
      update: (values: Row) => {
        request = "update";
        write = (where) => {
          const set = Object.entries(values).map(([name, value]) => `${quoted(name)} = ${param(value)}`);
          return sql(`UPDATE ${table} SET ${set.join(", ")}${where}`, params);
        };
        return query;
      },
      // As PostgREST does it: the columns of the batch are the union of its rows' keys.
      upsert: (body: Row | Row[]) => {
        request = "upsert";
        const batch = [body].flat();
        const names = [...new Set(batch.flatMap(Object.keys))].map(quoted);
        const key = table === "books" ? "id" : "user_id";
        write = () =>
          sql(
            `INSERT INTO ${table} (${names}) SELECT ${names} FROM json_populate_recordset(null::${table}, $1)
             ON CONFLICT (${key}) DO UPDATE SET ${names.map((name) => `${name} = EXCLUDED.${name}`)}${returning}`,
            [JSON.stringify(batch)],
          );
        return query;
      },
      then: <T>(resolve: (answer: Answer) => T, reject?: (err: unknown) => T) =>
        send()
          .then(async (answer) => {
            await afterAnswer?.(`${table} ${request}`);
            return answer;
          })
          .then(resolve, reject),
    };
    return query;
  }

  const supabase = {
    from,
    auth: { getSession: async () => ({ data: { session: { user: { id: UID } } } }) },
  };

  async function device(name: string, { clock = 0 }: { clock?: number } = {}) {
    const store = new Map<string, string>();
    vi.resetModules();
    vi.doMock("./supabase", () => ({ supabase }));
    // Dexie itself is shared; each database keeps the factory it was opened with.
    Dexie.dependencies.indexedDB = new IDBFactory();
    const books = await import("./books");
    const sync = await import("./sync");
    const { db } = await import("./db");
    await db.open();

    /** Until everything the gesture queued has been sent, or has failed to be. */
    async function settle() {
      for (let round = 0; round < 100; round++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await sync.flushQueue();
        if (round >= 2 && (offline || (await db.sync_queue.count()) === 0)) return;
      }
      throw new Error(`${name}: the queue never emptied. ${refusals.join(" | ")}`);
    }

    /** Runs a gesture on this device, on its own clock, and lets its pushes finish. */
    async function run<T>(gesture: () => Promise<T>, options: { offline?: boolean } = {}): Promise<T> {
      currentStore = store;
      skew = clock * MINUTE;
      offline = options.offline ?? false;
      onDeviceTime();
      try {
        const result = await gesture();
        await settle();
        return result;
      } finally {
        offline = false;
        now += 1000;
      }
    }

    return {
      name,
      db,
      books,
      run,
      /** What happens by itself every five minutes. */
      sync: () => run(() => sync.fullSync()),
      /** "Force resync" in Settings. */
      resync: () => run(() => sync.forceReconcile(UID)),
      book: (id: string): Promise<Book | undefined> => db.books.get(id),
      has: async (id: string) => (await db.books.get(id)) !== undefined,
      close: () => db.close(),
    };
  }

  async function row(id: string): Promise<CloudRow | undefined> {
    return (await pg.query<CloudRow>("SELECT * FROM books WHERE id = $1", [id])).rows[0];
  }

  return {
    device,
    row,
    /** Errors Postgres answered: a refusal by migration 010 is silent and not one. */
    refusals,
    /** Runs `gesture` and says how many book rows the cloud sent back meanwhile. */
    async rowsDownloaded(gesture: () => Promise<unknown>) {
      const before = downloaded;
      await gesture();
      return downloaded - before;
    },
    /** Alive, as opposed to deleted or never received. */
    has: async (id: string) => (await row(id))?.deleted_at === null,
    wait: (minutes: number) => {
      now += minutes * MINUTE;
    },
    /** Runs between the answer of the server and the code that asked for it. */
    set afterAnswer(hook: typeof afterAnswer) {
      afterAnswer = hook;
    },
    /** A write that started `seconds` ago and is only visible now. */
    async landLate(id: string, notes: string, seconds: number) {
      await pg.exec("ALTER TABLE books DISABLE TRIGGER USER");
      await pg.query(
        "UPDATE books SET notes = $1, updated_at = updated_at + interval '1 minute', synced_at = $2 WHERE id = $3",
        [notes, new Date(now - seconds * 1000).toISOString(), id],
      );
      await pg.exec("ALTER TABLE books ENABLE TRIGGER USER");
    },
    async purge() {
      vi.setSystemTime(now);
      await pg.query("SELECT purge_soft_deleted_books()");
    },
    /** An empty cloud and a fresh clock, on the same schema. */
    async reset() {
      vi.useFakeTimers({ toFake: ["Date"], now: START });
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => currentStore.get(key) ?? null,
        setItem: (key: string, value: string) => void currentStore.set(key, value),
        removeItem: (key: string) => void currentStore.delete(key),
      });
      vi.spyOn(performance, "now").mockImplementation(() => now);
      vi.spyOn(console, "error").mockImplementation(() => {});
      now = START;
      afterAnswer = null;
      refusals.length = 0;
      await pg.exec("DELETE FROM books; DELETE FROM sync_metadata;");
    },
    close: () => pg.close(),
  };
}

export type Cloud = Awaited<ReturnType<typeof createCloud>>;
export type Device = Awaited<ReturnType<Cloud["device"]>>;

export const newBook = (title: string) => ({ title, author: "Author", coverUrl: "", stage: "tsundoku" as const });

export function restoreGlobals() {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}
