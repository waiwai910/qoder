/**
 * 本地开发存储（JSON 文件持久化，无第三方依赖）。
 * 实现 core/pipeline.js 所需的 store 适配器接口。
 * 部署到 Qoder Sites 时，由站点数据库实现同一接口（见 sites/BUILD_SPEC.md）。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PROJECT_ROOT } from './env.js';

const DB_PATH = join(PROJECT_ROOT, 'server', 'dev-db.json');

function emptyDb() {
  return {
    nextUserId: 1,
    users: [],
    messages: [],
    emergencyLogs: [],
    emotionLogs: [],
    analyticsEvents: [],
    sessions: [],
    reminders: [],
  };
}

export function createStore() {
  let db = existsSync(DB_PATH) ? JSON.parse(readFileSync(DB_PATH, 'utf-8')) : emptyDb();
  for (const [k, v] of Object.entries(emptyDb())) if (!(k in db)) db[k] = v;

  let dirty = false;
  function persist() {
    if (!dirty) return;
    writeFileSync(DB_PATH, JSON.stringify(db, null, 1), 'utf-8');
    dirty = false;
  }
  function mark() { dirty = true; }
  // 定时落盘 + 进程退出时落盘
  const timer = setInterval(persist, 2000);
  timer.unref?.();
  process.on('exit', persist);

  function publicUser(u) {
    if (!u) return null;
    return { ...u };
  }

  return {
    flush: persist,

    // ---- 用户 ----
    getUserById(id) {
      return publicUser(db.users.find((u) => u.id === Number(id)));
    },
    getUserByUsername(username) {
      return publicUser(db.users.find((u) => u.username === username));
    },
    listUsers() {
      return db.users.map(publicUser);
    },
    createUser(username, nickname) {
      if (db.users.some((u) => u.username === username)) return null;
      const user = {
        id: db.nextUserId++,
        username,
        nickname: nickname || username,
        age_group: '',
        city: '',
        font_size: 24,
        volume: 1.0,
        emergency_contact_name: '',
        emergency_contact_relation: '',
        emergency_contact_phone: '',
        emergency_contact_2_name: '',
        emergency_contact_2_relation: '',
        emergency_contact_2_phone: '',
        created_at: Date.now(),
      };
      db.users.push(user);
      mark();
      return user.id;
    },
    updateUser(id, fields) {
      const u = db.users.find((x) => x.id === Number(id));
      if (!u) return null;
      Object.assign(u, fields);
      mark();
      return publicUser(u);
    },

    // ---- 会话（单设备：新登录踢旧设备） ----
    issueUserSession(userId, deviceId) {
      db.sessions = db.sessions.filter((s) => s.user_id !== Number(userId));
      const token = randomUUID().replace(/-/g, '');
      db.sessions.push({ token, user_id: Number(userId), device_id: deviceId, created_at: Date.now() });
      mark();
      return token;
    },
    validateSession(token) {
      const s = db.sessions.find((x) => x.token === token);
      return s ? this.getUserById(s.user_id) : null;
    },

    // ---- 消息 ----
    saveMessage(userId, role, content, emotionLevel, ts = Date.now()) {
      db.messages.push({
        id: db.messages.length + 1,
        user_id: Number(userId),
        role,
        content,
        emotion_level: emotionLevel || '',
        is_emergency: emotionLevel === 'emergency',
        ts,
      });
      mark();
    },
    getRecentMessages(userId, limit = 20) {
      return db.messages
        .filter((m) => m.user_id === Number(userId))
        .slice(-limit)
        .map((m) => ({ role: m.role, content: m.content }));
    },
    getChatHistory(userId, limit = 20) {
      return db.messages.filter((m) => m.user_id === Number(userId)).slice(-limit);
    },
    getConversationHistory(userId, limit = 50) {
      return db.messages.filter((m) => m.user_id === Number(userId)).slice(-limit);
    },

    // ---- 日志 ----
    saveEmergencyLog(userId, triggerWord, text, contactName, contactPhone, ts = Date.now()) {
      db.emergencyLogs.push({
        id: db.emergencyLogs.length + 1,
        user_id: Number(userId),
        trigger_word: triggerWord,
        user_input: text,
        contact_name: contactName || '',
        contact_phone: contactPhone || '',
        ts,
      });
      mark();
    },
    getEmergencyLogs(userId, limit = 10) {
      return db.emergencyLogs.filter((l) => l.user_id === Number(userId)).slice(-limit).reverse();
    },
    saveEmotionLog(userId, level, keywords, text, ts = Date.now()) {
      db.emotionLogs.push({
        id: db.emotionLogs.length + 1,
        user_id: Number(userId),
        level,
        keywords,
        user_input: text,
        ts,
      });
      mark();
    },
    getEmotionLogs(userId, limit = 30) {
      return db.emotionLogs.filter((l) => l.user_id === Number(userId)).slice(-limit).reverse();
    },

    // ---- 亲属端分析事件（替代原 8765→8888 outbox 推送） ----
    saveAnalyticsEvent(event) {
      db.analyticsEvents.push({ id: db.analyticsEvents.length + 1, ...event });
      if (db.analyticsEvents.length > 5000) db.analyticsEvents.splice(0, db.analyticsEvents.length - 5000);
      mark();
    },
    getAnalyticsEvents({ userId = null, kind = null, since = 0, limit = 1000 } = {}) {
      let events = db.analyticsEvents;
      if (userId != null) events = events.filter((e) => e.user_id === Number(userId));
      if (kind) events = events.filter((e) => e.kind === kind);
      if (since) events = events.filter((e) => e.ts >= since);
      return events.slice(-limit);
    },

    // ---- 照护提醒（演示用云端规则；状态机与原版 docs/reminder-domain.md 一致） ----
    saveReminder(reminder) {
      const existing = db.reminders.findIndex((r) => r.id === reminder.id);
      if (existing >= 0) db.reminders[existing] = reminder;
      else db.reminders.push(reminder);
      mark();
      return reminder;
    },
    listReminders(userId) {
      return db.reminders.filter((r) => r.user_id === Number(userId));
    },
    allReminders() {
      return db.reminders;
    },

    // ---- 演示数据重置（只允许作用于演示账号，见 demo-seed.js） ----
    resetDemoData(userId) {
      const id = Number(userId);
      db.messages = db.messages.filter((m) => m.user_id !== id);
      db.emergencyLogs = db.emergencyLogs.filter((l) => l.user_id !== id);
      db.emotionLogs = db.emotionLogs.filter((l) => l.user_id !== id);
      db.analyticsEvents = db.analyticsEvents.filter((e) => e.user_id !== id);
      db.reminders = db.reminders.filter((r) => r.user_id !== id);
      db.sessions = db.sessions.filter((s) => s.user_id !== id);
      mark();
    },
  };
}