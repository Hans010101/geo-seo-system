-- 专项处置 (server/special-topics.ts): Muse 侧舆情专项台账的只读镜像，经 /api/sync/* 推送写入。
-- Apply: wrangler d1 execute geo-seo-system-db --remote --file scripts/special-topics.sql
CREATE TABLE IF NOT EXISTS specialTopics (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  keywords TEXT,
  establishedAt INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  sheetUrl TEXT,
  driveUrl TEXT,
  screenshotsUrl TEXT,
  complainedTotal INTEGER,
  recomplaintRounds INTEGER,
  recomplaintPending INTEGER,
  eventKeys TEXT,
  hash TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS specialEntries (
  topicSlug TEXT NOT NULL,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  platform TEXT NOT NULL,
  url TEXT,
  publishedAt INTEGER,
  author TEXT,
  readCount INTEGER,
  sentiment INTEGER,
  summary TEXT,
  firstSeenDate TEXT,
  linkStatus TEXT NOT NULL DEFAULT 'valid',
  deadFoundAt TEXT,
  complained INTEGER NOT NULL DEFAULT 0,
  complaintCount INTEGER NOT NULL DEFAULT 0,
  evidenced INTEGER NOT NULL DEFAULT 0,
  screenshotFile TEXT,
  screenshotUrl TEXT,
  note TEXT,
  hash TEXT,
  updatedAt INTEGER NOT NULL,
  PRIMARY KEY (topicSlug, seq)
);
CREATE INDEX IF NOT EXISTS specialEntries_url ON specialEntries(url);
CREATE TABLE IF NOT EXISTS specialReviews (
  topicSlug TEXT NOT NULL,
  reviewedAt INTEGER NOT NULL,
  added INTEGER,
  newlyDead INTEGER,
  total INTEGER,
  note TEXT,
  PRIMARY KEY (topicSlug, reviewedAt)
);
