# Story Archive

Facebook story archiver. Register, add a folder per person with a story link, and new stories are archived automatically every 8 hours. Images are compressed to ≤40 KB (WebP); videos are stored as the original file with a poster image. Files live in a private Supabase Storage bucket; the database holds only folder/story metadata.

Extraction uses a dedicated Facebook account's session (server-only), fetched query-only so it never registers a "seen".

## Stack

Next.js + Supabase (Auth, Postgres, Storage, pg_cron)

## Setup

```bash
npm install
cp .env.example .env.local
npm run dev
```

Fill `.env.local` from your Supabase project — see `.env.example` for the full list (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`, the dedicated account's `FB_SESSION_COOKIE`, and the egress/encryption vars). Run the migrations in `supabase/migrations/` in order in the SQL Editor.

Set `MOCK_EXTRACTION=true` to develop without Facebook.

## Deploy

Deploy to Vercel with the same env vars. Supabase pg_cron calls `POST /api/cron/check-all-links` every 8 hours; the dashboard's "Recheck now" runs the same path for one folder.
