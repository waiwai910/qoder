-- 家属对心理风险识别的结构化复核；与工单处理状态分离并保留完整审计记录。
CREATE TABLE IF NOT EXISTS psychological_risk_reviews (
  id           BIGSERIAL PRIMARY KEY,
  incident_id  BIGINT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  reviewer_id  BIGINT NOT NULL REFERENCES relatives(id) ON DELETE RESTRICT,
  label        VARCHAR(24) NOT NULL CHECK (label IN ('准确', '误报', '继续观察')),
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_psych_reviews_incident_time
  ON psychological_risk_reviews(incident_id, created_at DESC);
