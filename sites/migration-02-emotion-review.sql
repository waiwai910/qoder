-- 迁移 02：情绪信号家属复核落库列（/api/emotions/review）
-- emotion_v2_review = 最新一次结论 {label,note,by,at}，emotion_v2_reviews = 历史数组。
-- 只加空列，不改写 analytics_events 既有行；列名与 sites/src/columns.js 白名单成对。
-- 基线建表见 sites/migration.sql（11 张表），本文件是它的增量，不替换它。

ALTER TABLE app.analytics_events ADD COLUMN emotion_v2_review jsonb;
ALTER TABLE app.analytics_events ADD COLUMN emotion_v2_reviews jsonb;
