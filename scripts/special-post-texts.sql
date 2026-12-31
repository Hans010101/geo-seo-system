-- 投诉核对读全文 (server/special-complaints.ts)。Apply once, before deploying the workers:
--   wrangler d1 execute geo-seo-system-db --remote --config wrangler.cron.jsonc --file scripts/special-post-texts.sql
CREATE TABLE IF NOT EXISTS specialPostTexts (
  postKey TEXT PRIMARY KEY,
  text TEXT NOT NULL,             -- the post as its page shows it; empty when the page would not show it
  tries INTEGER NOT NULL DEFAULT 1,
  readAt INTEGER NOT NULL
);
-- 1: 疑似, wording the reviewer is not certain about. Never filed without an admin.
ALTER TABLE specialComplaints ADD COLUMN doubtful INTEGER NOT NULL DEFAULT 0;
