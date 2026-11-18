/**
 * 胖墩儿 AI 智能体 — 本地开发服务器（纯 Node，无第三方依赖）
 * 接口契约与原版 backend/main.py 完全一致，前端 web/ 无需改动即可对接。
 * 启动：node server/index.js   （默认端口 8765，可用 PANGDUNER_PORT 覆盖）
 *
 * 部署到 Qoder Sites 时，这些路由由站点 Server Functions 按同一契约实现，
 * 见 sites/BUILD_SPEC.md。
 */
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { loadEnv, cfg, PROJECT_ROOT } from './env.js';
import { createStore } from './store.js';
import { createLLM } from './llm.js';
import { loadKnowledge, loadPsychEngine, loadShadowModel } from './data.js';
import { createAsr } from './asr.js';
import { createOcr } from './ocr.js';
import { createTaxi } from './taxi.js';
import { parseMultipart } from './multipart.js';
import { createEngine } from '../core/pipeline.js';
import { seedDemoData, DEMO_USERNAME } from './demo-seed.js';
import {
  sweepReminders, normalizeCreate, applyTransition, incidentExistsToday,
  saveReminderIncident, ACTIONABLE_STATES, REPEAT_MODES, dayKey, dayStart, addDays, dueTs,
} from './reminders.js';
import { applyStatus, applyRiskReview } from './incidents.js';
import { generateWeeklyReport } from './weekly.js';

loadEnv();
const config = cfg();
const store = createStore();
const psych = loadPsychEngine();
const shadow = loadShadowModel();
const llm = createLLM(config);
const engine = createEngine({
  store,
  llm,
  kb: loadKnowledge(),
  psych,
  shadow,
  weatherCfg: config.weather,
});
const transcribe = createAsr(config);
const recognize = createOcr(config);
const taxi = createTaxi(config);
seedDemoData(store, { psych, shadow });

// 云端提醒巡检（替代原生 AlarmManager + 超时闹钟）：到点触发/稍后到期/超时判 missed/跨天重置
sweepReminders(store, Date.now());
const sweepTimer = setInterval(() => {
  try { sweepReminders(store, Date.now()); } catch (e) { console.warn('[胖墩儿] 提醒巡检异常:', e.message); }
}, 30000);
sweepTimer.unref?.();

const WEB_DIR = join(PROJECT_ROOT, 'web');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// ==================== 工具函数 ====================

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(body);
}

function readBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 将客户端位置收敛为不可执行的市/区县级上下文（移植自 main._coarse_location_instruction）。 */
function coarseLocationInstruction(location) {
  const clean = String(location || '').replace(/[^\u4e00-\u9fffA-Za-z0-9·\- ]/g, '').trim();
  const parts = clean.match(/[\u4e00-\u9fffA-Za-z0-9·\- ]{1,20}?(?:特别行政区|自治区|自治州|省|市|盟|区|县|旗)/g) || [];
  const coarse = parts.slice(0, 3).map((p) => p.trim()).join('').slice(0, 80);
  if (!coarse) return '';
  return (
    `设备当前显示的粗略位置是“${coarse}”。这可能来自定位或用户手动设置，` +
    '仅在回答当地天气、出行和生活问题时作为参考；不要声称知道具体街道、门牌或实时行踪。'
  );
}

/** 语音登录名字匹配（移植自 user_manager.find_user_by_voice_name）。 */
function findUserByVoiceName(text) {
  const candidates = store.listUsers();
  if (!candidates.length) return null;
  const patterns = [/我是(.+?)(?:登录|$)/, /我叫(.+?)(?:登录|$)/, /(.+?)登录/];
  let extracted = text;
  for (const pat of patterns) {
    const m = pat.exec(text);
    if (m) { extracted = m[1].trim(); break; }
  }
  for (const c of candidates) {
    if (c.username === extracted || c.nickname === extracted) return c;
  }
  for (const c of candidates) {
    if (c.username.includes(extracted) || (c.nickname && c.nickname.includes(extracted))) return c;
  }
  return null;
}

function loginOrRegister(username, nickname = '') {
  let user = store.getUserByUsername(username);
  let isNew = false;
  if (!user) {
    const id = store.createUser(username, nickname || username);
    if (id == null) return { error: '用户名创建失败，请换个名字试试' };
    user = store.getUserById(id);
    isNew = true;
  }
  const needSetup = !user.emergency_contact_name || !user.emergency_contact_phone;
  return { user, is_new: isNew, need_emergency_setup: needSetup };
}

function authUser(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return token ? store.validateSession(token) : null;
}

/** 家属绑定会话（/api/bind/redeem 换发的长期 token）。 */
function authBinding(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return token ? store.validateBinding(token) : null;
}

/**
 * 看板目标老人解析（隐私边界的路由层实现）：
 * 绑定 token → 被绑定的测试账号；老人本人会话显式请求自己 → 自己；
 * 其余一律 → 演示老人。绝不因传入 elder_id 就泄露他人数据。
 */
function resolveTargetElder(url, sessionUser, bindingCtx) {
  if (bindingCtx) return bindingCtx.elder;
  const requested = Number(url.searchParams.get('elder_id') || url.searchParams.get('user_id') || 0);
  if (sessionUser && requested === sessionUser.id) return sessionUser;
  return store.getUserByUsername(DEMO_USERNAME);
}

/** 演示老人是公开演练场（任何登录访客可操作）；真实账号仅限本人或已绑定家属。 */
function canManageElder(elder, sessionUser, bindingCtx) {
  if (!elder) return false;
  if (elder.is_demo) return true;
  if (sessionUser && sessionUser.id === elder.id) return true;
  return Boolean(bindingCtx && bindingCtx.elder.id === elder.id);
}

function actorName(elder, sessionUser, bindingCtx) {
  if (sessionUser && sessionUser.id === elder.id) return '老人本人';
  if (bindingCtx) {
    const r = bindingCtx.binding;
    return r.nickname || r.relation || '家属';
  }
  return '家属';
}

// ==================== 路由 ====================

async function handleApi(req, res, url) {
  const path = url.pathname;
  const method = req.method;

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    return res.end();
  }

  if (path === '/api/health') return sendJson(res, 200, { status: 'ok', agent: '胖墩儿' });

  // ---- 登录（无需会话） ----
  if (path === '/api/login' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const username = String(body.username || '').trim();
    const deviceId = String(body.device_id || '');
    if (!username) return sendJson(res, 400, { detail: '请输入名字' });
    if (deviceId.length < 8 || deviceId.length > 128) return sendJson(res, 400, { detail: '设备标识无效' });
    const result = loginOrRegister(username, String(body.nickname || ''));
    if (result.error) return sendJson(res, 400, { detail: result.error });
    result.session_token = store.issueUserSession(result.user.id, deviceId);
    return sendJson(res, 200, result);
  }

  if (path === '/api/voice-login' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const user = findUserByVoiceName(String(body.text || ''));
    if (user) {
      const result = loginOrRegister(user.username);
      result.session_token = store.issueUserSession(user.id, String(body.device_id || 'voice-device'));
      return sendJson(res, 200, result);
    }
    return sendJson(res, 200, { error: '没找到你的名字，请在输入框里输入名字登录', matched: false });
  }

  // ---- 家属绑定：兑换绑定码（无需会话，码本身即凭据） ----
  if (path === '/api/bind/redeem' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const code = String(body.code || '').trim();
    const phone = String(body.phone || '').trim();
    if (!/^\d{6}$/.test(code)) return sendJson(res, 400, { detail: '绑定码应为 6 位数字' });
    if (!/^1\d{10}$/.test(phone)) return sendJson(res, 400, { detail: '手机号应为 11 位数字（1 开头）' });
    const result = store.redeemBindCode(code, phone, body.nickname, body.relation);
    if (result.error) return sendJson(res, 400, { detail: result.error });
    return sendJson(res, 200, {
      token: result.token,
      elder: { id: result.elder.id, username: result.elder.username, nickname: result.elder.nickname },
      relative: result.relative,
    });
  }

  const sessionUser = authUser(req);
  const bindingCtx = authBinding(req);

  // ---- 家属端路由（绑定 token 或访客会话均可；目标老人按隐私规则解析） ----
  if (path === '/api/bind/me' && method === 'GET') {
    if (!bindingCtx) return sendJson(res, 401, { detail: '绑定已失效，请重新绑定' });
    const { binding, elder } = bindingCtx;
    return sendJson(res, 200, {
      elder: { id: elder.id, username: elder.username, nickname: elder.nickname },
      relative: { phone: binding.phone, nickname: binding.nickname, relation: binding.relation },
    });
  }
  if (path === '/api/bind/revoke' && method === 'POST') {
    if (!bindingCtx) return sendJson(res, 401, { detail: '绑定已失效' });
    store.revokeBinding(bindingCtx.binding.token);
    return sendJson(res, 200, { success: true });
  }

  if (path === '/api/analytics/overview' && method === 'GET') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    const target = resolveTargetElder(url, sessionUser, bindingCtx);
    const { buildOverview } = await import('./analytics.js');
    return sendJson(res, 200, buildOverview(store, target ? target.id : null));
  }

  if (path === '/api/analytics/weekly-report' && method === 'GET') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    const target = resolveTargetElder(url, sessionUser, bindingCtx);
    if (!target) return sendJson(res, 404, { detail: '演示账号不存在' });
    const force = url.searchParams.get('force') === '1';
    const report = await generateWeeklyReport(store, target.id, llm, { force });
    if (report.error) return sendJson(res, 404, { detail: report.error });
    return sendJson(res, 200, report);
  }

  if (path === '/api/incidents' && method === 'GET') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    const target = resolveTargetElder(url, sessionUser, bindingCtx);
    if (!target) return sendJson(res, 404, { detail: '演示账号不存在' });
    const incidents = store.listIncidents(target.id).map((e) => ({
      id: e.id,
      level: e.level || '普通',
      type: e.category || '警报',
      created_at: new Date(e.ts).toISOString(),
      notified_whom: e.notified_whom || e.contact_name || '',
      status: e.status || '待处理',
      resolution_note: e.resolution_note || '',
      acknowledged_by: e.acknowledged_by || '',
      resolved_at: e.resolved_at ? new Date(e.resolved_at).toISOString() : null,
      updated_at: e.updated_at ? new Date(e.updated_at).toISOString() : null,
      risk_review: e.risk_review || null,
      source_reminder_id: e.source_reminder_id || null,
    }));
    return sendJson(res, 200, { incidents });
  }

  if (path === '/api/incidents/status' && method === 'POST') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const incident = store.getIncident(body.id);
    if (!incident) return sendJson(res, 404, { detail: '警报不存在' });
    const owner = store.getUserById(incident.user_id);
    if (!canManageElder(owner, sessionUser, bindingCtx)) return sendJson(res, 403, { detail: '无权处理该账号的警报' });
    const result = applyStatus(incident, { status: body.status, note: body.note, by: actorName(owner, sessionUser, bindingCtx) });
    if (result.error) return sendJson(res, 400, { detail: result.error });
    store.updateIncident(incident.id, result.incident);
    return sendJson(res, 200, { incident: result.incident });
  }

  if (path === '/api/incidents/risk-review' && method === 'POST') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const incident = store.getIncident(body.id);
    if (!incident) return sendJson(res, 404, { detail: '警报不存在' });
    const owner = store.getUserById(incident.user_id);
    if (!canManageElder(owner, sessionUser, bindingCtx)) return sendJson(res, 403, { detail: '无权复核该账号的警报' });
    const result = applyRiskReview(incident, { label: body.label, note: body.note, by: actorName(owner, sessionUser, bindingCtx) });
    if (result.error) return sendJson(res, 400, { detail: result.error });
    store.updateIncident(incident.id, result.incident);
    return sendJson(res, 200, { incident: result.incident });
  }

  if (path === '/api/emotions/review' && method === 'POST') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const event = store.getAnalyticsEvent(body.id);
    if (!event || event.kind !== 'emotion') return sendJson(res, 404, { detail: '情绪信号不存在' });
    const owner = store.getUserById(event.user_id);
    if (!canManageElder(owner, sessionUser, bindingCtx)) return sendJson(res, 403, { detail: '无权复核该账号的情绪信号' });
    const label = String(body.label || '');
    if (!['准确', '误报', '不确定'].includes(label)) return sendJson(res, 400, { detail: '复核结论只能是 准确 / 误报 / 不确定' });
    const note = String(body.note || '');
    if (note.length > 500) return sendJson(res, 400, { detail: '复核备注最多 500 字' });
    const review = { label, note, by: actorName(owner, sessionUser, bindingCtx), at: Date.now() };
    const updated = store.updateAnalyticsEvent(event.id, {
      emotion_v2_review: review,
      emotion_v2_reviews: [...(event.emotion_v2_reviews || []), review],
      updated_at: review.at,
    });
    return sendJson(res, 200, { event: updated, review });
  }

  if (path === '/api/reminders' && method === 'GET') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    sweepReminders(store, Date.now());
    const target = resolveTargetElder(url, sessionUser, bindingCtx);
    if (!target) return sendJson(res, 404, { detail: '演示账号不存在' });
    return sendJson(res, 200, { reminders: store.listReminders(target.id) });
  }

  if (path === '/api/reminders' && method === 'POST') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const targetId = Number(body.user_id || (bindingCtx ? bindingCtx.elder.id : sessionUser.id));
    const owner = store.getUserById(targetId);
    if (!owner) return sendJson(res, 404, { detail: '老人账号不存在' });
    if (!canManageElder(owner, sessionUser, bindingCtx)) return sendJson(res, 403, { detail: '无权为该账号创建提醒' });
    const createdBy = sessionUser && sessionUser.id === owner.id ? 'elder' : 'family';
    const result = normalizeCreate(body, { existing: store.listReminders(owner.id), userId: owner.id, createdBy });
    if (result.error) return sendJson(res, 400, { detail: result.error });
    store.saveReminder(result.reminder);
    return sendJson(res, 200, { reminder: result.reminder });
  }

  if (path === '/api/reminders/state' && method === 'POST') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const reminder = store.allReminders().find((r) => r.id === body.id);
    if (!reminder) return sendJson(res, 404, { detail: '提醒不存在' });
    const owner = store.getUserById(reminder.user_id);
    if (!canManageElder(owner, sessionUser, bindingCtx)) return sendJson(res, 403, { detail: '无权操作该账号的提醒' });
    const result = applyTransition(reminder, body.state, { snoozeMinutes: body.snooze_minutes });
    if (result.error) return sendJson(res, 400, { detail: result.error });
    let incidentCreated = false;
    if (result.incident && !incidentExistsToday(store, reminder.user_id, reminder.id, result.incident.category)) {
      saveReminderIncident(store, reminder, result.incident);
      incidentCreated = true;
    }
    store.saveReminder(result.reminder);
    return sendJson(res, 200, { reminder: result.reminder, incident_created: incidentCreated });
  }

  if (path === '/api/reminders/update' && method === 'POST') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const reminder = store.allReminders().find((r) => r.id === body.id);
    if (!reminder) return sendJson(res, 404, { detail: '提醒不存在' });
    const owner = store.getUserById(reminder.user_id);
    if (!canManageElder(owner, sessionUser, bindingCtx)) return sendJson(res, 403, { detail: '无权修改该账号的提醒' });
    if (!ACTIONABLE_STATES.includes(reminder.state)) return sendJson(res, 400, { detail: '当前状态不可修改' });
    const now = Date.now();
    const todayKey = dayKey(now);
    if (body.time != null) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.time))) return sendJson(res, 400, { detail: '时间格式应为 HH:MM' });
      reminder.time = String(body.time);
    }
    if (body.repeat != null) {
      if (!(body.repeat in REPEAT_MODES)) return sendJson(res, 400, { detail: '重复方式不合法' });
      reminder.repeat = body.repeat;
    }
    let from = String(body.effective_from || reminder.effective_from || todayKey);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || Number.isNaN(dayStart(from))) return sendJson(res, 400, { detail: '开始日期不合法' });
    if (from < todayKey) from = todayKey;
    if (from === todayKey && dueTs(reminder, dayStart(todayKey)) <= now) from = addDays(todayKey, 1);
    reminder.effective_from = from;
    const extra = REPEAT_MODES[reminder.repeat || 'always'];
    reminder.effective_until = extra == null ? null : addDays(from, extra);
    if (reminder.state === 'triggered' || reminder.state === 'snoozed') {
      reminder.state = 'scheduled'; reminder.snooze_until = null;
    }
    reminder.state_ts = now;
    reminder.version = (reminder.version || 1) + 1;
    store.saveReminder(reminder);
    return sendJson(res, 200, { reminder });
  }

  if (path === '/api/reminders/pause' && method === 'POST') {
    if (!sessionUser && !bindingCtx) return sendJson(res, 401, { detail: '请重新登录' });
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const reminder = store.allReminders().find((r) => r.id === body.id);
    if (!reminder) return sendJson(res, 404, { detail: '提醒不存在' });
    const owner = store.getUserById(reminder.user_id);
    if (!canManageElder(owner, sessionUser, bindingCtx)) return sendJson(res, 403, { detail: '无权操作该账号的提醒' });
    reminder.enabled = Boolean(body.enabled);
    if (reminder.enabled && reminder.state === 'cancelled') reminder.state = 'scheduled';
    reminder.version = (reminder.version || 1) + 1;
    store.saveReminder(reminder);
    return sendJson(res, 200, { reminder });
  }

  // ---- 以下需要老人端会话 ----
  if (!sessionUser) return sendJson(res, 401, { detail: '请重新登录' });

  // 邀请家人：生成绑定码（仅老人本人会话）
  if (path === '/api/bind/codes' && method === 'POST') {
    return sendJson(res, 200, store.issueBindCode(sessionUser.id));
  }
  if (path === '/api/bind/list' && method === 'GET') {
    return sendJson(res, 200, { bindings: store.listBindings(sessionUser.id) });
  }

  if (path === '/api/users' && method === 'GET') {
    return sendJson(res, 200, { users: store.listUsers() });
  }

  const userProfileMatch = /^\/api\/user\/([^/]+)$/.exec(path);
  if (userProfileMatch && method === 'GET') {
    const username = decodeURIComponent(userProfileMatch[1]);
    const user = store.getUserByUsername(username);
    if (!user) return sendJson(res, 404, { detail: '用户不存在' });
    return sendJson(res, 200, {
      user,
      recent_history: store.getConversationHistory(user.id, 50),
      recent_emotions: store.getEmotionLogs(user.id, 10),
      recent_emergencies: store.getEmergencyLogs(user.id, 5),
    });
  }

  if (path === '/api/user/emergency-contact' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const user = store.getUserByUsername(String(body.username || ''));
    if (!user) return sendJson(res, 404, { detail: '用户不存在' });
    store.updateUser(user.id, {
      emergency_contact_name: String(body.contact_name || ''),
      emergency_contact_phone: String(body.contact_phone || ''),
    });
    return sendJson(res, 200, { success: true });
  }

  if (path === '/api/user/emergency-contacts' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const user = store.getUserByUsername(String(body.username || ''));
    if (!user) return sendJson(res, 404, { detail: '用户不存在' });
    const c1 = body.contact_1 || {};
    const c2 = body.contact_2 || {};
    if (!String(c1.name || '').trim() || !String(c1.phone || '').trim()) {
      return sendJson(res, 400, { detail: '联系人 1 的姓名和手机号不能为空' });
    }
    const updated = store.updateUser(user.id, {
      emergency_contact_name: String(c1.name || '').trim(),
      emergency_contact_relation: String(c1.relation || '').trim(),
      emergency_contact_phone: String(c1.phone || '').trim(),
      emergency_contact_2_name: String(c2.name || '').trim(),
      emergency_contact_2_relation: String(c2.relation || '').trim(),
      emergency_contact_2_phone: String(c2.phone || '').trim(),
    });
    return sendJson(res, 200, { success: true, user: updated });
  }

  if (path === '/api/user/profile' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const user = store.getUserByUsername(String(body.username || ''));
    if (!user) return sendJson(res, 404, { detail: '用户不存在' });
    const fields = {
      nickname: String(body.nickname || '').trim() || user.nickname,
      age_group: String(body.age_group || '').trim(),
      city: String(body.city || '').trim(),
    };
    if (body.font_size != null) fields.font_size = Math.max(18, Math.min(40, Number(body.font_size)));
    const updated = store.updateUser(user.id, fields);
    return sendJson(res, 200, { success: true, user: updated });
  }

  if (path === '/api/user/settings' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const user = store.getUserByUsername(String(body.username || ''));
    if (!user) return sendJson(res, 404, { detail: '用户不存在' });
    const fields = {};
    if (body.font_size != null) fields.font_size = Math.max(18, Math.min(40, Number(body.font_size)));
    if (body.volume != null) fields.volume = Math.max(0.1, Math.min(1.5, Number(body.volume)));
    store.updateUser(user.id, fields);
    return sendJson(res, 200, { success: true });
  }

  // ---- 对话 ----
  if (path === '/api/chat' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    const message = String(body.message || '').trim();
    if (!message) return sendJson(res, 400, { detail: '消息不能为空' });
    if (message.length > 1000) return sendJson(res, 400, { detail: '消息过长' });
    const result = await engine.chat(
      Number(body.user_id),
      message,
      coarseLocationInstruction(String(body.location || '').slice(0, 80)),
    );
    return sendJson(res, 200, result);
  }

  if (path === '/api/chat/history' && method === 'GET') {
    const userId = Number(url.searchParams.get('user_id'));
    const limit = Number(url.searchParams.get('limit') || 20);
    return sendJson(res, 200, { history: store.getChatHistory(userId, limit) });
  }

  const historyMatch = /^\/api\/history\/(\d+)$/.exec(path);
  if (historyMatch && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 50);
    return sendJson(res, 200, { history: store.getConversationHistory(Number(historyMatch[1]), limit) });
  }

  const emotionLogMatch = /^\/api\/emotion-log\/(\d+)$/.exec(path);
  if (emotionLogMatch && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 30);
    return sendJson(res, 200, { logs: store.getEmotionLogs(Number(emotionLogMatch[1]), limit) });
  }

  const emergencyLogMatch = /^\/api\/emergency-log\/(\d+)$/.exec(path);
  if (emergencyLogMatch && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 10);
    return sendJson(res, 200, { logs: store.getEmergencyLogs(Number(emergencyLogMatch[1]), limit) });
  }

  // ---- 语音识别 / 语音对话 ----
  if (path === '/api/asr' && method === 'POST') {
    const buf = await readBody(req);
    const parts = parseMultipart(buf, req.headers['content-type']);
    const audio = parts.find((p) => p.name === 'audio');
    if (!audio || !audio.filename) return sendJson(res, 400, { detail: '未收到音频文件' });
    if (audio.data.length < 100) return sendJson(res, 400, { detail: '音频数据为空或太短' });
    return sendJson(res, 200, await transcribe(audio.data));
  }

  if (path === '/api/voice-chat' && method === 'POST') {
    const buf = await readBody(req);
    const parts = parseMultipart(buf, req.headers['content-type']);
    const audio = parts.find((p) => p.name === 'audio');
    const userIdPart = parts.find((p) => p.name === 'user_id');
    const locationPart = parts.find((p) => p.name === 'location');
    if (!audio) return sendJson(res, 400, { detail: '未收到音频文件' });
    const asr = await transcribe(audio.data);
    if (!asr.text) {
      return sendJson(res, 200, { reply: asr.error || '胖墩儿没听清楚，你再说一遍好不好？', is_emergency: false, asr_text: '' });
    }
    const result = await engine.chat(
      Number(userIdPart?.data.toString('utf-8') || 0),
      asr.text,
      coarseLocationInstruction(locationPart?.data.toString('utf-8') || ''),
    );
    result.asr_text = asr.text;
    return sendJson(res, 200, result);
  }

  // ---- 拍照识字 ----
  if (path === '/api/ocr' && method === 'POST') {
    const buf = await readBody(req);
    const parts = parseMultipart(buf, req.headers['content-type']);
    const image = parts.find((p) => p.name === 'image');
    if (!image) return sendJson(res, 400, { detail: '未收到图片' });
    const result = await recognize(image.data, image.contentType || 'image/jpeg');
    return sendJson(res, 200, result);
  }

  if (path === '/api/ocr-chat' && method === 'POST') {
    const buf = await readBody(req);
    const parts = parseMultipart(buf, req.headers['content-type']);
    const image = parts.find((p) => p.name === 'image');
    const userIdPart = parts.find((p) => p.name === 'user_id');
    if (!image) return sendJson(res, 400, { detail: '未收到图片' });
    const ocr = await recognize(image.data, image.contentType || 'image/jpeg');
    if (!ocr.text) {
      return sendJson(res, 200, {
        reply: '这张图片里没有认出清楚的文字，要不换个角度再拍一张？',
        ocr_text: '',
        emotion: { level: 'normal', keywords: [], has_emotion: false },
        emergency: null,
        is_emergency: false,
      });
    }
    const result = await engine.explainOcrText(Number(userIdPart?.data.toString('utf-8') || 0), ocr.text);
    result.ocr_text = ocr.text;
    return sendJson(res, 200, result);
  }

  // ---- 位置 / 打车 ----
  if (path === '/api/location/reverse' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    return sendJson(res, 200, await taxi.reverseGeocode(String(body.lng || ''), String(body.lat || '')));
  }

  if (path === '/api/taxi/estimate' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    return sendJson(res, 200, await taxi.estimateRide(body));
  }

  if (path === '/api/taxi/order' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
    return sendJson(res, 200, await taxi.generateRideLink(body));
  }

  // ---- 亲属看板 / 照护提醒 / 警报处理 / 绑定：见上方家属端路由块 ----

  return sendJson(res, 404, { detail: '接口不存在' });
}

// ==================== 静态文件 ====================

function serveStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  const filePath = normalize(join(WEB_DIR, pathname));
  if (!filePath.startsWith(WEB_DIR) || !existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }
  const ext = extname(filePath).toLowerCase();
  const isHtml = ext === '.html';
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=3600',
  });
  res.end(readFileSync(filePath));
}

// ==================== 启动 ====================

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      serveStatic(req, res, url);
    }
  } catch (e) {
    console.error('[胖墩儿] 请求处理异常:', e);
    if (!res.headersSent) sendJson(res, 500, { detail: '服务内部错误' });
    else res.end();
  }
});

server.listen(config.port, () => {
  console.log(`[胖墩儿] 服务已启动: http://localhost:${config.port}`);
  console.log(`[胖墩儿] LLM: ${config.llmApiKey ? config.llmModel : '未配置（将使用兜底回复）'}`);
  console.log(`[胖墩儿] 天气: ${config.weather.apiKey ? '和风天气' : config.weather.amapKey ? '高德天气' : '未配置'}`);
  console.log(`[胖墩儿] ASR/OCR: ${config.dashscopeApiKey ? 'DashScope 云端' : '未配置'}`);
  console.log(`[胖墩儿] 打车: ${config.didiMcpKey ? (config.didiSandbox ? '滴滴沙盒' : '滴滴真实') : '未配置'}`);
});
