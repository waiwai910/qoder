-- 亲属处理异常工单：保留最新状态，也保留每次操作的审计流水。
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS resolution_note TEXT;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS incident_action_events (
  id           BIGSERIAL PRIMARY KEY,
  incident_id  BIGINT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  actor_id     BIGINT NOT NULL REFERENCES relatives(id) ON DELETE RESTRICT,
  action       TEXT NOT NULL CHECK (action IN ('已确认', '已解决', '误报')),
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_incident_actions_incident_time
  ON incident_action_events (incident_id, created_at);
