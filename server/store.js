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
    bindCodes: [],
    bindings: [],
    weeklyReports: [],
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
    getAnalyticsEvent(id) {
      return db.analyticsEvents.find((event) => event.id === Number(id)) || null;
    },
    updateAnalyticsEvent(id, fields) {
      const event = db.analyticsEvents.find((item) => item.id === Number(id));
      if (!event) return null;
      Object.assign(event, fields);
      mark();
      return event;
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

    // ---- 警报工单（存于 analyticsEvents kind=incident，core 管线写入路径不变） ----
    getIncident(id) {
      return db.analyticsEvents.find((e) => e.kind === 'incident' && e.id === Number(id)) || null;
    },
    listIncidents(userId) {
      return db.analyticsEvents
        .filter((e) => e.kind === 'incident' && e.user_id === Number(userId))
        .sort((a, b) => b.ts - a.ts);
    },
    updateIncident(id, fields) {
      const e = this.getIncident(id);
      if (!e) return null;
      Object.assign(e, fields);
      mark();
      return e;
    },

    // ---- 家人绑定（对齐原 api_service/binding.py：6位码/10分钟/最多3个活码） ----
    issueBindCode(elderId, now = Date.now()) {
      const id = Number(elderId);
      const live = db.bindCodes.filter((c) => c.elder_id === id && !c.used_at && c.expires_at > now);
      while (live.length >= 3) {
        const oldest = live.shift();
        db.bindCodes = db.bindCodes.filter((c) => c !== oldest);
      }
      let code;
      do {
        code = String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
      } while (db.bindCodes.some((c) => c.code === code && !c.used_at && c.expires_at > now));
      const record = { code, elder_id: id, created_at: now, expires_at: now + 10 * 60000, used_at: null, used_by_phone: '' };
      db.bindCodes.push(record);
      mark();
      return { code, expires_at: record.expires_at, ttl_minutes: 10 };
    },
    redeemBindCode(code, phone, nickname, relation, now = Date.now()) {
      const record = db.bindCodes.find((c) => c.code === String(code || ''));
      if (!record) return { error: '绑定码不存在' };
      if (record.used_at) return { error: '绑定码已被使用' };
      if (record.expires_at <= now) return { error: '绑定码已过期，请让老人重新生成' };
      const elder = this.getUserById(record.elder_id);
      if (!elder) return { error: '绑定的老人账号不存在' };
      record.used_at = now;
      record.used_by_phone = phone;
      // 同手机号重绑换发新 token，旧设备失效（原绑定语义）
      db.bindings = db.bindings.filter((b) => !(b.elder_id === record.elder_id && b.phone === phone));
      const token = randomUUID().replace(/-/g, '');
      const binding = {
        token, elder_id: record.elder_id, phone,
        nickname: String(nickname || '').trim(), relation: String(relation || '').trim(),
        created_at: now,
      };
      db.bindings.push(binding);
      mark();
      return { token, elder, relative: { phone, nickname: binding.nickname, relation: binding.relation } };
    },
    validateBinding(token) {
      const b = db.bindings.find((x) => x.token === token);
      if (!b) return null;
      const elder = this.getUserById(b.elder_id);
      return elder ? { binding: b, elder } : null;
    },
    revokeBinding(token) {
      const before = db.bindings.length;
      db.bindings = db.bindings.filter((b) => b.token !== token);
      mark();
      return db.bindings.length < before;
    },
    listBindings(elderId) {
      return db.bindings
        .filter((b) => b.elder_id === Number(elderId))
        .map((b) => ({ phone: b.phone, nickname: b.nickname, relation: b.relation, created_at: b.created_at }));
    },

    // ---- AI 周报缓存（激活原项目的 weekly_reports 死表语义） ----
    getWeeklyReport(elderId, weekStart) {
      return db.weeklyReports.find((w) => w.elder_id === Number(elderId) && w.week_start === weekStart) || null;
    },
    saveWeeklyReport(record) {
      const i = db.weeklyReports.findIndex((w) => w.elder_id === record.elder_id && w.week_start === record.week_start);
      if (i >= 0) db.weeklyReports[i] = record;
      else db.weeklyReports.push(record);
      mark();
      return record;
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
      db.bindCodes = db.bindCodes.filter((c) => c.elder_id !== id);
      db.bindings = db.bindings.filter((b) => b.elder_id !== id);
      db.weeklyReports = db.weeklyReports.filter((w) => w.elder_id !== id);
      mark();
    },
  };
}
