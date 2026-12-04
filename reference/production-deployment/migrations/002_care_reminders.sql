-- 胖墩儿 · 高可靠家庭照护提醒核心模型
-- 原则：时间由明确规则和用户设置决定；事件流水只追加；客户端事件以 UUID 幂等。

CREATE TABLE IF NOT EXISTS care_tasks (
  id                UUID PRIMARY KEY,
  elder_id          BIGINT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
  title             VARCHAR(120) NOT NULL,
  task_type         VARCHAR(24) NOT NULL DEFAULT 'general'
                    CHECK (task_type IN ('medication', 'measurement', 'appointment', 'general')),
  importance        VARCHAR(16) NOT NULL DEFAULT 'normal'
                    CHECK (importance IN ('normal', 'important')),
  enabled           BOOLEAN NOT NULL DEFAULT true,
  instructions      TEXT NOT NULL DEFAULT '',
  created_by_type   VARCHAR(16) NOT NULL
                    CHECK (created_by_type IN ('elder', 'caregiver')),
  created_by_id     VARCHAR(64) NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_care_tasks_elder_enabled
  ON care_tasks (elder_id, enabled);

CREATE TABLE IF NOT EXISTS reminder_schedules (
  id                UUID PRIMARY KEY,
  task_id           UUID NOT NULL REFERENCES care_tasks(id) ON DELETE CASCADE,
  local_time        TIME NOT NULL,
  timezone          VARCHAR(64) NOT NULL DEFAULT 'Asia/Shanghai',
  days_of_week      SMALLINT[] NOT NULL,
  effective_from    DATE NOT NULL,
  effective_until   DATE,
  timeout_minutes   INTEGER NOT NULL DEFAULT 30
                    CHECK (timeout_minutes BETWEEN 5 AND 240),
  version           INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (cardinality(days_of_week) BETWEEN 1 AND 7),
  CHECK (days_of_week <@ ARRAY[1,2,3,4,5,6,7]::SMALLINT[]),
  CHECK (effective_until IS NULL OR effective_until >= effective_from)
);
CREATE INDEX IF NOT EXISTS idx_reminder_schedules_task
  ON reminder_schedules (task_id);

CREATE TABLE IF NOT EXISTS reminder_occurrences (
  id                UUID PRIMARY KEY,
  task_id           UUID NOT NULL REFERENCES care_tasks(id) ON DELETE CASCADE,
  schedule_id       UUID REFERENCES reminder_schedules(id) ON DELETE SET NULL,
  scheduled_for     TIMESTAMPTZ NOT NULL,
  state             VARCHAR(24) NOT NULL DEFAULT 'scheduled'
                    CHECK (state IN (
                      'scheduled', 'triggered', 'snoozed', 'completed',
                      'help_requested', 'missed', 'cancelled'
                    )),
  triggered_at      TIMESTAMPTZ,
  responded_at      TIMESTAMPTZ,
  snooze_until      TIMESTAMPTZ,
  snooze_count      INTEGER NOT NULL DEFAULT 0 CHECK (snooze_count BETWEEN 0 AND 3),
  state_version     INTEGER NOT NULL DEFAULT 1 CHECK (state_version > 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, scheduled_for)
);
CREATE INDEX IF NOT EXISTS idx_occurrences_elder_time
  ON reminder_occurrences (task_id, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_occurrences_open
  ON reminder_occurrences (state, scheduled_for)
  WHERE state IN ('scheduled', 'triggered', 'snoozed');

-- 只追加的事实流水。event_uuid 由端侧生成，断网重传不会制造重复事件。
CREATE TABLE IF NOT EXISTS reminder_events (
  event_uuid        UUID PRIMARY KEY,
  occurrence_id     UUID NOT NULL REFERENCES reminder_occurrences(id) ON DELETE CASCADE,
  event_type        VARCHAR(32) NOT NULL
                    CHECK (event_type IN (
                      'scheduled', 'triggered', 'completed', 'snoozed',
                      'help_requested', 'timed_out', 'cancelled',
                      'caregiver_acknowledged', 'caregiver_called',
                      'caregiver_voice_sent', 'caregiver_rescheduled',
                      'incident_resolved'
                    )),
  actor_type        VARCHAR(16) NOT NULL
                    CHECK (actor_type IN ('elder', 'caregiver', 'device', 'system')),
  actor_id          VARCHAR(64) NOT NULL,
  device_id         VARCHAR(128),
  occurred_at       TIMESTAMPTZ NOT NULL,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_reminder_events_occurrence_time
  ON reminder_events (occurrence_id, occurred_at);

ALTER TABLE incidents
  ADD COLUMN IF NOT EXISTS source_occurrence_id UUID
  REFERENCES reminder_occurrences(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_incident_source_occurrence
  ON incidents (source_occurrence_id)
  WHERE source_occurrence_id IS NOT NULL;

COMMENT ON TABLE care_tasks IS '照护任务定义；每日总数和重要任务上限由事务规则校验';
COMMENT ON TABLE reminder_occurrences IS '每个到点提醒的独立状态实例';
COMMENT ON TABLE reminder_events IS '端云统一的追加式审计流水，event_uuid 保证幂等';
