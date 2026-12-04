-- ============================================================
-- 胖墩儿 · 亲属端 + 个体记忆 分析数据库（PostgreSQL）
-- 与胖墩儿现有 SQLite（backend/database.py）是两套独立的库
-- 本库职责：情绪事件统计、亲属面板、个体记忆点
-- ============================================================

-- ============ 1. 老人 ============
-- 对应胖墩儿 users 表里的老人用户，用 external_user_id 桥接
CREATE TABLE IF NOT EXISTS elders (
  id                BIGSERIAL PRIMARY KEY,
  external_user_id  VARCHAR(64) UNIQUE,        -- 关联胖墩儿 users.id / username
  nickname          VARCHAR(64),
  risk_level        VARCHAR(16) DEFAULT '正常', -- 正常/关注/高风险/紧急
  device_online     BOOLEAN DEFAULT false,
  last_chat_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ DEFAULT now()
);

-- ============ 2. 亲属 ============
CREATE TABLE IF NOT EXISTS relatives (
  id          BIGSERIAL PRIMARY KEY,
  phone       VARCHAR(32) UNIQUE,
  nickname    VARCHAR(64),
  created_at  TIMESTAMPTZ DEFAULT now()
);

-- ============ 3. 老人 ↔ 亲属 绑定（多对多） ============
CREATE TABLE IF NOT EXISTS elder_relatives (
  elder_id     BIGINT REFERENCES elders(id) ON DELETE CASCADE,
  relative_id  BIGINT REFERENCES relatives(id) ON DELETE CASCADE,
  relation     VARCHAR(32),                    -- 儿子/女儿/社区照护
  is_primary   BOOLEAN DEFAULT false,          -- 是否第一联系人
  PRIMARY KEY (elder_id, relative_id)
);

-- ============ 4. 情绪事件（最底层：每条对话一句话一条） ============
CREATE TABLE IF NOT EXISTS emotion_events (
  id               BIGSERIAL PRIMARY KEY,
  elder_id         BIGINT REFERENCES elders(id) ON DELETE CASCADE,
  conversation_id  VARCHAR(64),
  created_at       TIMESTAMPTZ NOT NULL,
  sentiment_pos    FLOAT,                       -- 积极概率
  sentiment_neu    FLOAT,                       -- 中性概率
  sentiment_neg    FLOAT,                       -- 消极概率
  emotions         TEXT[],                      -- 细粒度: {开心,孤独,担忧,悲伤...}
  cause            TEXT,                        -- 情绪原因
  evidence         TEXT,                        -- 证据片段（原文）
  keywords         TEXT[]                       -- 关键词
);
CREATE INDEX IF NOT EXISTS idx_emotion_elder_time ON emotion_events (elder_id, created_at);

-- ============ 5. 每日情绪汇总（凌晨生成，面板直接读） ============
CREATE TABLE IF NOT EXISTS daily_emotion_summary (
  id                        BIGSERIAL PRIMARY KEY,
  elder_id                  BIGINT REFERENCES elders(id) ON DELETE CASCADE,
  day                       DATE NOT NULL,
  score                     INT,                -- 0~100
  positive_ratio            FLOAT,
  negative_ratio            FLOAT,
  consecutive_negative_days INT DEFAULT 0,
  keywords_count            INT DEFAULT 0,
  UNIQUE (elder_id, day)
);

-- ============ 6. 关键词事件 ============
CREATE TABLE IF NOT EXISTS keyword_events (
  id          BIGSERIAL PRIMARY KEY,
  elder_id    BIGINT REFERENCES elders(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ,
  keyword     TEXT,
  category    TEXT,                              -- 家庭陪伴/身体健康/金钱担忧/睡眠...
  sentiment   TEXT                               -- 积极/消极
);
CREATE INDEX IF NOT EXISTS idx_keyword_elder_time ON keyword_events (elder_id, created_at);

-- ============ 7. 警报事件 ============
CREATE TABLE IF NOT EXISTS incidents (
  id               BIGSERIAL PRIMARY KEY,
  elder_id         BIGINT REFERENCES elders(id) ON DELETE CASCADE,
  created_at       TIMESTAMPTZ,
  type             TEXT,                         -- 跌倒/疾病/求救/心理风险
  level            TEXT,                         -- 普通/紧急
  status           TEXT DEFAULT '待处理',        -- 待处理/已确认/误报/已解决
  notified_whom    TEXT,
  acknowledged_by  TEXT,
  resolved_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_incident_elder_time ON incidents (elder_id, created_at);

-- ============ 8. 个体记忆点（服务老人端"记得这个老人"） ============
CREATE TABLE IF NOT EXISTS memory_facts (
  id                      BIGSERIAL PRIMARY KEY,
  elder_id                BIGINT REFERENCES elders(id) ON DELETE CASCADE,
  fact                    TEXT,                  -- 长期事实："老伴已去世三年"
  category                TEXT,                  -- 家庭/健康/兴趣/偏好
  source_conversation_id  VARCHAR(64),           -- 从哪句话抽出（可追溯）
  confidence              FLOAT,                 -- 0~1 抽取置信度
  created_at              TIMESTAMPTZ DEFAULT now(),
  updated_at              TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_memory_elder ON memory_facts (elder_id);

-- ============ 9. AI 周报（由统计生成，可缓存历史） ============
CREATE TABLE IF NOT EXISTS weekly_reports (
  id           BIGSERIAL PRIMARY KEY,
  elder_id     BIGINT REFERENCES elders(id) ON DELETE CASCADE,
  week_start   DATE,
  report_text  TEXT,
  generated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (elder_id, week_start)
);
