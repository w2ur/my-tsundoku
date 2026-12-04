// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createHarness, migration, withoutCron } from "./pglite-harness";

// Runs migrations 001-009 on PGlite behind the shared Supabase stand-ins.
// Each behaviour that exists only because of 009 is first shown absent on the
// pre-009 schema. The race between two concurrent claims cannot run here (PGlite
// has a single connection); it is verified by reading the advisory lock in the
// function body, which a test below pins.

type Harness = Awaited<ReturnType<typeof createHarness>>;
type Claim = { allowed: boolean; reason: "ok" | "user" | "global"; remaining: number };

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const E = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const USERS = [A, B, C, D, E];

const FILES_BEFORE = [
  "001_initial_schema.sql",
  "002_delete_own_account.sql",
  "003_fix_books_rls_insert.sql",
  "004_books_id_text.sql",
  "005_public_shelf.sql",
  "006_lock_share_shelf.sql",
  "007_purge_soft_deleted.sql",
  "008_hardening.sql",
];

let db: PGlite;
let as: Harness["as"];

const claim = async (uid: string | null): Promise<Claim> => {
  const { rows } = await as("authenticated", uid, () =>
    db.query<{ r: Claim }>("SELECT claim_reading_order_slot() AS r"),
  );
  return rows[0].r;
};

const count = async (table: string) =>
  (await db.query<{ n: number }>(`SELECT coalesce(sum(calls), 0)::int AS n FROM ${table}`)).rows[0].n;

describe("before 009 (controls)", () => {
  it("has neither table nor function, so the later assertions are not the harness's doing", async () => {
    const h = await createHarness();
    try {
      await h.db.exec(seedUsers());
      for (const f of FILES_BEFORE) await h.db.exec(withoutCron(migration(f)));
      const { rows } = await h.db.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM pg_proc WHERE proname = 'claim_reading_order_slot')::int
              + (SELECT count(*) FROM pg_class WHERE relname IN ('reading_order_usage', 'reading_order_daily'))::int AS n`,
      );
      expect(rows[0].n).toBe(0);
    } finally {
      await h.db.close();
    }
  }, 60_000);
});

function seedUsers() {
  return USERS.map((u) => `INSERT INTO auth.users (id, email) VALUES ('${u}', '${u.slice(0, 4)}@example.test');`).join("\n");
}

describe("009_reading_order_usage.sql", () => {
  beforeAll(async () => {
    ({ db, as } = await createHarness());
    for (const f of FILES_BEFORE) await db.exec(withoutCron(migration(f)));
    await db.exec(withoutCron(migration("009_reading_order_usage.sql")));
    await db.exec(seedUsers());
  }, 60_000);

  afterAll(() => db.close());

  beforeEach(async () => {
    await db.exec("TRUNCATE reading_order_usage, reading_order_daily");
  });

  it("allows two calls for one user then refuses with reason user", async () => {
    expect(await claim(A)).toEqual({ allowed: true, reason: "ok", remaining: 1 });
    expect(await claim(A)).toEqual({ allowed: true, reason: "ok", remaining: 0 });
    expect(await claim(A)).toEqual({ allowed: false, reason: "user", remaining: 0 });
    // control: another account is not affected by A's ceiling
    expect((await claim(B)).allowed).toBe(true);
  }, 30_000);

  it("refuses everyone with reason global once five calls were made that day", async () => {
    for (const u of [A, A, B, B, C]) expect((await claim(u)).allowed).toBe(true);
    expect(await claim(D)).toEqual({ allowed: false, reason: "global", remaining: 0 });
    expect(await claim(E)).toEqual({ allowed: false, reason: "global", remaining: 0 });
  }, 30_000);

  it("a refused call does not increment either count", async () => {
    await claim(A);
    await claim(A);
    for (let i = 0; i < 3; i++) expect((await claim(A)).reason).toBe("user");
    expect(await count("reading_order_usage")).toBe(2);
    expect(await count("reading_order_daily")).toBe(2);
    for (const u of [B, B, C]) await claim(u);
    for (let i = 0; i < 3; i++) expect((await claim(D)).reason).toBe("global");
    expect(await count("reading_order_usage")).toBe(5);
    expect(await count("reading_order_daily")).toBe(5);
  }, 30_000);

  it("deleting the account does not give the day's global calls back", async () => {
    await claim(A);
    await claim(A);
    await as("authenticated", A, () => db.query("SELECT delete_own_account()"));
    await db.exec(`INSERT INTO auth.users (id, email) VALUES ('${A}', 'a@example.test')`);
    await claim(B);
    await claim(B);
    expect((await claim(C)).allowed).toBe(true);
    expect(await claim(D)).toEqual({ allowed: false, reason: "global", remaining: 0 });
    // control: the re-created account's own count did start again from zero
    const { rows } = await db.query("SELECT 1 FROM reading_order_usage WHERE user_id = $1", [A]);
    expect(rows).toHaveLength(0);
  }, 30_000);

  it("a null uid is refused", async () => {
    await expect(claim(null)).rejects.toThrow(/sign-in required/);
    expect(await count("reading_order_daily")).toBe(0);
    // control: the same call with a uid goes through
    expect((await claim(A)).allowed).toBe(true);
  });

  it("anon cannot execute the function", async () => {
    await expect(
      as("anon", null, () => db.query("SELECT claim_reading_order_slot()")),
    ).rejects.toThrow(/permission denied/);
    // control: authenticated can
    expect((await claim(A)).allowed).toBe(true);
  });

  it("neither role can read or write either table", async () => {
    await claim(A);
    for (const role of ["anon", "authenticated"] as const) {
      for (const table of ["reading_order_usage", "reading_order_daily"]) {
        await expect(as(role, A, () => db.query(`SELECT * FROM ${table}`))).rejects.toThrow(/permission denied/);
        await expect(as(role, A, () => db.query(`DELETE FROM ${table}`))).rejects.toThrow(/permission denied/);
        await expect(as(role, A, () => db.query(`UPDATE ${table} SET calls = 0`))).rejects.toThrow(/permission denied/);
      }
      await expect(
        as(role, A, () => db.query("INSERT INTO reading_order_daily (day, calls) VALUES (current_date, 0)")),
      ).rejects.toThrow(/permission denied/);
    }
    // control: the table is not empty, so a refused read was not an empty one
    expect(await count("reading_order_usage")).toBe(1);
  });

  it("deleting the account removes the caller's usage rows (cascade)", async () => {
    await claim(A);
    await claim(B);
    await as("authenticated", A, () => db.query("SELECT delete_own_account()"));
    const gone = await db.query("SELECT 1 FROM reading_order_usage WHERE user_id = $1", [A]);
    expect(gone.rows).toHaveLength(0);
    const kept = await db.query("SELECT 1 FROM reading_order_usage WHERE user_id = $1", [B]);
    expect(kept.rows).toHaveLength(1);
    await db.exec(`INSERT INTO auth.users (id, email) VALUES ('${A}', 'a@example.test')`);
  }, 30_000);

  it("remaining is 0 when the global ceiling is spent although the user has calls left", async () => {
    for (const u of [B, B, C, C]) await claim(u);
    // A has used nothing: the per-user ceiling alone would leave one call after this claim
    expect(await claim(A)).toEqual({ allowed: true, reason: "ok", remaining: 0 });
  }, 30_000);

  it("the purge removes rows older than 30 days and keeps today's", async () => {
    await db.exec(`
      INSERT INTO reading_order_usage (user_id, day, calls) VALUES
        ('${A}', (now() AT TIME ZONE 'utc')::date - 31, 2),
        ('${A}', (now() AT TIME ZONE 'utc')::date - 30, 1),
        ('${A}', (now() AT TIME ZONE 'utc')::date, 1);
      INSERT INTO reading_order_daily (day, calls) VALUES
        ((now() AT TIME ZONE 'utc')::date - 31, 5),
        ((now() AT TIME ZONE 'utc')::date - 30, 3),
        ((now() AT TIME ZONE 'utc')::date, 1);
    `);
    await db.query("SELECT purge_reading_order_usage()");
    for (const table of ["reading_order_usage", "reading_order_daily"]) {
      const { rows } = await db.query<{ age: number }>(
        `SELECT ((now() AT TIME ZONE 'utc')::date - day) AS age FROM ${table} ORDER BY day`,
      );
      expect(rows.map((r) => r.age), table).toEqual([30, 0]);
    }
  });

  it("the purge is not executable by anon or authenticated", async () => {
    for (const role of ["anon", "authenticated"] as const) {
      await expect(as(role, A, () => db.query("SELECT purge_reading_order_usage()"))).rejects.toThrow(
        /permission denied/,
      );
    }
  });

  it("the installed function body contains pg_advisory_xact_lock", async () => {
    const { rows } = await db.query<{ def: string }>(
      "SELECT pg_get_functiondef('claim_reading_order_slot()'::regprocedure) AS def",
    );
    expect(rows[0].def).toContain("pg_advisory_xact_lock");
  });

  it("every SECURITY DEFINER function in public has search_path pinned", async () => {
    const { rows } = await db.query<{ proname: string; proconfig: string[] | null }>(
      "SELECT proname, proconfig FROM pg_proc WHERE prosecdef AND pronamespace = 'public'::regnamespace",
    );
    expect(rows.map((r) => r.proname).sort()).toEqual([
      "claim_reading_order_slot",
      "contribute_to_catalog",
      "delete_own_account",
      "handle_new_user",
      "owner_delete_community_book",
      "purge_reading_order_usage",
      "purge_soft_deleted_books",
      "record_cover_leftovers",
    ]);
    for (const r of rows) {
      expect(r.proconfig?.some((c) => c.startsWith("search_path=")), r.proname).toBe(true);
    }
  });

  it("ends with the schema reload notice and schedules the purge", () => {
    const sql = migration("009_reading_order_usage.sql");
    expect(sql.trimEnd().endsWith("NOTIFY pgrst, 'reload schema';")).toBe(true);
    expect(sql).toContain("purge-reading-order-usage");
  });
});
