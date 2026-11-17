"""
胖墩儿 AI 智能体 — SQLite 数据库操作
"""
import sqlite3
import os
import hashlib
import json
import secrets
from datetime import datetime
from config import DATABASE_PATH


def get_db_path():
    os.makedirs(os.path.dirname(DATABASE_PATH), exist_ok=True)
    return DATABASE_PATH


def get_conn():
    conn = sqlite3.connect(get_db_path())
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db():
    """初始化数据库表"""
    conn = get_conn()
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS users (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            username    TEXT UNIQUE NOT NULL,
            nickname    TEXT NOT NULL DEFAULT '',
            emergency_contact_name  TEXT NOT NULL DEFAULT '',
            emergency_contact_phone TEXT NOT NULL DEFAULT '',
            font_size   INTEGER NOT NULL DEFAULT 24,
            volume      REAL NOT NULL DEFAULT 1.0,
            created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );

        CREATE TABLE IF NOT EXISTS conversations (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id     INTEGER NOT NULL,
            role        TEXT NOT NULL CHECK(role IN ('user','assistant','system')),
            content     TEXT NOT NULL,
            emotion_level TEXT DEFAULT '',
            created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS emotion_logs (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id     INTEGER NOT NULL,
            emotion_level TEXT NOT NULL,
            keywords    TEXT NOT NULL,
            message     TEXT NOT NULL,
            created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS emergency_logs (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id     INTEGER NOT NULL,
            trigger_word TEXT NOT NULL,
            message     TEXT NOT NULL,
            contact_name TEXT NOT NULL DEFAULT '',
            contact_phone TEXT NOT NULL DEFAULT '',
            created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations(user_id);
        CREATE INDEX IF NOT EXISTS idx_emotion_user ON emotion_logs(user_id);
        CREATE INDEX IF NOT EXISTS idx_emergency_user ON emergency_logs(user_id);

        CREATE TABLE IF NOT EXISTS user_sessions (
            user_id     INTEGER PRIMARY KEY,
            device_id   TEXT NOT NULL,
            token_hash  TEXT UNIQUE NOT NULL,
            created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            last_seen_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS analytics_outbox (
            event_uuid     TEXT PRIMARY KEY,
            event_type     TEXT NOT NULL CHECK(event_type IN ('emotion','incident')),
            path           TEXT NOT NULL,
            payload_json   TEXT NOT NULL,
            status         TEXT NOT NULL DEFAULT 'pending'
                           CHECK(status IN ('pending','sending','sent')),
            attempt_count  INTEGER NOT NULL DEFAULT 0,
            next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
            last_error     TEXT NOT NULL DEFAULT '',
            created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            sent_at        TEXT,
            locked_at      TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_analytics_outbox_due
            ON analytics_outbox(status, next_attempt_at);
    """)
    # 旧数据库原地升级：SQLite 的 CREATE TABLE IF NOT EXISTS 不会补充新字段。
    existing_columns = {
        row[1] for row in conn.execute("PRAGMA table_info(users)").fetchall()
    }
    user_column_migrations = {
        "age_group": "TEXT NOT NULL DEFAULT ''",
        "city": "TEXT NOT NULL DEFAULT ''",
        "emergency_contact_relation": "TEXT NOT NULL DEFAULT ''",
        "emergency_contact_2_name": "TEXT NOT NULL DEFAULT ''",
        "emergency_contact_2_relation": "TEXT NOT NULL DEFAULT ''",
        "emergency_contact_2_phone": "TEXT NOT NULL DEFAULT ''",
    }
    for column, definition in user_column_migrations.items():
        if column not in existing_columns:
            conn.execute(f"ALTER TABLE users ADD COLUMN {column} {definition}")
    conn.commit()
    conn.close()


# ==================== 用户操作 ====================

def create_user(username, nickname="", emergency_name="", emergency_phone=""):
    conn = get_conn()
    try:
        cur = conn.execute(
            "INSERT INTO users (username,nickname,emergency_contact_name,emergency_contact_phone) VALUES (?,?,?,?)",
            (username, nickname, emergency_name, emergency_phone)
        )
        conn.commit()
        return cur.lastrowid
    except sqlite3.IntegrityError:
        return None
    finally:
        conn.close()


def get_user_by_username(username):
    conn = get_conn()
    row = conn.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
    conn.close()
    return dict(row) if row else None


def get_user_by_id(user_id):
    conn = get_conn()
    row = conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
    conn.close()
    return dict(row) if row else None


def list_users():
    conn = get_conn()
    rows = conn.execute("SELECT id,username,nickname,created_at FROM users ORDER BY id").fetchall()
    conn.close()
    return [dict(r) for r in rows]


def update_user(user_id, **kwargs):
    allowed = {
        "nickname", "age_group", "city", "font_size", "volume",
        "emergency_contact_name", "emergency_contact_relation", "emergency_contact_phone",
        "emergency_contact_2_name", "emergency_contact_2_relation", "emergency_contact_2_phone",
    }
    updates = {k: v for k, v in kwargs.items() if k in allowed}
    if not updates:
        return
    conn = get_conn()
    sets = ", ".join(f"{k}=?" for k in updates)
    vals = list(updates.values()) + [user_id]
    conn.execute(f"UPDATE users SET {sets} WHERE id=?", vals)
    conn.commit()
    conn.close()


def issue_user_session(user_id: int, device_id: str) -> str:
    """为账号签发唯一会话；UPSERT 会立即让上一台设备的 token 失效。"""
    token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    conn = get_conn()
    conn.execute(
        "INSERT INTO user_sessions (user_id, device_id, token_hash) VALUES (?, ?, ?) "
        "ON CONFLICT(user_id) DO UPDATE SET device_id=excluded.device_id, "
        "token_hash=excluded.token_hash, created_at=datetime('now','localtime'), "
        "last_seen_at=datetime('now','localtime')",
        (user_id, device_id, token_hash),
    )
    conn.commit()
    conn.close()
    return token


def get_user_by_session(token: str):
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    conn = get_conn()
    row = conn.execute(
        "SELECT u.* FROM user_sessions s JOIN users u ON u.id=s.user_id "
        "WHERE s.token_hash=?",
        (token_hash,),
    ).fetchone()
    if row:
        conn.execute(
            "UPDATE user_sessions SET last_seen_at=datetime('now','localtime') WHERE token_hash=?",
            (token_hash,),
        )
        conn.commit()
    conn.close()
    return dict(row) if row else None


# ==================== 对话操作 ====================

def save_message(user_id, role, content, emotion_level=""):
    conn = get_conn()
    conn.execute(
        "INSERT INTO conversations (user_id,role,content,emotion_level) VALUES (?,?,?,?)",
        (user_id, role, content, emotion_level)
    )
    conn.commit()
    conn.close()


def get_recent_messages(user_id, limit=20):
    conn = get_conn()
    rows = conn.execute(
        "SELECT role,content,emotion_level,created_at FROM conversations WHERE user_id=? ORDER BY id DESC LIMIT ?",
        (user_id, limit)
    ).fetchall()
    conn.close()
    return [dict(r) for r in reversed(rows)]


def get_conversation_history(user_id, limit=50):
    conn = get_conn()
    rows = conn.execute(
        "SELECT role,content,emotion_level,created_at FROM conversations WHERE user_id=? ORDER BY id ASC LIMIT ?",
        (user_id, limit)
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


# ==================== 情绪日志操作 ====================

def save_emotion_log(user_id, emotion_level, keywords, message):
    conn = get_conn()
    conn.execute(
        "INSERT INTO emotion_logs (user_id,emotion_level,keywords,message) VALUES (?,?,?,?)",
        (user_id, emotion_level, ",".join(keywords), message)
    )
    conn.commit()
    conn.close()


def get_emotion_logs(user_id, limit=30):
    conn = get_conn()
    rows = conn.execute(
        "SELECT emotion_level,keywords,message,created_at FROM emotion_logs WHERE user_id=? ORDER BY id DESC LIMIT ?",
        (user_id, limit)
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


# ==================== 应急日志操作 ====================

def save_emergency_log(user_id, trigger_word, message, contact_name="", contact_phone=""):
    conn = get_conn()
    conn.execute(
        "INSERT INTO emergency_logs (user_id,trigger_word,message,contact_name,contact_phone) VALUES (?,?,?,?,?)",
        (user_id, trigger_word, message, contact_name, contact_phone)
    )
    conn.commit()
    conn.close()


def get_emergency_logs(user_id, limit=10):
    conn = get_conn()
    rows = conn.execute(
        "SELECT trigger_word,message,contact_name,contact_phone,created_at FROM emergency_logs WHERE user_id=? ORDER BY id DESC LIMIT ?",
        (user_id, limit)
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


# ==================== 分析事件可靠发件箱 ====================

def enqueue_analytics_event(event_uuid, event_type, path, payload):
    """先持久化再发送；相同 UUID 重复入队不会产生第二条事件。"""
    conn = get_conn()
    conn.execute(
        "INSERT OR IGNORE INTO analytics_outbox "
        "(event_uuid,event_type,path,payload_json) VALUES (?,?,?,?)",
        (event_uuid, event_type, path, json.dumps(payload, ensure_ascii=False)),
    )
    conn.commit()
    conn.close()


def claim_due_analytics_events(limit=20):
    """原子认领到期事件，并回收进程异常退出后卡住的发送任务。"""
    conn = get_conn()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "UPDATE analytics_outbox SET status='pending', locked_at=NULL "
            "WHERE status='sending' AND locked_at < datetime('now','-2 minutes')"
        )
        rows = conn.execute(
            "SELECT event_uuid,event_type,path,payload_json,attempt_count "
            "FROM analytics_outbox WHERE status='pending' "
            "AND next_attempt_at <= datetime('now') ORDER BY created_at LIMIT ?",
            (limit,),
        ).fetchall()
        ids = [row["event_uuid"] for row in rows]
        if ids:
            placeholders = ",".join("?" for _ in ids)
            conn.execute(
                f"UPDATE analytics_outbox SET status='sending', locked_at=datetime('now') "
                f"WHERE event_uuid IN ({placeholders})",
                ids,
            )
        conn.commit()
        return [dict(row) for row in rows]
    finally:
        conn.close()


def mark_analytics_event_sent(event_uuid):
    conn = get_conn()
    conn.execute(
        "UPDATE analytics_outbox SET status='sent', sent_at=datetime('now','localtime'), "
        "locked_at=NULL, last_error='' WHERE event_uuid=?",
        (event_uuid,),
    )
    conn.commit()
    conn.close()


def mark_analytics_event_retry(event_uuid, error, delay_seconds):
    conn = get_conn()
    conn.execute(
        "UPDATE analytics_outbox SET status='pending', attempt_count=attempt_count+1, "
        "next_attempt_at=datetime('now', ?), last_error=?, locked_at=NULL WHERE event_uuid=?",
        (f"+{int(delay_seconds)} seconds", str(error)[:500], event_uuid),
    )
    conn.commit()
    conn.close()


def get_chat_history(user_id, limit=20):
    """返回统一的聊天历史：对话消息 + 紧急求助记录，按时间正序。

    每条记录格式：
    {
        "role": "user"|"assistant"|"emergency",
        "content": "消息文本",
        "emotion_level": "emergency"|"重度"|...|"",
        "is_emergency": true|false,
        "created_at": "2026-05-04 19:23:17",
    }
    """
    conn = get_conn()
    # 按时间倒序取最新 N 条，然后 Python 反转成正序（旧→新）
    rows = conn.execute("""
        SELECT 'user' AS role, content, emotion_level, 0 AS is_emergency,
               created_at, id AS sort_id
        FROM conversations WHERE user_id=? AND role='user' AND trim(content) <> ''
        UNION ALL
        SELECT 'assistant' AS role, content, emotion_level, 0 AS is_emergency,
               created_at, id AS sort_id
        FROM conversations WHERE user_id=? AND role='assistant' AND trim(content) <> ''
        UNION ALL
        SELECT 'emergency' AS role,
               ('紧急求助：' || message) AS content,
               'emergency' AS emotion_level,
               1 AS is_emergency,
               created_at, id AS sort_id
        FROM emergency_logs WHERE user_id=?
        ORDER BY created_at DESC, sort_id DESC
        LIMIT ?
    """, (user_id, user_id, user_id, limit)).fetchall()
    conn.close()
    # 反转：数据库返回的是 新→旧，翻转为 旧→新 显示
    return [dict(r) for r in reversed(rows)]


# 启动时自动初始化
init_db()
