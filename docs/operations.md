# Operations

## Environment variables

Copy `.env.example` to `.env.local` and fill it in.

| Variable | Description |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase publishable (anon) key |
| `CRON_SECRET` | Bearer secret Vercel Cron sends to `/api/keepalive` and `/api/purge-covers`. Without it keepalive still pings (flagged unauthenticated) and purge-covers refuses to run |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only, Vercel Production only: `/api/purge-covers` deletes queued cover files through the Storage API |
| `ANTHROPIC_API_KEY` | Server-only: the reading-order route calls Claude Sonnet 5.5 with it. Create the key inside an Anthropic workspace: an organisation-level key answers 400. Not needed to build |

## Database migrations

Apply `supabase/migrations/*.sql` in numeric order in the Supabase SQL editor, reading each file's BEFORE APPLYING header first (008 and 009 have pre-checks). 010 must be applied before the app that reads `synced_at` (2.11.3) is deployed.

First production call (2026-12-04, Stage 1): 517 books, 12,283 input and 2,373 output tokens, 18.5 s, no fallback, about $0.048 at $2 / $10 per million tokens. Effort, `max_tokens` and the 50 s timeout stay as they are: the call uses well under half the time budget.

Migration `009_reading_order_usage.sql` creates the reading-order daily quota (both ceilings are constants in its `claim_reading_order_slot()`). Apply it before deploying the code that calls the function: until then the route fails closed. Its header holds the pre-check (008 applied, pg_cron available). Probe after applying, without spending a quota call, in the SQL editor: `SELECT has_function_privilege('anon','public.claim_reading_order_slot()','EXECUTE'), has_function_privilege('authenticated','public.claim_reading_order_slot()','EXECUTE');` answers `false, true`, and `SELECT jobname, schedule, active FROM cron.job WHERE jobname = 'purge-reading-order-usage';` returns one active row. These checks cannot show that the API exposes the function: the first signed-in call from the app is the end-to-end probe (a 503 there means the schema cache was not reloaded). Accepted: a claim that commits after the route's 3 s limit on the claim call is spent although the route answers 503; this is rare and costs the user one of the day's calls, never money.

Migration `010_book_arrival.sql` makes the cloud refuse stale copies of a book and date every arrival. Before it: export the library as JSON from **every** device (Settings, Backup), once each shows nothing pending. The migration changes no existing row, but a book edited on one device after its deletion on another is removed by that device's first sync. Then paste the file into the SQL editor and check:

```sql
SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.books'::regclass AND NOT tgisinternal ORDER BY 1;
-- must list trg_books_arrival before trg_keep_purge_state_consistent
SELECT count(*) AS total, count(*) FILTER (WHERE deleted_at IS NOT NULL) AS deleted,
       count(DISTINCT synced_at) AS arrival_dates FROM public.books;
-- arrival_dates = 1 right after the migration (more once a device has synced)
```

Deploy the app afterwards, in the same sitting. In the other order pulls keep working, but a backup restored in between is refused for good. An app not yet reloaded keeps working and can no longer bring a deleted book back; do not restore a backup from it. To undo, prefer `supabase/rollbacks/010_book_arrival.level1.sql` (no more refusals, columns kept, both app versions work); `level2.sql` removes everything and needs the older app redeployed and reloaded on every device first.

## Build and tests

```bash
npm run build      # next build && serwist build
npm test           # single run
npm run test:watch # watch mode
```

## Deployment

Auto-deployed on **Vercel** on push to `main`, at https://www.my-tsundoku.app. `vercel.json` declares the crons that call `/api/keepalive` and `/api/purge-covers`.

## Retention

A book deleted more than 30 days ago is stripped of its content nightly (pg_cron, migration `007_purge_soft_deleted.sql`, which must be applied in the Supabase SQL editor before the code that reads `purged_at` is deployed); its cover files are deleted by the daily `/api/purge-covers` Vercel cron.
