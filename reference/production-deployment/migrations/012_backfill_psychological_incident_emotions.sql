-- 修复双写上线前的数据缺口：心理安全工单已存在，但情绪组成/时段没有对应事件。
-- 不复制或推断老人原文，仅镜像工单的时间和确定性的“悲伤/高危”结构标签。
INSERT INTO emotion_events (
  elder_id, conversation_id, created_at,
  sentiment_pos, sentiment_neu, sentiment_neg,
  emotions, evidence, keywords,
  analysis_method, analysis_confidence,
  psychological_risk_level, psychological_risk_score,
  psychological_risk_categories, psychological_rule_version
)
SELECT
  i.elder_id,
  'incident-mirror:' || i.id,
  i.created_at,
  0.02, 0.08, 0.90,
  ARRAY['悲伤']::TEXT[],
  NULL,
  ARRAY[]::TEXT[],
  'incident_mirror_v1', 1.0,
  'high', 90,
  ARRAY['历史心理安全工单']::TEXT[],
  COALESCE(i.psychological_rule_version, 'legacy-incident')
FROM incidents i
WHERE i.type = '心理安全风险'
  AND NOT EXISTS (
    SELECT 1 FROM emotion_events e
    WHERE e.conversation_id = 'incident-mirror:' || i.id
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_emotion_incident_mirror
  ON emotion_events(conversation_id)
  WHERE conversation_id LIKE 'incident-mirror:%';
