-- 每个老人账号同时只允许一部老人端设备登录。
-- 先把历史脏数据收敛为每个账号最后活跃的一台，再用部分唯一索引兜住并发。
WITH ranked AS (
  SELECT id, row_number() OVER (
    PARTITION BY elder_id ORDER BY last_seen_at DESC NULLS LAST, id DESC
  ) AS position
  FROM devices
  WHERE status = 'active'
)
UPDATE devices
SET status = 'revoked'
WHERE id IN (SELECT id FROM ranked WHERE position > 1);

CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_one_active_per_elder
  ON devices (elder_id) WHERE status = 'active';
