import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";

// Shared by the migration suites: a real Postgres (PGlite, in-process WASM)
// behind minimal stand-ins for what Supabase provides.

const dir = join(process.cwd(), "supabase/migrations");
export const migration = (file: string) => readFileSync(join(dir, file), "utf8");
export const rollback = (file: string) => readFileSync(join(dir, "../rollbacks", file), "utf8");
/** Every migration file numbered `last` ("009") or lower, in the order they are applied. */
export const migrationsUpTo = (last: string) =>
  readdirSync(dir)
    .filter((file) => file.endsWith(".sql") && file.slice(0, 3) <= last)
    .sort();

// pg_cron is a Supabase extension PGlite does not ship; the schedules are the only
// thing in 007 and 009 that need it, and the purges themselves are tested directly.
export const withoutCron = (sql: string) =>
  sql.replace(/CREATE EXTENSION IF NOT EXISTS pg_cron;/g, "").replace(/SELECT cron\.schedule\([\s\S]*?\);\n/g, "");

/** The clock of PGlite stops at the millisecond, a real server's at the microsecond. */
export const withMicroseconds = (sql: string) =>
  sql.replaceAll("now()", "(now() + interval '456 microseconds')");

export const SUPABASE_STANDINS = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  CREATE SCHEMA storage;
  CREATE TABLE storage.objects (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bucket_id text NOT NULL,
    name text NOT NULL,
    body text NOT NULL DEFAULT '',
    UNIQUE (bucket_id, name)
  );
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS
    $$ SELECT (string_to_array(name, '/'))[1:cardinality(string_to_array(name, '/')) - 1] $$;
  GRANT USAGE ON SCHEMA public, auth, storage TO anon, authenticated;
  GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated;
  GRANT EXECUTE ON FUNCTION storage.foldername(text) TO anon, authenticated;
  GRANT ALL ON storage.objects TO anon, authenticated;
  -- Supabase grants every new public table to both roles; the migrations then revoke.
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
  -- ...and every new public function too, so a REVOKE from PUBLIC alone leaves anon able to execute.
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
`;

export type Role = "anon" | "authenticated";

export async function createHarness(): Promise<{
  db: PGlite;
  as: <T>(role: Role, uid: string | null, run: () => Promise<T>) => Promise<T>;
}> {
  const db = new PGlite();
  await db.exec(SUPABASE_STANDINS);
  async function as<T>(role: Role, uid: string | null, run: () => Promise<T>): Promise<T> {
    await db.exec(`SELECT set_config('request.jwt.claim.sub', '${uid ?? ""}', false); SET ROLE ${role};`);
    try {
      return await run();
    } finally {
      await db.exec("RESET ROLE");
    }
  }
  return { db, as };
}
