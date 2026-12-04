-- ============================================================
-- 004 · 设备注册 + 家庭绑定 + 设备健康
--
-- 本迁移只加表、不改已有表的结构（除了给 relatives 补两列），可重复执行。
-- 注意：docker-compose 把这个目录挂到 /docker-entrypoint-initdb.d，
-- 那个目录**只在空数据目录首次初始化时执行**。对已有库必须手工跑本文件。
-- ============================================================

-- ============ 1. 老人端设备 ============
-- 一个老人保留设备历史，但同时只允许最后登录的一台设备为 active。
CREATE TABLE IF NOT EXISTS devices (
  id            BIGSERIAL PRIMARY KEY,
  elder_id      BIGINT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
  -- device_uid 随 Auto Backup 恢复，重装不变；install_id 每次安装都变。
  -- 两者一起唯一：同一台手机重装后会留下一条新记录，旧记录靠 install_id 区分，
  -- 这样既能让重装后认得出"还是这台机器"，又不会把旧 token 复活。
  device_uid    VARCHAR(64) NOT NULL,
  install_id    VARCHAR(64) NOT NULL,
  model         VARCHAR(128),
  app_version   VARCHAR(32),
  token_hash    CHAR(64) NOT NULL,          -- sha256(api_token)，明文只在签发那一刻返回一次
  status        VARCHAR(16) NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'revoked')),
  last_seen_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (device_uid, install_id)
);
CREATE INDEX IF NOT EXISTS idx_devices_elder ON devices (elder_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_token_hash ON devices (token_hash);

-- ============ 2. 家庭绑定码 ============
-- 老人端在"我的 → 邀请家人"里生成，家属在亲属端输码完成绑定。
--
-- 这是**来源凭证，不是安全凭证**：生成这一步不能要求认证（老人端此刻还没有任何凭据），
-- 所以任何能访问 API 的人都能为一个尚未被占用的 elder_id 生成绑定码。这和现状同级
-- ——现状是 elder_id 硬编码 1、全部接口无认证。绑定码的价值在于把"谁在什么时候绑定了
-- 谁"变成一条可审计的记录，以及把一次性、短时效、需亲眼看到屏幕这三件事做实。
-- 真正的安全要等老人端身份锚定到胖墩儿账号（external_user_id），那是后续工作。
CREATE TABLE IF NOT EXISTS bind_codes (
  code                 CHAR(6) PRIMARY KEY,          -- 6 位数字，便于老人口头念给家属
  elder_id             BIGINT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
  device_id            BIGINT REFERENCES devices(id) ON DELETE SET NULL,  -- 哪个设备生成的
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at           TIMESTAMPTZ NOT NULL,
  used_at              TIMESTAMPTZ,
  used_by_relative_id  BIGINT REFERENCES relatives(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_bind_codes_elder ON bind_codes (elder_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bind_codes_live ON bind_codes (expires_at)
  WHERE used_at IS NULL;

-- ============ 3. 设备健康快照 ============
-- 每台设备一行，每次上报覆盖。亲属端要看到的核心信息：
-- "妈妈这台手机现在是不是处于提醒不会响的状态"。
--
-- safeguards 用 JSONB 而不是四个布尔列：厂商差异很大（小米有自启动开关，
-- 华为/OPPO 是另外的权限，各家名字都不一样），四个固定列会在适配第二家厂商时
-- 就要改表。JSONB 让端侧上报的键集合可以演进，云端不需要跟着迁移。
-- 每个值取 "on" / "off" / "unknown" 三态——取不到和关着是两回事，
-- 混成一个布尔会让亲属端把"查不到"显示成"没问题"。
CREATE TABLE IF NOT EXISTS device_health (
  device_id        BIGINT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  reported_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  safeguards       JSONB NOT NULL DEFAULT '{}'::jsonb,
  today_total      INTEGER NOT NULL DEFAULT 0,
  today_completed  INTEGER NOT NULL DEFAULT 0,
  today_missed     INTEGER NOT NULL DEFAULT 0,
  app_version      VARCHAR(32),
  model            VARCHAR(128)
);

-- ============ 4. 亲属身份 ============
-- 一个亲属一条长期 token。重新绑定会换发新 token，旧设备随之失效——
-- 原型阶段不做多设备会话，这条限制写在接口文档里。
ALTER TABLE relatives ADD COLUMN IF NOT EXISTS token_hash CHAR(64);
ALTER TABLE relatives ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS idx_relatives_token_hash
  ON relatives (token_hash) WHERE token_hash IS NOT NULL;

COMMENT ON TABLE devices IS '老人端设备；token_hash 是长期凭据，明文只在签发时返回一次';
COMMENT ON TABLE bind_codes IS '一次性家庭绑定码；来源凭证而非安全凭证，见建表注释';
COMMENT ON TABLE device_health IS '设备健康快照，safeguards 为三态 JSONB，供亲属端显示"提醒会不会响"';
