-- 专项处置投诉 (server/special-complaints.ts)。Apply once:
--   wrangler d1 execute geo-seo-system-db --remote --config wrangler.cron.jsonc --file scripts/special-complaints.sql
CREATE TABLE IF NOT EXISTS specialComplaints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  postKey TEXT NOT NULL,          -- one post, whatever link or topic it was filed under
  url TEXT NOT NULL,
  platform TEXT NOT NULL,
  state TEXT NOT NULL,            -- suggested / clear / dismissed / queued / running / done / failed / limited
  round INTEGER NOT NULL DEFAULT 1,
  category TEXT,
  basis TEXT,                     -- the words in the post that break the rule
  statement TEXT,                 -- what is sent to the platform
  receipt TEXT,
  error TEXT,
  confirmedBy TEXT,
  createdAt INTEGER NOT NULL,
  confirmedAt INTEGER,
  claimedAt INTEGER,
  submittedAt INTEGER,
  updatedAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS specialComplaints_post ON specialComplaints(postKey, id);
CREATE INDEX IF NOT EXISTS specialComplaints_state ON specialComplaints(state, platform);
-- At most one unfinished complaint per post, so two clicks can never file it twice.
CREATE UNIQUE INDEX IF NOT EXISTS specialComplaints_open ON specialComplaints(postKey) WHERE state IN ('suggested', 'queued', 'running', 'failed');
