-- 老人端分析事件可能因断网重试；event_uuid 保证至少一次投递不会重复入库。
ALTER TABLE emotion_events ADD COLUMN IF NOT EXISTS event_uuid UUID;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS event_uuid UUID;

CREATE UNIQUE INDEX IF NOT EXISTS uq_emotion_events_event_uuid
  ON emotion_events(event_uuid);
CREATE UNIQUE INDEX IF NOT EXISTS uq_incidents_event_uuid
  ON incidents(event_uuid);
