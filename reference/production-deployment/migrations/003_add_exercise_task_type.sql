-- 允许老人端创建锻炼提醒。
-- 作为增量迁移保留 002 的历史定义，便于已部署环境安全升级。

ALTER TABLE care_tasks
  DROP CONSTRAINT IF EXISTS care_tasks_task_type_check;

ALTER TABLE care_tasks
  ADD CONSTRAINT care_tasks_task_type_check
  CHECK (task_type IN (
    'medication', 'exercise', 'measurement', 'appointment', 'general'
  ));
