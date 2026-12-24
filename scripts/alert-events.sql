-- One alert per event (server/monitor/alert-event.ts): alerts about the same event point to the first one.
-- Additive only. Apply once, before deploying the code that uses it:
--   npx wrangler d1 execute geo-seo-system-db --remote --file scripts/alert-events.sql
ALTER TABLE alerts ADD COLUMN eventId INTEGER;
CREATE INDEX IF NOT EXISTS alerts_eventId_idx ON alerts (eventId);
