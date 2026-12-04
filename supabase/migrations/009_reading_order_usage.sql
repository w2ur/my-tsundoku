-- 009_reading_order_usage.sql — a daily quota for the reading-order feature that
-- deleting an account cannot reset.
--
-- 1. reading_order_usage: one row per account per UTC day (calls made). It cascades
--    with auth.users, so deleting the account removes the caller's rows.
-- 2. reading_order_daily: one row per UTC day (calls made by everyone). It holds
--    NO user id, so it survives deletion: an account that is deleted and created
--    again the same day gets its own count back but never the day's global one.
-- 3. claim_reading_order_slot(): the only way in. Signed-in users only; it checks
--    the per-account then the global ceiling and increments both only when the
--    call is allowed. The two ceilings are the constants v_user_limit and
--    v_global_limit below, and nowhere else. Returns
--    {"allowed": bool, "reason": "ok"|"user"|"global", "remaining": int}.
-- 4. purge_reading_order_usage(): deletes rows older than 30 days from both
--    tables, scheduled daily with pg_cron, so the retention holds even when nobody
--    calls the feature. The claim function applies the same cut-off.
--
-- delete_own_account() (002) is NOT modified: the ON DELETE CASCADE does the work.
--
-- Accepted: a signed-in user can call the claim function from the browser and use
-- up the day's global ceiling without calling the route. It costs nothing and
-- shuts the feature for the day.
--
-- NOT APPLIED BY ANY TOOL: paste it into the dashboard SQL editor, in order,
-- after 008 (the repo has no migration CLI).
--
-- BEFORE APPLYING — read-only checks, in the SQL editor:
--   -- Migration 008 is in place (expect 1 row: owner_delete_community_book).
--   SELECT proname FROM pg_proc WHERE proname = 'owner_delete_community_book';
--   -- pg_cron is enabled (expect 1 row; this file enables it
--   -- if missing, which needs the Database > Extensions switch on a hosted project).
--   SELECT extname FROM pg_extension WHERE extname = 'pg_cron';

CREATE TABLE IF NOT EXISTS reading_order_usage (
  user_id uuid NOT NULL REFERENCES auth.users ON DELETE CASCADE,
  day date NOT NULL,
  calls int NOT NULL,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS reading_order_daily (
  day date PRIMARY KEY,
  calls int NOT NULL
);

-- No policy on purpose: with RLS on and nothing granted, only the SECURITY
-- DEFINER functions below can touch these tables.
ALTER TABLE reading_order_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE reading_order_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON reading_order_usage FROM PUBLIC, anon, authenticated;
REVOKE ALL ON reading_order_daily FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION claim_reading_order_slot()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_limit constant int := 2;
  v_global_limit constant int := 5;
  v_uid uuid := auth.uid();
  v_day date := (now() AT TIME ZONE 'utc')::date;
  v_user_calls int;
  v_global_calls int;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'reading order: sign-in required';
  END IF;

  -- One claim at a time, so the read-then-increment below cannot interleave.
  PERFORM pg_advisory_xact_lock(900900900900);

  DELETE FROM reading_order_usage WHERE day < v_day - 30;
  DELETE FROM reading_order_daily WHERE day < v_day - 30;

  SELECT coalesce((SELECT calls FROM reading_order_usage WHERE user_id = v_uid AND day = v_day), 0)
    INTO v_user_calls;
  SELECT coalesce((SELECT calls FROM reading_order_daily WHERE day = v_day), 0)
    INTO v_global_calls;

  IF v_user_calls >= v_user_limit THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'user', 'remaining', 0);
  END IF;
  IF v_global_calls >= v_global_limit THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'global', 'remaining', 0);
  END IF;

  INSERT INTO reading_order_usage (user_id, day, calls) VALUES (v_uid, v_day, 1)
    ON CONFLICT (user_id, day) DO UPDATE SET calls = reading_order_usage.calls + 1;
  INSERT INTO reading_order_daily (day, calls) VALUES (v_day, 1)
    ON CONFLICT (day) DO UPDATE SET calls = reading_order_daily.calls + 1;

  RETURN jsonb_build_object(
    'allowed', true,
    'reason', 'ok',
    'remaining', least(v_user_limit - (v_user_calls + 1), v_global_limit - (v_global_calls + 1))
  );
END;
$$;

REVOKE ALL ON FUNCTION claim_reading_order_slot() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION claim_reading_order_slot() TO authenticated;

CREATE OR REPLACE FUNCTION purge_reading_order_usage()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_day date := (now() AT TIME ZONE 'utc')::date;
BEGIN
  DELETE FROM reading_order_usage WHERE day < v_day - 30;
  DELETE FROM reading_order_daily WHERE day < v_day - 30;
END;
$$;

REVOKE ALL ON FUNCTION purge_reading_order_usage() FROM PUBLIC, anon, authenticated;

CREATE EXTENSION IF NOT EXISTS pg_cron;

SELECT cron.schedule(
  'purge-reading-order-usage',
  '40 3 * * *',
  $$SELECT public.purge_reading_order_usage()$$
);

-- Manual verification (dashboard SQL editor):
--   SELECT jobname, schedule, active FROM cron.job WHERE jobname = 'purge-reading-order-usage';
--   SELECT status, return_message, start_time FROM cron.job_run_details ORDER BY start_time DESC LIMIT 5;
--   -- Free probe (spends no quota call): expect false, true.
--   SELECT has_function_privilege('anon','public.claim_reading_order_slot()','EXECUTE'),
--          has_function_privilege('authenticated','public.claim_reading_order_slot()','EXECUTE');
--   SELECT * FROM reading_order_daily ORDER BY day DESC LIMIT 5;

NOTIFY pgrst, 'reload schema';
