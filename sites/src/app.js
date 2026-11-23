/**
 * 胖墩儿 · Qoder Sites HTTP 入口适配器（替代 server/index.js 的 node:http 服务）
 *
 * 路由表、状态码与响应包形状与 server/index.js 一致（sites/BUILD_SPEC.md §6），
 * 隐私解析 resolveTargetElder / canManageElder 原样复刻。差异只有三处：
 *   1) 请求/响应用 Web 标准（Request/Response），业务路径从 Functions 前缀后面截取；
 *   2) 存储换成站点数据库适配器，每个请求一套 store + 收尾 flush()；
 *   3) 无守护进程，提醒巡检在 GET /api/reminders 时执行，演示数据在请求里幂等自检。
 */
import { createStore } from './store.js';
import { describeError } from './logsafe.js';
import { cfg } from './env.js';
import { readParts, partText, partBytes } from './form.js';
import { createLLM } from './server/llm.js';
import { createAsr } from './server/asr.js';
import { createOcr } from './server/ocr.js';
import { createTaxi } from './server/taxi.js';
import { loadKnowledge, loadPsychEngine, loadShadowModel } from './server/data.js';
import { createEngine } from './core/pipeline.js';
import { seedDemoData, DEMO_USERNAME } from './server/demo-seed.js';
import {
  sweepReminders, normalizeCreate, applyTransition, incidentExistsToday,
  saveReminderIncident, ACTIONABLE_STATES, REPEAT_MODES, dayKey, dayStart, addDays, dueTs,
} from './server/reminders.js';
import { applyStatus, applyRiskReview } from './server/incidents.js';
import { generateWeeklyReport } from './server/weekly.js';
import { buildOverview } from './server/analytics.js';

/** 与 server/demo-seed.js 的 SEED_TTL_MS 对齐（该常量未导出，这里镜像其值）。 */
const SEED_TTL_MS = 20 * 3600 * 1000;
const LOCK_TTL_MS = 2 * 86400000;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_FORM_BYTES = 25 * 1024 * 1024;

/** Gateway 保留后缀但把逻辑名 app 换成物理名；Provider 也可能已经剥掉 /functions/v1。 */
const FUNCTION_PREFIX = /^\/(?:functions\/v1\/)?(?:app|app-d[0-9a-f]{32})(\/.*)?$/;

const HEADERS = {
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

class HttpError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

function businessPath(pathname) {
  const matched = FUNCTION_PREFIX.exec(pathname);
  if (matched) return matched[1] || '/';
  // 本地预览与同源直挂时路径就是业务路径。
  return pathname.startsWith('/api/') ? pathname : null;
}

function bearerToken(request) {
  const header = request.headers.get('authorization') || '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

async function readJsonBody(request) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_JSON_BYTES) throw new HttpError(413, '请求体过大');
  const text = await request.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
}

/** 将客户端位置收敛为不可执行的市/区县级上下文（移植自 index.js coarseLocationInstruction）。 */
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

/** 语音登录名字匹配（移植自 index.js findUserByVoiceName）。 */
function findUserByVoiceName(store, text) {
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

/**
 * 看板目标老人解析（隐私边界的路由层实现，见 BUILD_SPEC §6）：
 * 绑定 token → 被绑定的测试账号；老人本人会话显式请求自己 → 自己；
 * 其余一律 → 演示老人。绝不因传入 elder_id 就泄露他人数据。
 */
function resolveTargetElder(url, sessionUser, bindingCtx, store) {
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

export function application({ db }) {
  const config = cfg();
  const llm = createLLM(config);
  const transcribe = createAsr(config);
  const recognize = createOcr(config);
  const taxi = createTaxi(config);
  const psych = loadPsychEngine();
  const shadow = loadShadowModel();
  let kb = null;
  const knowledge = () => (kb || (kb = loadKnowledge()));

  return async function handle(ctx) {
    const request = ctx.request;
    const url = new URL(request.url);
    const path = businessPath(url.pathname);
    if (!path) return json(404, { detail: '接口不存在' });

    const store = createStore(db);
    const engine = createEngine({
      store, llm, kb: knowledge(), psych, shadow, weatherCfg: config.weather,
    });

    const send = async () => {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: HEADERS });
      if (path === '/api/health') {
        return json(200, { status: 'ok', agent: '胖墩儿' });
      }

      const token = bearerToken(request);
      const isRedeem = path === '/api/bind/redeem';
      // 登录体的体在这里读一次：请求体只能消费一次，下面分支直接复用。
      const loginBody = path === '/api/login' && request.method === 'POST' ? await readJsonBody(request) : null;
      const loginName = loginBody ? String(loginBody.username || '').trim() : '';
      // 演示老人是公开演练场，任何路由都可能引用它；真实账号列表只有语音登录需要。
      const preload = { session: token, usernames: [DEMO_USERNAME] };
      // 老账号登录必须先按名字把库里的行读进来，否则会被当成新用户重复插入。
      if (loginName && loginName !== DEMO_USERNAME) preload.usernames.push(loginName);
      if (path === '/api/voice-login') preload.allUsers = true;
      let sessionUser = null;
      let bindingCtx = null;
      try {
        await store.load(preload);
        sessionUser = store.validateSession(token);
        bindingCtx = token && !sessionUser ? await store.validateBinding(token) : null;
        // 绑定码本身即能力凭证，兑换前无需种子；其余请求先做演示数据自检。
        if (!isRedeem && !(await store.hasFreshDemoSeed())) {
          await ensureDemoSeed(store, { psych, shadow }, sessionUser);
        }
      } catch (error) {
        if (error && typeof error === 'object') error.phaseLabel = 'warm';
        throw error;
      }

      // ---- 无需令牌 ----
      if (path === '/api/login' && request.method === 'POST') {
        const body = loginBody;
        const username = loginName;
        const deviceId = String(body.device_id || '');
        if (!username) throw new HttpError(400, '请输入名字');
        if (deviceId.length < 8 || deviceId.length > 128) throw new HttpError(400, '设备标识无效');
        let user = store.getUserByUsername(username);
        let isNew = false;
        if (!user) {
          await store.reserveNextUserId();
          const id = store.createUser(username, String(body.nickname || '') || username);
          if (id == null) throw new HttpError(400, '用户名创建失败，请换个名字试试');
          user = store.getUserById(id);
          isNew = true;
        }
        const session_token = await store.issueUserSession(user.id, deviceId);
        return json(200, {
          user,
          is_new: isNew,
          need_emergency_setup: !user.emergency_contact_name || !user.emergency_contact_phone,
          session_token,
        });
      }

      if (path === '/api/voice-login' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const matched = findUserByVoiceName(store, String(body.text || ''));
        if (!matched) {
          return json(200, { error: '没找到你的名字，请在输入框里输入名字登录', matched: false });
        }
        let user = store.getUserByUsername(matched.username);
        let isNew = false;
        if (!user) {
          await store.reserveNextUserId();
          user = store.getUserById(store.createUser(matched.username, matched.nickname));
          isNew = true;
        }
        const session_token = await store.issueUserSession(user.id, String(body.device_id || 'voice-device'));
        return json(200, {
          user,
          is_new: isNew,
          need_emergency_setup: !user.emergency_contact_name || !user.emergency_contact_phone,
          session_token,
        });
      }

      if (path === '/api/bind/redeem' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const code = String(body.code || '').trim();
        const phone = String(body.phone || '').trim();
        if (!/^\d{6}$/.test(code)) throw new HttpError(400, '绑定码应为 6 位数字');
        if (!/^1\d{10}$/.test(phone)) throw new HttpError(400, '手机号应为 11 位数字（1 开头）');
        const result = await store.redeemBindCode(code, phone, body.nickname, body.relation);
        if (result.error) throw new HttpError(400, result.error);
        return json(200, {
          token: result.token,
          elder: { id: result.elder.id, username: result.elder.username, nickname: result.elder.nickname },
          relative: result.relative,
        });
      }

      // ---- 家属端（绑定令牌或会话均可，目标老人按隐私规则解析） ----
      const isFamilyRoute = path.startsWith('/api/bind/me')
        || path.startsWith('/api/bind/revoke')
        || path.startsWith('/api/analytics/')
        || path.startsWith('/api/emotions/')
        || path.startsWith('/api/incidents')
        || path.startsWith('/api/reminders');
      if (isFamilyRoute && !sessionUser && !bindingCtx) {
        if (path === '/api/bind/me') throw new HttpError(401, '绑定已失效，请重新绑定');
        if (path === '/api/bind/revoke') throw new HttpError(401, '绑定已失效');
        throw new HttpError(401, '请重新登录');
      }

      /** 按隐私规则解析目标老人并预加载其数据窗口。 */
      const target = async ({ events = false, messages = false, weekly = false } = {}) => {
        const elder = resolveTargetElder(url, sessionUser, bindingCtx, store);
        if (!elder) return null;
        const spec = { users: [elder.id] };
        if (events) spec.events = [elder.id];
        if (messages) spec.messages = [elder.id];
        if (weekly) spec.weekly = true;
        await store.load(spec);
        return elder;
      };

      if (path === '/api/bind/me' && request.method === 'GET') {
        if (!bindingCtx) throw new HttpError(401, '绑定已失效，请重新绑定');
        const { binding, elder } = bindingCtx;
        return json(200, {
          elder: { id: elder.id, username: elder.username, nickname: elder.nickname },
          relative: { phone: binding.phone, nickname: binding.nickname, relation: binding.relation },
        });
      }
      if (path === '/api/bind/revoke' && request.method === 'POST') {
        if (!bindingCtx) throw new HttpError(401, '绑定已失效');
        await store.revokeBinding(bindingCtx.binding.token);
        return json(200, { success: true });
      }

      if (path === '/api/analytics/overview' && request.method === 'GET') {
        const elder = await target({ events: true, messages: true });
        await store.load({ reminders: true });
        return json(200, buildOverview(store, elder ? elder.id : null));
      }

      if (path === '/api/analytics/weekly-report' && request.method === 'GET') {
        const elder = await target({ events: true, messages: true, weekly: true });
        if (!elder) throw new HttpError(404, '演示账号不存在');
        await store.load({ reminders: true });
        const force = url.searchParams.get('force') === '1';
        const report = await generateWeeklyReport(store, elder.id, llm, { force });
        if (report.error) throw new HttpError(404, report.error);
        return json(200, report);
      }

      if (path === '/api/incidents' && request.method === 'GET') {
        const elder = await target({ events: true });
        if (!elder) throw new HttpError(404, '演示账号不存在');
        const incidents = store.listIncidents(elder.id).map((e) => ({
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
        return json(200, { incidents });
      }

      if (path === '/api/incidents/status' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const incident = await store.fetchIncident(body.id);
        if (!incident) throw new HttpError(404, '警报不存在');
        await store.load({ users: [incident.user_id] });
        const owner = store.getUserById(incident.user_id);
        if (!canManageElder(owner, sessionUser, bindingCtx)) throw new HttpError(403, '无权处理该账号的警报');
        const result = applyStatus(incident, {
          status: body.status, note: body.note, by: actorName(owner, sessionUser, bindingCtx),
        });
        if (result.error) throw new HttpError(400, result.error);
        store.updateIncident(incident.id, result.incident);
        return json(200, { incident: result.incident });
      }

      if (path === '/api/incidents/risk-review' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const incident = await store.fetchIncident(body.id);
        if (!incident) throw new HttpError(404, '警报不存在');
        await store.load({ users: [incident.user_id] });
        const owner = store.getUserById(incident.user_id);
        if (!canManageElder(owner, sessionUser, bindingCtx)) throw new HttpError(403, '无权复核该账号的警报');
        const result = applyRiskReview(incident, {
          label: body.label, note: body.note, by: actorName(owner, sessionUser, bindingCtx),
        });
        if (result.error) throw new HttpError(400, result.error);
        store.updateIncident(incident.id, result.incident);
        return json(200, { incident: result.incident });
      }

      // 情绪信号家属复核：语义与 server/index.js 的同名路由逐条对齐（401→404→403→400→400）。
      if (path === '/api/emotions/review' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const event = await store.getAnalyticsEvent(body.id);
        if (!event || event.kind !== 'emotion') throw new HttpError(404, '情绪信号不存在');
        await store.load({ users: [event.user_id] });
        const owner = store.getUserById(event.user_id);
        if (!canManageElder(owner, sessionUser, bindingCtx)) throw new HttpError(403, '无权复核该账号的情绪信号');
        const label = String(body.label || '');
        if (!['准确', '误报', '不确定'].includes(label)) throw new HttpError(400, '复核结论只能是 准确 / 误报 / 不确定');
        const note = String(body.note || '');
        if (note.length > 500) throw new HttpError(400, '复核备注最多 500 字');
        const review = { label, note, by: actorName(owner, sessionUser, bindingCtx), at: Date.now() };
        const emotion_v2_reviews = [...(event.emotion_v2_reviews || []), review];
        store.updateAnalyticsEvent(event.id, {
          emotion_v2_review: review,
          emotion_v2_reviews,
          updated_at: review.at,
        });
        return json(200, {
          event: { ...event, emotion_v2_review: review, emotion_v2_reviews, updated_at: review.at },
          review,
        });
      }

      if (path === '/api/reminders' && request.method === 'GET') {
        // 无 cron：把云端巡检挂在读请求上（到点触发/稍后到期/超时 missed+工单/跨天重置）。
        await store.load({ reminders: true });
        const owners = [...new Set(store.allReminders().map((r) => r.user_id))];
        await store.load({ users: owners, events: owners });
        sweepReminders(store, Date.now());
        const elder = await target();
        if (!elder) throw new HttpError(404, '演示账号不存在');
        return json(200, { reminders: store.listReminders(elder.id) });
      }

      if (path === '/api/reminders' && request.method === 'POST') {
        const body = await readJsonBody(request);
        await store.load({ reminders: true });
        const targetId = Number(body.user_id || (bindingCtx ? bindingCtx.elder.id : sessionUser.id));
        await store.load({ users: [targetId] });
        const owner = store.getUserById(targetId);
        if (!owner) throw new HttpError(404, '老人账号不存在');
        if (!canManageElder(owner, sessionUser, bindingCtx)) throw new HttpError(403, '无权为该账号创建提醒');
        const createdBy = sessionUser && sessionUser.id === owner.id ? 'elder' : 'family';
        const result = normalizeCreate(body, { existing: store.listReminders(owner.id), userId: owner.id, createdBy });
        if (result.error) throw new HttpError(400, result.error);
        store.saveReminder(result.reminder);
        return json(200, { reminder: result.reminder });
      }

      if (path === '/api/reminders/state' && request.method === 'POST') {
        const body = await readJsonBody(request);
        await store.load({ reminders: true });
        const reminder = store.allReminders().find((r) => r.id === body.id);
        if (!reminder) throw new HttpError(404, '提醒不存在');
        await store.load({ users: [reminder.user_id], events: [reminder.user_id] });
        const owner = store.getUserById(reminder.user_id);
        if (!canManageElder(owner, sessionUser, bindingCtx)) throw new HttpError(403, '无权操作该账号的提醒');
        const result = applyTransition(reminder, body.state, { snoozeMinutes: body.snooze_minutes });
        if (result.error) throw new HttpError(400, result.error);
        let incidentCreated = false;
        if (result.incident && !incidentExistsToday(store, reminder.user_id, reminder.id, result.incident.category)) {
          saveReminderIncident(store, reminder, result.incident);
          incidentCreated = true;
        }
        store.saveReminder(result.reminder);
        return json(200, { reminder: result.reminder, incident_created: incidentCreated });
      }

      if (path === '/api/reminders/update' && request.method === 'POST') {
        const body = await readJsonBody(request);
        await store.load({ reminders: true });
        const reminder = store.allReminders().find((r) => r.id === body.id);
        if (!reminder) throw new HttpError(404, '提醒不存在');
        await store.load({ users: [reminder.user_id] });
        const owner = store.getUserById(reminder.user_id);
        if (!canManageElder(owner, sessionUser, bindingCtx)) throw new HttpError(403, '无权修改该账号的提醒');
        if (!ACTIONABLE_STATES.includes(reminder.state)) throw new HttpError(400, '当前状态不可修改');
        const now = Date.now();
        const todayKey = dayKey(now);
        if (body.time != null) {
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.time))) throw new HttpError(400, '时间格式应为 HH:MM');
          reminder.time = String(body.time);
        }
        if (body.repeat != null) {
          if (!(body.repeat in REPEAT_MODES)) throw new HttpError(400, '重复方式不合法');
          reminder.repeat = body.repeat;
        }
        let from = String(body.effective_from || reminder.effective_from || todayKey);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || Number.isNaN(dayStart(from))) throw new HttpError(400, '开始日期不合法');
        if (from < todayKey) from = todayKey;
        if (from === todayKey && dueTs(reminder, dayStart(todayKey)) <= now) from = addDays(todayKey, 1);
        reminder.effective_from = from;
        const extra = REPEAT_MODES[reminder.repeat || 'always'];
        reminder.effective_until = extra == null ? null : addDays(from, extra);
        if (reminder.state === 'triggered' || reminder.state === 'snoozed') {
          reminder.state = 'scheduled';
          reminder.snooze_until = null;
        }
        reminder.state_ts = now;
        reminder.version = (reminder.version || 1) + 1;
        store.saveReminder(reminder);
        return json(200, { reminder });
      }

      if (path === '/api/reminders/pause' && request.method === 'POST') {
        const body = await readJsonBody(request);
        await store.load({ reminders: true });
        const reminder = store.allReminders().find((r) => r.id === body.id);
        if (!reminder) throw new HttpError(404, '提醒不存在');
        await store.load({ users: [reminder.user_id] });
        const owner = store.getUserById(reminder.user_id);
        if (!canManageElder(owner, sessionUser, bindingCtx)) throw new HttpError(403, '无权操作该账号的提醒');
        reminder.enabled = Boolean(body.enabled);
        if (reminder.enabled && reminder.state === 'cancelled') reminder.state = 'scheduled';
        reminder.version = (reminder.version || 1) + 1;
        store.saveReminder(reminder);
        return json(200, { reminder });
      }

      // ---- 以下需要老人端会话 ----
      if (!sessionUser) throw new HttpError(401, '请重新登录');

      if (path === '/api/bind/codes' && request.method === 'POST') {
        return json(200, await store.issueBindCode(sessionUser.id));
      }
      if (path === '/api/bind/list' && request.method === 'GET') {
        return json(200, { bindings: await store.listBindings(sessionUser.id) });
      }

      if (path === '/api/users' && request.method === 'GET') {
        await store.load({ allUsers: true });
        // 公开站点不向任意访客广播其他用户的城市与紧急联系人，只给身份所需的最小字段。
        return json(200, {
          users: store.listUsers().map((u) => ({
            id: u.id, username: u.username, nickname: u.nickname, is_demo: Boolean(u.is_demo),
          })),
        });
      }

      /** 老人端读取他人数据的前置校验：本人 / 已绑定家属 / 演示老人三种情形之外一律拒绝。 */
      const ownOnly = async (user) => {
        if (!canManageElder(user, sessionUser, bindingCtx)) throw new HttpError(403, '无权查看该账号的数据');
      };

      const userProfileMatch = /^\/api\/user\/([^/]+)$/.exec(path);
      if (userProfileMatch && request.method === 'GET') {
        const username = decodeURIComponent(userProfileMatch[1]);
        await store.load({ usernames: [username] });
        const user = store.getUserByUsername(username);
        if (!user) throw new HttpError(404, '用户不存在');
        await ownOnly(user);
        await store.load({ messages: [user.id], emotionLogs: [user.id], emergencyLogs: [user.id] });
        return json(200, {
          user,
          recent_history: store.getConversationHistory(user.id, 50),
          recent_emotions: store.getEmotionLogs(user.id, 10),
          recent_emergencies: store.getEmergencyLogs(user.id, 5),
        });
      }

      /** 写入类接口按 body.username 定位，同样只允许本人或演示老人。 */
      const writableUser = async (body) => {
        const username = String(body.username || '').trim();
        await store.load({ usernames: [username] });
        const user = store.getUserByUsername(username);
        if (!user) throw new HttpError(404, '用户不存在');
        await ownOnly(user);
        return user;
      };

      if (path === '/api/user/emergency-contact' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const user = await writableUser(body);
        store.updateUser(user.id, {
          emergency_contact_name: String(body.contact_name || ''),
          emergency_contact_phone: String(body.contact_phone || ''),
        });
        return json(200, { success: true });
      }

      if (path === '/api/user/emergency-contacts' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const user = await writableUser(body);
        const c1 = body.contact_1 || {};
        const c2 = body.contact_2 || {};
        if (!String(c1.name || '').trim() || !String(c1.phone || '').trim()) {
          throw new HttpError(400, '联系人 1 的姓名和手机号不能为空');
        }
        const updated = store.updateUser(user.id, {
          emergency_contact_name: String(c1.name || '').trim(),
          emergency_contact_relation: String(c1.relation || '').trim(),
          emergency_contact_phone: String(c1.phone || '').trim(),
          emergency_contact_2_name: String(c2.name || '').trim(),
          emergency_contact_2_relation: String(c2.relation || '').trim(),
          emergency_contact_2_phone: String(c2.phone || '').trim(),
        });
        return json(200, { success: true, user: updated });
      }

      if (path === '/api/user/profile' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const user = await writableUser(body);
        const fields = {
          nickname: String(body.nickname || '').trim() || user.nickname,
          age_group: String(body.age_group || '').trim(),
          city: String(body.city || '').trim(),
        };
        if (body.font_size != null) fields.font_size = Math.max(18, Math.min(40, Number(body.font_size)));
        return json(200, { success: true, user: store.updateUser(user.id, fields) });
      }

      if (path === '/api/user/settings' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const user = await writableUser(body);
        const fields = {};
        if (body.font_size != null) fields.font_size = Math.max(18, Math.min(40, Number(body.font_size)));
        if (body.volume != null) fields.volume = Math.max(0.1, Math.min(1.5, Number(body.volume)));
        store.updateUser(user.id, fields);
        return json(200, { success: true });
      }

      // ---- 对话 ----
      const chatUser = async (userId) => {
        const id = Number(userId);
        await store.load({
          users: [id], messages: [id], events: [id], emotionLogs: [id], emergencyLogs: [id],
        });
        const user = store.getUserById(id);
        if (!user) throw new HttpError(404, '用户不存在');
        await ownOnly(user);
        return id;
      };

      if (path === '/api/chat' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const message = String(body.message || '').trim();
        if (!message) throw new HttpError(400, '消息不能为空');
        if (message.length > 1000) throw new HttpError(400, '消息过长');
        const userId = await chatUser(body.user_id);
        const result = await engine.chat(
          userId,
          message,
          coarseLocationInstruction(String(body.location || '').slice(0, 80)),
        );
        return json(200, result);
      }

      if (path === '/api/chat/history' && request.method === 'GET') {
        const userId = await chatUser(url.searchParams.get('user_id'));
        const limit = Number(url.searchParams.get('limit') || 20);
        return json(200, { history: store.getChatHistory(userId, limit) });
      }

      const historyMatch = /^\/api\/history\/(\d+)$/.exec(path);
      if (historyMatch && request.method === 'GET') {
        const userId = await chatUser(historyMatch[1]);
        const limit = Number(url.searchParams.get('limit') || 50);
        return json(200, { history: store.getConversationHistory(userId, limit) });
      }

      const emotionLogMatch = /^\/api\/emotion-log\/(\d+)$/.exec(path);
      if (emotionLogMatch && request.method === 'GET') {
        await store.load({ users: [emotionLogMatch[1]] });
        const owner = store.getUserById(emotionLogMatch[1]);
        if (!owner) throw new HttpError(404, '用户不存在');
        await ownOnly(owner);
        await store.load({ emotionLogs: [owner.id] });
        const limit = Number(url.searchParams.get('limit') || 30);
        return json(200, { logs: store.getEmotionLogs(owner.id, limit) });
      }

      const emergencyLogMatch = /^\/api\/emergency-log\/(\d+)$/.exec(path);
      if (emergencyLogMatch && request.method === 'GET') {
        await store.load({ users: [emergencyLogMatch[1]] });
        const owner = store.getUserById(emergencyLogMatch[1]);
        if (!owner) throw new HttpError(404, '用户不存在');
        await ownOnly(owner);
        await store.load({ emergencyLogs: [owner.id] });
        const limit = Number(url.searchParams.get('limit') || 10);
        return json(200, { logs: store.getEmergencyLogs(owner.id, limit) });
      }

      // ---- 语音识别 / 语音对话 ----
      const formParts = async () => {
        const declared = Number(request.headers.get('content-length') || 0);
        if (declared > MAX_FORM_BYTES) throw new HttpError(413, '上传内容过大');
        try {
          return await readParts(request);
        } catch {
          throw new HttpError(400, 'multipart 解析失败');
        }
      };

      if (path === '/api/asr' && request.method === 'POST') {
        const parts = await formParts();
        const audio = parts.find((p) => p.name === 'audio');
        if (!audio || !audio.filename) throw new HttpError(400, '未收到音频文件');
        const bytes = partBytes(audio);
        if (bytes.length < 100) throw new HttpError(400, '音频数据为空或太短');
        return json(200, await transcribe(bytes));
      }

      if (path === '/api/voice-chat' && request.method === 'POST') {
        const parts = await formParts();
        const audio = parts.find((p) => p.name === 'audio');
        if (!audio) throw new HttpError(400, '未收到音频文件');
        const asr = await transcribe(partBytes(audio));
        if (!asr.text) {
          return json(200, {
            reply: asr.error || '胖墩儿没听清楚，你再说一遍好不好？',
            is_emergency: false,
            asr_text: '',
          });
        }
        const userId = await chatUser(partText(parts.find((p) => p.name === 'user_id')));
        const result = await engine.chat(
          userId,
          asr.text,
          coarseLocationInstruction(partText(parts.find((p) => p.name === 'location'))),
        );
        result.asr_text = asr.text;
        return json(200, result);
      }

      // ---- 拍照识字 ----
      if (path === '/api/ocr' && request.method === 'POST') {
        const parts = await formParts();
        const image = parts.find((p) => p.name === 'image');
        if (!image) throw new HttpError(400, '未收到图片');
        return json(200, await recognize(partBytes(image), image.contentType || 'image/jpeg'));
      }

      if (path === '/api/ocr-chat' && request.method === 'POST') {
        const parts = await formParts();
        const image = parts.find((p) => p.name === 'image');
        if (!image) throw new HttpError(400, '未收到图片');
        const ocr = await recognize(partBytes(image), image.contentType || 'image/jpeg');
        if (!ocr.text) {
          return json(200, {
            reply: '这张图片里没有认出清楚的文字，要不换个角度再拍一张？',
            ocr_text: '',
            emotion: { level: 'normal', keywords: [], has_emotion: false },
            emergency: null,
            is_emergency: false,
          });
        }
        const userId = await chatUser(partText(parts.find((p) => p.name === 'user_id')));
        const result = await engine.explainOcrText(userId, ocr.text);
        result.ocr_text = ocr.text;
        return json(200, result);
      }

      // ---- 位置 / 打车 ----
      if (path === '/api/location/reverse' && request.method === 'POST') {
        const body = await readJsonBody(request);
        return json(200, await taxi.reverseGeocode(String(body.lng || ''), String(body.lat || '')));
      }
      if (path === '/api/taxi/estimate' && request.method === 'POST') {
        const body = await readJsonBody(request);
        return json(200, await taxi.estimateRide(body));
      }
      if (path === '/api/taxi/order' && request.method === 'POST') {
        const body = await readJsonBody(request);
        return json(200, await taxi.generateRideLink(body));
      }

      return json(404, { detail: '接口不存在' });
    };

    let response;
    try {
      response = await send();
    } catch (error) {
      if (error instanceof HttpError) response = json(error.status, { detail: error.detail });
      else {
        const summary = describeError(error);
        console.error(`[胖墩儿] 请求处理异常 ${request.method} ${path}: ${summary}`);
        response = json(500, { detail: '服务内部错误' });
      }
    }
    try {
      await store.flush();
    } catch (error) {
      if (error && typeof error === 'object') error.phaseLabel = error.phaseLabel || 'flush';
      const summary = describeError(error);
      console.error(`[胖墩儿] 落盘异常: ${summary}`);
      // 两台设备同时抢同一个名字：后来者按「换个名字」提示，而不是 500。
      if (error && error.message === 'db_username_taken') response = json(400, { detail: '用户名创建失败，请换个名字试试' });
      else if (response.status < 400) response = json(500, { detail: '服务内部错误' });
    }
    return response;
  };

  async function ensureDemoSeed(store, deps, sessionUser) {
    const now = Date.now();
    let demo = store.getUserByUsername(DEMO_USERNAME);
    // 正在用演示账号会话的人，不因每日刷新被踢下线。
    if (demo && sessionUser && sessionUser.id === demo.id) return demo;
    const lockId = demo ? `demo-refresh-${dayKey(now)}` : `demo-seed-${dayKey(now)}`;
    // reminders 快照是 seedDemoData 写演示提醒的前提；locks 用来做本日的互斥。
    await store.load({ locks: true, reminders: true });
    // 锁行按日命名，超过 LOCK_TTL_MS 视为上一次种子的残留（进程被杀等），可以重取。
    const takenAt = store.lockTakenAt(lockId);
    if (takenAt && now - takenAt < LOCK_TTL_MS) return demo;
    if (takenAt) await store.deleteLock(lockId);
    if (!(await store.tryExclusiveLock(lockId, demo ? 'refresh' : 'cold'))) return demo;
    if (!demo) await store.reserveNextUserId();
    seedDemoData(store, deps);
    await store.flush();
    await store.load({ usernames: [DEMO_USERNAME] });
    return store.getUserByUsername(DEMO_USERNAME);
  }
}
