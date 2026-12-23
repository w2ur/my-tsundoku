-- Rollback of 010, level 2 (complete): only after redeploying an app older than
-- 2.11.3 AND reloading it on every device. A 2.11.3 app cannot pull without
-- synced_at, and its backup restores would be refused for good.
BEGIN;
DROP TRIGGER IF EXISTS trg_books_arrival ON public.books;
DROP FUNCTION IF EXISTS public.stamp_book_arrival();
ALTER TABLE public.books DROP COLUMN IF EXISTS synced_at, DROP COLUMN IF EXISTS restored_at;
NOTIFY pgrst, 'reload schema';
COMMIT;
