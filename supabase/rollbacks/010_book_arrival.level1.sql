-- Rollback of 010, level 1 (preferred): stops every refusal and keeps the columns,
-- so both versions of the app keep working. The original fault comes back: an old
-- copy can clear a deletion again. Re-running 010 turns the refusals back on.
CREATE OR REPLACE FUNCTION public.stamp_book_arrival()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  NEW.synced_at := now();
  RETURN NEW;
END;
$$;
