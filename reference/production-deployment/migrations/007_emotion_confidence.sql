-- 情绪趋势必须同时说明样本量与置信度，避免把少量对话包装成精确的健康评分。
ALTER TABLE daily_emotion_summary
  ADD COLUMN IF NOT EXISTS sample_count INT NOT NULL DEFAULT 0;

ALTER TABLE daily_emotion_summary
  ADD COLUMN IF NOT EXISTS confidence VARCHAR(16) NOT NULL DEFAULT 'insufficient';

ALTER TABLE emotion_events
  ADD COLUMN IF NOT EXISTS analysis_method VARCHAR(32) NOT NULL DEFAULT 'legacy';

ALTER TABLE emotion_events
  ADD COLUMN IF NOT EXISTS analysis_confidence FLOAT;
