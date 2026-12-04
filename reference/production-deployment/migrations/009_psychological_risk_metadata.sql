ALTER TABLE emotion_events ADD COLUMN IF NOT EXISTS psychological_risk_level VARCHAR(16) DEFAULT 'normal';
ALTER TABLE emotion_events ADD COLUMN IF NOT EXISTS psychological_risk_score INT DEFAULT 0;
ALTER TABLE emotion_events ADD COLUMN IF NOT EXISTS psychological_risk_categories TEXT[] DEFAULT '{}';
ALTER TABLE emotion_events ADD COLUMN IF NOT EXISTS psychological_rule_version VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_emotion_psych_risk
  ON emotion_events(elder_id, psychological_risk_level, created_at DESC);
