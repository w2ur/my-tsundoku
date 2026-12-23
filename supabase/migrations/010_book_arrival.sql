-- 010_book_arrival.sql: the server dates every arrival and refuses stale writes.
--
-- The client upserts whole rows, so an old copy used to clear deleted_at: a book
-- deleted on one device came back from another. synced_at is what pulls follow;
-- updated_at stays the date of the edit. restored_at is sent only when a backup is
-- restored, and is the only way a client can undo a deletion.
-- Dates the client gets back stop at the millisecond, as a browser's do: a finer one
-- could never be matched by the copy the device sends next. synced_at keeps all of it.
-- Apply BEFORE deploying the client that reads synced_at. Safe to run twice.
BEGIN;

ALTER TABLE public.books
  ADD COLUMN IF NOT EXISTS synced_at   timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS restored_at timestamptz;

CREATE OR REPLACE FUNCTION public.stamp_book_arrival()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_user IN ('anon', 'authenticated') THEN
    NEW.restored_at := COALESCE(NEW.restored_at, OLD.restored_at);

    IF NEW.deleted_at IS NULL AND NEW.restored_at IS DISTINCT FROM OLD.restored_at THEN
      -- A backup restore, said explicitly: it wins, and is dated after what it replaces.
      NEW.updated_at := date_trunc('milliseconds', GREATEST(
        NEW.updated_at,
        OLD.updated_at + interval '1 millisecond',
        OLD.deleted_at + interval '1 millisecond'
      ));
    ELSIF OLD.deleted_at IS NOT NULL THEN
      -- A deleted book stays deleted, whatever the date of the push.
      NEW := OLD;
    ELSIF NEW.deleted_at IS NOT NULL THEN
      -- A deletion takes the server's date, or a book dated ahead would escape the
      -- 30-day purge. Only the date of the edit stays after the copy it deletes.
      NEW.deleted_at := date_trunc('milliseconds', now());
      NEW.updated_at := GREATEST(NEW.deleted_at, OLD.updated_at);
    ELSIF NEW.updated_at < date_trunc('milliseconds', OLD.updated_at) THEN
      -- An older copy never replaces a newer one. Equal dates pass: a neighbour
      -- renumbered by a move keeps its date.
      NEW := OLD;
    END IF;
  END IF;

  NEW.synced_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_books_arrival ON public.books;
CREATE TRIGGER trg_books_arrival
  BEFORE INSERT OR UPDATE ON public.books
  FOR EACH ROW
  EXECUTE FUNCTION public.stamp_book_arrival();

NOTIFY pgrst, 'reload schema';

COMMIT;
