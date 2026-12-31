-- 专项处置改由系统自动运行 (server/special-auto.ts)。Apply once:
--   wrangler d1 execute geo-seo-system-db --remote --config wrangler.cron.jsonc --file scripts/special-topics-auto.sql
ALTER TABLE specialTopics ADD COLUMN rule TEXT;
ALTER TABLE specialTopics ADD COLUMN lastArticleId INTEGER;
ALTER TABLE specialEntries ADD COLUMN checkedAt INTEGER;
ALTER TABLE specialEntries ADD COLUMN shotTries INTEGER;
ALTER TABLE specialEntries ADD COLUMN deadHits INTEGER;
ALTER TABLE specialEntries ADD COLUMN deadAt INTEGER;

UPDATE specialTopics SET rule = '{"all":[["wlfi","world liberty","特朗普家族","川普家族","usd1"]]}' WHERE slug = 'wlfi-susong';
UPDATE specialTopics SET rule = '{"all":[["招商银行","招行"],["波场","tron","孙宇晨","孙割","孙哥"]]}' WHERE slug = 'bochang-xinren-zhaohang';
UPDATE specialTopics SET rule = '{"all":[["景甜","彩礼"],["孙宇晨","孫宇晨","孙割","孙哥","justin sun","justinsun","曾颖","曾穎"]]}' WHERE slug = 'jingtian-zengying-jiufen';
UPDATE specialTopics SET rule = '{"all":[["曾颖","曾穎","zengying","zeng ying","颖学","颖姐"]]}' WHERE slug = 'zengying-xiangguan';
UPDATE specialTopics SET rule = '{"all":[["孙宇晨","孫宇晨","孙割","孙哥","孙学","justinsun","sunyuchentron"],["觉醒","女权","大女主","翟欣欣","李新野","男女对立","捞女","拜金","女性"]]}' WHERE slug = 'sun-nvxing-juexing';
UPDATE specialTopics SET rule = '{"all":[["孙宇晨","孫宇晨","孙割","孙哥","曾颖","曾穎"],["吸血","翟欣欣"]]}' WHERE slug = 'xixue-zengying-huidui';
UPDATE specialTopics SET rule = '{"all":[["孙宇晨","孫宇晨","孙割","孙哥","justin sun","justinsun"],["微信","腾讯","skydive"]]}' WHERE slug = 'paohong-weixin-kankong-tengxun';
UPDATE specialTopics SET rule = '{"all":[["孙宇晨","孫宇晨","孙割","孫割","justin sun","justinsun","sunyuchentron"]],"sentimentMax":2,"residual":true}' WHERE slug = 'sun-geren-xingxiang';
-- The daily briefs' events these topics already cover (shown as 已立项).
UPDATE specialTopics SET eventKeys = '["sun-wechat-skydive"]' WHERE slug = 'paohong-weixin-kankong-tengxun';
UPDATE specialTopics SET eventKeys = '["sun-women-awakening-post"]' WHERE slug = 'sun-nvxing-juexing';
UPDATE specialTopics SET eventKeys = '["jingtian-lawsuit"]' WHERE slug = 'jingtian-zengying-jiufen';
UPDATE specialTopics SET eventKeys = '["sun-persona-criticism"]' WHERE slug = 'sun-geren-xingxiang';
-- Continue where Muse stopped: its last round was 2026-12-31 02:00 Beijing time.
UPDATE specialTopics SET lastArticleId = (SELECT MAX(id) FROM monitor_articles WHERE createdAt <= 1798653600);
