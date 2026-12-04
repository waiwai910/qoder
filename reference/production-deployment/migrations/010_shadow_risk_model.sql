ALTER TABLE emotion_events ADD COLUMN IF NOT EXISTS shadow_model VARCHAR(64);
ALTER TABLE emotion_events ADD COLUMN IF NOT EXISTS shadow_predicted_level VARCHAR(16);
ALTER TABLE emotion_events ADD COLUMN IF NOT EXISTS shadow_confidence FLOAT;
ALTER TABLE emotion_events ADD COLUMN IF NOT EXISTS shadow_disagrees BOOLEAN DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_emotion_shadow_disagreement
  ON emotion_events(shadow_disagrees, created_at DESC)
  WHERE shadow_disagrees = true;

ALTER TABLE incidents ADD COLUMN IF NOT EXISTS psychological_rule_version VARCHAR(64);
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS shadow_model VARCHAR(64);
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS shadow_predicted_level VARCHAR(16);
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS shadow_confidence FLOAT;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS shadow_disagrees BOOLEAN DEFAULT false;
