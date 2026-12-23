// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createHarness, migration, migrationsUpTo, rollback, withMicroseconds, withoutCron } from "./pglite-harness";

// Migration 010 on PGlite behind the shared Supabase stand-ins. Every write refused
// because of 010 is first shown to go through on 001-009, so a green run is not a
// harness that refuses everything. Synthetic rows only.

type Harness = Awaited<ReturnType<typeof createHarness>>;
type Row = Record<string, unknown> & {
  title: string;
  notes: string | null;
  updated_at: Date;
  deleted_at: Date | null;
  purged_at: Date | null;
  synced_at: Date;
  restored_at: Date | null;
};

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MIGRATION = migration("010_book_arrival.sql");
const EDITED = "2026-06-01T12:00:00.000Z";
const BEFORE_EDIT = "2026-05-01T12:00:00.000Z";
const FAR_FUTURE = "2099-01-01T00:00:00.000Z";

async function schemaWithout010(): Promise<Harness> {
  const h = await createHarness();
  for (const f of migrationsUpTo("009")) await h.db.exec(withoutCron(migration(f)));
  await h.db.exec(
    `INSERT INTO auth.users (id, email) VALUES ('${A}', 'a@example.test'), ('${B}', 'b@example.test');`,
  );
  return h;
}

/** What the app sends: a whole-row upsert, as PostgREST runs it. */
async function push(h: Harness, uid: string, row: Record<string, unknown>) {
  const full = {
    user_id: uid,
    title: "Title",
    author: "Author",
    stage: "tsundoku",
    created_at: EDITED,
    updated_at: EDITED,
    deleted_at: null,
    ...row,
  };
  const columns = Object.keys(full);
  await h.as("authenticated", uid, () =>
    h.db.query(
      `INSERT INTO books (${columns}) SELECT ${columns} FROM json_populate_recordset(null::books, $1)
       ON CONFLICT (id) DO UPDATE SET ${columns.map((c) => `${c} = EXCLUDED.${c}`)}`,
      [JSON.stringify([full])],
    ),
  );
}

/** The app's deletion, dated by the device. */
const remove = (h: Harness, uid: string, id: string, date = EDITED) =>
  h.as("authenticated", uid, () =>
    h.db.query("UPDATE books SET deleted_at = $1, updated_at = $1 WHERE id = $2 AND user_id = $3", [date, id, uid]),
  );

const row = async (db: PGlite, id: string) =>
  (await db.query<Row>("SELECT * FROM books WHERE id = $1", [id])).rows[0];

/** Two writes in the same millisecond carry the same date: wait before comparing. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

const YEAR_NOW = new Date().getFullYear();

describe("before 010 (controls)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await schemaWithout010();
  }, 60_000);
  afterAll(() => h.db.close());

  it("lets an old copy bring a deleted book back", async () => {
    await push(h, A, { id: "x" });
    await remove(h, A, "x");
    await push(h, A, { id: "x", updated_at: BEFORE_EDIT });
    expect((await row(h.db, "x")).deleted_at).toBeNull();
  });

  it("lets an older copy erase a newer note", async () => {
    await push(h, A, { id: "n", notes: "newer" });
    await push(h, A, { id: "n", notes: null, updated_at: BEFORE_EDIT });
    expect((await row(h.db, "n")).notes).toBeNull();
  });

  it("dates a deletion by the device, and knows no arrival date", async () => {
    await push(h, A, { id: "d" });
    await remove(h, A, "d", "2001-01-01T00:00:00Z");
    const d = await row(h.db, "d");
    expect(d.deleted_at?.getUTCFullYear()).toBe(2001);
    expect(d).not.toHaveProperty("synced_at");
  });
});

describe("010_book_arrival.sql", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await schemaWithout010();
    await h.db.exec(withMicroseconds(MIGRATION));
  }, 60_000);
  afterAll(() => h.db.close());
  afterEach(() => h.db.exec("DELETE FROM books"));

  describe("rule 1: a deleted book stays deleted", () => {
    it.each([
      ["an older copy", BEFORE_EDIT],
      ["a copy dated far ahead", FAR_FUTURE],
    ])("refuses %s, without an error, and dates the attempt", async (_, updated_at) => {
      await push(h, A, { id: "x" });
      await remove(h, A, "x");
      const before = await row(h.db, "x");
      await tick();
      await push(h, A, { id: "x", title: "Stale", updated_at });
      const after = await row(h.db, "x");
      expect(after).toMatchObject({ title: "Title", deleted_at: before.deleted_at, updated_at: before.updated_at });
      expect(after.synced_at.getTime()).toBeGreaterThan(before.synced_at.getTime());
    });

    it("lets the other rows of the same batch through", async () => {
      await push(h, A, { id: "gone" });
      await push(h, A, { id: "kept" });
      await remove(h, A, "gone");
      await h.as("authenticated", A, () =>
        h.db.query(
          `INSERT INTO books (id, user_id, title, author, stage, created_at, updated_at, deleted_at)
           SELECT id, $1, 'Pushed', 'Author', 'tsundoku', now(), now(), NULL FROM unnest(ARRAY['gone', 'kept', 'new']) AS id
           ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, updated_at = EXCLUDED.updated_at, deleted_at = EXCLUDED.deleted_at`,
          [A],
        ),
      );
      expect((await row(h.db, "gone")).deleted_at).not.toBeNull();
      expect((await row(h.db, "kept")).title).toBe("Pushed");
      expect((await row(h.db, "new")).title).toBe("Pushed");
    });
  });

  describe("rule 2: a backup restore, and only that, brings it back", () => {
    const restored_at = "2026-07-01T00:00:00.000Z";

    it("restores a deleted book from an old copy, dated after the deletion", async () => {
      await push(h, A, { id: "x" });
      await remove(h, A, "x");
      const { deleted_at } = await row(h.db, "x");
      await push(h, A, { id: "x", title: "Back", updated_at: BEFORE_EDIT, restored_at });
      const x = await row(h.db, "x");
      expect(x).toMatchObject({ title: "Back", deleted_at: null });
      expect(x.updated_at.getTime()).toBeGreaterThan(deleted_at!.getTime());
    });

    it("restores an older copy over a newer live one", async () => {
      await push(h, A, { id: "x", notes: "newer" });
      await push(h, A, { id: "x", notes: "from the file", updated_at: BEFORE_EDIT, restored_at });
      const x = await row(h.db, "x");
      expect(x.notes).toBe("from the file");
      expect(x.updated_at.toISOString()).toBe("2026-06-01T12:00:00.001Z");
    });

    it("does not bring it back twice when the same restore is sent again", async () => {
      await push(h, A, { id: "x" });
      await remove(h, A, "x");
      await push(h, A, { id: "x", restored_at });
      await remove(h, A, "x");
      await push(h, A, { id: "x", restored_at });
      expect((await row(h.db, "x")).deleted_at).not.toBeNull();
      await push(h, A, { id: "x" });
      const x = await row(h.db, "x");
      expect(x.deleted_at).not.toBeNull();
      // An ordinary push never erases the memory of the restore.
      expect(x.restored_at?.toISOString()).toBe(restored_at);
    });

    it("restores a book the purge has emptied, and the purge can take it again", async () => {
      await push(h, A, { id: "x" });
      await remove(h, A, "x");
      await h.db.exec("SELECT purge_soft_deleted_books(-1)");
      expect(await row(h.db, "x")).toMatchObject({ title: "", purged_at: expect.any(Date) });

      await push(h, A, { id: "x", title: "Stale", updated_at: FAR_FUTURE });
      expect(await row(h.db, "x")).toMatchObject({ title: "", purged_at: expect.any(Date) });

      await push(h, A, { id: "x", title: "Back", updated_at: BEFORE_EDIT, restored_at });
      expect(await row(h.db, "x")).toMatchObject({ title: "Back", deleted_at: null, purged_at: null });
    });
  });

  describe("rule 3: a deletion takes the server's date", () => {
    it("ignores the date of the device", async () => {
      await push(h, A, { id: "x" });
      await remove(h, A, "x", "2001-01-01T00:00:00Z");
      const x = await row(h.db, "x");
      expect(x.deleted_at?.getUTCFullYear()).toBeGreaterThanOrEqual(YEAR_NOW);
      expect(x.updated_at).toEqual(x.deleted_at);
    });

    // A deletion dated ahead with its copy would escape the 30-day purge.
    it("even over a copy dated ahead, whose edit date alone is kept", async () => {
      await push(h, A, { id: "x", updated_at: FAR_FUTURE });
      await remove(h, A, "x");
      const x = await row(h.db, "x");
      expect(x.deleted_at?.getUTCFullYear()).toBeLessThan(2099);
      expect(x.updated_at.toISOString()).toBe(FAR_FUTURE);
      await h.db.exec("SELECT purge_soft_deleted_books(-1)");
      expect((await row(h.db, "x")).title).toBe("");
    });
  });

  describe("rule 4: an older copy never replaces a newer one", () => {
    it("keeps the newer note", async () => {
      await push(h, A, { id: "x", notes: "newer" });
      await push(h, A, { id: "x", notes: null, updated_at: BEFORE_EDIT });
      expect((await row(h.db, "x")).notes).toBe("newer");
    });

    it("accepts a newer copy, and one of the same date (a renumbered neighbour)", async () => {
      await push(h, A, { id: "x", position: 0 });
      await push(h, A, { id: "x", position: 4 });
      expect((await row(h.db, "x")).position).toBe(4);
      await push(h, A, { id: "x", notes: "later", updated_at: "2026-06-01T12:00:00.001Z" });
      expect((await row(h.db, "x")).notes).toBe("later");
    });
  });

  // A browser's dates stop at the millisecond: a finer one could never be matched.
  describe("precision of the dates a client gets back", () => {
    const micros = async () =>
      (
        await h.db.query<{ n: number }>(
          "SELECT (extract(microseconds FROM updated_at)::int % 1000 + coalesce(extract(microseconds FROM deleted_at)::int % 1000, 0)) AS n FROM books WHERE id = 'x'",
        )
      ).rows[0].n;

    it("is the millisecond for a deletion and for a restore", async () => {
      await push(h, A, { id: "x" });
      await remove(h, A, "x");
      expect(await micros()).toBe(0);
      await push(h, A, { id: "x", restored_at: "2026-07-01T00:00:00Z" });
      expect(await micros()).toBe(0);
      // Control: this server does count microseconds.
      const { rows } = await h.db.query("SELECT 1 FROM books WHERE synced_at <> date_trunc('milliseconds', synced_at)");
      expect(rows).toHaveLength(1);
    });

    it("does not have a copy refused for microseconds it cannot carry", async () => {
      await push(h, A, { id: "x" });
      await h.db.exec("UPDATE books SET updated_at = '2026-06-01T12:00:00.000456Z' WHERE id = 'x'");
      await push(h, A, { id: "x", position: 3 });
      expect((await row(h.db, "x")).position).toBe(3);
      await h.db.exec("UPDATE books SET updated_at = '2026-06-01T12:00:00.000456Z' WHERE id = 'x'");
      await push(h, A, { id: "x", updated_at: BEFORE_EDIT, restored_at: "2026-07-02T00:00:00Z" });
      expect(await micros()).toBe(0);
      expect((await row(h.db, "x")).updated_at.toISOString()).toBe("2026-06-01T12:00:00.001Z");
    });
  });

  describe("rule 5: every write is dated by the server", () => {
    it("on insert and on update, whatever the client sends", async () => {
      await push(h, A, { id: "x", synced_at: "1999-01-01T00:00:00Z" });
      expect((await row(h.db, "x")).synced_at.getUTCFullYear()).toBeGreaterThanOrEqual(YEAR_NOW);
      await push(h, A, { id: "x", synced_at: FAR_FUTURE });
      expect((await row(h.db, "x")).synced_at.getUTCFullYear()).toBeLessThan(2099);
    });

    it("including the nightly purge and an owner's fix, neither of which is refused", async () => {
      await push(h, A, { id: "x" });
      await remove(h, A, "x");
      const deleted = await row(h.db, "x");
      await tick();
      await h.db.exec("SELECT purge_soft_deleted_books(-1)");
      const purged = await row(h.db, "x");
      expect(purged.title).toBe("");
      expect(purged.synced_at.getTime()).toBeGreaterThan(deleted.synced_at.getTime());

      await push(h, A, { id: "y" });
      await h.db.query("UPDATE books SET title = 'Fixed', updated_at = $1 WHERE id = 'y'", [BEFORE_EDIT]);
      expect((await row(h.db, "y")).title).toBe("Fixed");
    });
  });

  describe("access", () => {
    it("lets no account touch the row of another, restore included", async () => {
      await push(h, B, { id: "b-book" });
      const before = await row(h.db, "b-book");
      const restored_at = "2026-07-01T00:00:00.000Z";
      await expect(push(h, A, { id: "b-book", title: "Taken", restored_at })).rejects.toThrow(/row-level security/);
      await h.as("authenticated", A, () =>
        h.db.query("UPDATE books SET title = 'Taken', restored_at = $1 WHERE id = 'b-book'", [restored_at]),
      );
      await remove(h, A, "b-book");
      expect(await row(h.db, "b-book")).toEqual(before);
      // Control: the owner of the row can.
      await push(h, B, { id: "b-book", title: "Mine", updated_at: "2026-06-02T00:00:00Z" });
      expect((await row(h.db, "b-book")).title).toBe("Mine");
    });

    it("lets no account give its row away, nor read another's arrival date", async () => {
      await push(h, A, { id: "x" });
      await expect(
        h.as("authenticated", A, () => h.db.query("UPDATE books SET user_id = $1 WHERE id = 'x'", [B])),
      ).rejects.toThrow(/row-level security/);
      const seen = await h.as("authenticated", B, () => h.db.query("SELECT synced_at FROM books"));
      expect(seen.rows).toHaveLength(0);
    });

    it("runs as the caller with a fixed, empty search_path", async () => {
      const { rows } = await h.db.query(
        "SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'stamp_book_arrival'",
      );
      expect(rows).toEqual([{ prosecdef: false, proconfig: ['search_path=""'] }]);
    });

    it("runs before the purge trigger, which Postgres orders by name", async () => {
      const { rows } = await h.db.query<{ tgname: string }>(
        `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.books'::regclass
         AND tgtype & 2 = 2 AND NOT tgisinternal ORDER BY tgname`,
      );
      expect(rows.map((r) => r.tgname)).toEqual(["trg_books_arrival", "trg_keep_purge_state_consistent"]);
    });

    it("adds nothing to the public shelf", async () => {
      const { rows } = await h.db.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'public_shelf'",
      );
      const names = rows.map((r) => r.column_name);
      expect(names).toContain("title");
      expect(names).not.toContain("synced_at");
      expect(names).not.toContain("restored_at");
    });
  });
});

describe("applying, re-applying and rolling back", () => {
  let h: Harness;
  const stable = async () =>
    (await h.db.query("SELECT id, title, updated_at, deleted_at, purged_at FROM books ORDER BY id")).rows;
  const triggers = async () =>
    (await h.db.query("SELECT 1 FROM pg_trigger WHERE tgname = 'trg_books_arrival'")).rows.length;

  beforeAll(async () => {
    h = await schemaWithout010();
    await push(h, A, { id: "live" });
    await push(h, B, { id: "other" });
    await push(h, A, { id: "gone" });
    await remove(h, A, "gone");
    await push(h, A, { id: "purged" });
    await remove(h, A, "purged", "2026-01-01T00:00:00Z");
    await h.db.exec("SELECT purge_soft_deleted_books(100)");
  }, 60_000);
  afterAll(() => h.db.close());

  it("changes no existing row, dates them all alike, and can run twice", async () => {
    const before = await stable();
    await h.db.exec(MIGRATION);
    expect(await stable()).toEqual(before);
    const dates = "SELECT count(DISTINCT synced_at)::int AS n, min(synced_at) AS first FROM books";
    const first = (await h.db.query<{ n: number }>(dates)).rows;
    expect(first[0].n).toBe(1);

    await h.db.exec(MIGRATION);
    expect(await stable()).toEqual(before);
    expect((await h.db.query(dates)).rows).toEqual(first);
    expect(await triggers()).toBe(1);

    await push(h, A, { id: "gone", updated_at: FAR_FUTURE });
    expect((await row(h.db, "gone")).deleted_at).not.toBeNull();
  });

  it("level 1 stops the refusals, keeps dating, and 010 turns them back on", async () => {
    await h.db.exec(rollback("010_book_arrival.level1.sql"));
    await remove(h, A, "live");
    const deleted = await row(h.db, "live");
    await tick();
    await push(h, A, { id: "live", updated_at: BEFORE_EDIT });
    const back = await row(h.db, "live");
    expect(back.deleted_at).toBeNull();
    expect(back.synced_at.getTime()).toBeGreaterThan(deleted.synced_at.getTime());

    await h.db.exec(MIGRATION);
    await remove(h, A, "live");
    await push(h, A, { id: "live", updated_at: FAR_FUTURE });
    expect((await row(h.db, "live")).deleted_at).not.toBeNull();
  });

  it("level 2 leaves the 009 schema and every book, runs twice, and 010 applies again", async () => {
    const before = await stable();
    await h.db.exec(rollback("010_book_arrival.level2.sql"));
    await h.db.exec(rollback("010_book_arrival.level2.sql"));
    expect(await stable()).toEqual(before);
    const live = await row(h.db, "live");
    expect(live).not.toHaveProperty("synced_at");
    expect(live).not.toHaveProperty("restored_at");
    expect(await triggers()).toBe(0);
    await push(h, A, { id: "live", updated_at: BEFORE_EDIT });
    expect((await row(h.db, "live")).deleted_at).toBeNull();

    await h.db.exec(MIGRATION);
    expect((await row(h.db, "live")).synced_at).toBeInstanceOf(Date);
    expect(await triggers()).toBe(1);
  });
});
