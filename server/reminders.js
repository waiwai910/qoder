/**
 * 照护提醒域逻辑（纯函数，可离线测试）。
 * 语义对齐原项目 api_service/reminder_domain.py + reminder_service.py：
 * - 七态状态机：scheduled/triggered/snoozed/completed/help_requested/missed/cancelled
 * - 稍后 5～60 分钟、最多 3 次；每天最多 12 项、重要最多 10 项
 * - help_requested / missed 自动生成亲属工单（source_reminder_id 当日防重）
 * - 云端巡检：到点 scheduled/snoozed→triggered；triggered 超过 timeout+5 分钟→missed
 * - 重复提醒跨天自动重置为 scheduled；暂停（enabled=false）不参与巡检
 * 大模型不能创建或修改提醒——本模块只接受明确的 HTTP 动作。
 */

export const DAY_MS = 86400000;
export const CST_OFFSET_MS = 8 * 3600000;
export const MAX_DAILY_TASKS = 12;
export const MAX_DAILY_IMPORTANT_TASKS = 10;
export const MAX_SNOOZE_COUNT = 3;
export const SNOOZE_MIN_MINUTES = 5;
export const SNOOZE_MAX_MINUTES = 60;
export const DEFAULT_SNOOZE_MINUTES = 10;
export const DEFAULT_TIMEOUT_MINUTES = 30;
export const TIMEOUT_TOLERANCE_MINUTES = 5;

/** repeat → 额外天数（null 表示一直提醒）。 */
export const REPEAT_MODES = { once: 0, '3d': 2, '7d': 6, '14d': 13, always: null };
export const REPEAT_LABELS = { once: '只这一次', '3d': '连着3天', '7d': '连着7天', '14d': '连着14天', always: '一直提醒' };
export const KIND_LABELS = { medication: '用药', activity: '活动', appointment: '复诊', family_call: '亲情通话', general: '一般' };
export const STATE_LABELS = {
  scheduled: '待提醒', triggered: '等待确认', snoozed: '稍后提醒', completed: '已完成',
  help_requested: '已请求帮助', missed: '已超时', cancelled: '已取消',
};
export const TRANSITIONS = {
  scheduled: ['triggered', 'cancelled'],
  snoozed: ['triggered', 'cancelled'],
  triggered: ['completed', 'snoozed', 'help_requested', 'missed'],
  completed: [], help_requested: [], missed: [], cancelled: [],
};
/** 原 App ACTIONABLE_STATES：这些状态下允许修改时间/暂停。 */
export const ACTIONABLE_STATES = ['scheduled', 'snoozed', 'completed', 'triggered'];

export const dayKey = (ts) => new Date(ts + CST_OFFSET_MS).toISOString().slice(0, 10);
export const dayStart = (key) => Date.parse(`${key}T00:00:00+08:00`);
export const addDays = (key, n) => dayKey(dayStart(key) + n * DAY_MS);

export function dueTs(reminder, dayStartTs) {
  const [h, m] = String(reminder.time || '08:00').split(':').map(Number);
  return dayStartTs + ((h || 0) * 60 + (m || 0)) * 60000;
}

/** 该提醒在指定日期是否生效（启用 + 落在重复窗口内）。 */
export function activeOn(reminder, key) {
  if (reminder.enabled === false) return false;
  const from = reminder.effective_from || dayKey(reminder.ts || Date.now());
  const until = reminder.effective_until ?? null;
  return key >= from && (until == null || key <= until);
}

/** 展示状态：暂停/已结束优先于七态标签。 */
export function displayState(reminder, now = Date.now()) {
  if (reminder.enabled === false) return 'paused';
  const key = dayKey(now);
  if (reminder.state === 'scheduled' && reminder.effective_until && key > reminder.effective_until) return 'ended';
  return reminder.state;
}

/**
 * 校验并规范化新建提醒。existing 为该老人现有提醒列表。
 * 返回 {error} 或 {reminder}。
 */
export function normalizeCreate(body, { now = Date.now(), existing = [], userId, createdBy = 'family' } = {}) {
  const title = String(body.title || '').trim();
  if (!title || title.length > 60) return { error: '请填写提醒名称（1～60 字）' };
  const time = String(body.time || '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { error: '时间格式应为 HH:MM（例如 08:00）' };
  const repeat = body.repeat || 'always';
  if (!(repeat in REPEAT_MODES)) return { error: '重复方式不合法' };
  const kind = body.kind || 'general';
  if (!['medication', 'activity', 'appointment', 'family_call', 'general'].includes(kind)) return { error: '提醒类型不合法' };
  const important = Boolean(body.important);

  const todayKey = dayKey(now);
  let from = String(body.effective_from || todayKey);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || Number.isNaN(dayStart(from))) return { error: '开始日期不合法' };
  if (from < todayKey) from = todayKey; // 禁选过去
  // 今天的时刻已过 → 顺延到明天（原 ReminderWindow.effectiveStart 语义）
  if (from === todayKey && dueTs({ time }, dayStart(todayKey)) <= now) from = addDays(todayKey, 1);
  const extra = REPEAT_MODES[repeat];
  const until = extra == null ? null : addDays(from, extra);

  const activeToday = existing.filter((r) => activeOn(r, todayKey));
  if (activeToday.length >= MAX_DAILY_TASKS) return { error: `每天最多 ${MAX_DAILY_TASKS} 项提醒` };
  if (important && activeToday.filter((r) => r.important).length >= MAX_DAILY_IMPORTANT_TASKS) {
    return { error: `重要事项每天最多 ${MAX_DAILY_IMPORTANT_TASKS} 项` };
  }
  if (activeToday.some((r) => r.time === time && r.title === title)) return { error: '同一时刻已有相同提醒' };

  let timeout = Number(body.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES);
  if (!Number.isFinite(timeout)) timeout = DEFAULT_TIMEOUT_MINUTES;
  timeout = Math.max(5, Math.min(240, Math.round(timeout)));

  return {
    reminder: {
      id: body.id || `rem-${now}-${Math.floor(Math.random() * 100000)}`,
      user_id: Number(userId),
      title, time, kind, important,
      state: 'scheduled',
      created_by: createdBy,
      ts: now, state_ts: now,
      repeat, effective_from: from, effective_until: until,
      enabled: true,
      snooze_count: 0, snooze_until: null,
      timeout_minutes: timeout,
      version: 1,
    },
  };
}

/**
 * 状态流转。返回 {error} 或 {reminder, incident?}。
 * incident 为需要写入的工单事件（不含 user 信息，由调用方补全）。
 */
export function applyTransition(reminder, to, { now = Date.now(), snoozeMinutes } = {}) {
  const from = reminder.state;
  if (from === to) return { reminder }; // 幂等
  if (!(TRANSITIONS[from] || []).includes(to)) {
    return { error: `非法状态流转：${STATE_LABELS[from] || from} → ${STATE_LABELS[to] || to}` };
  }
  if (to === 'snoozed') {
    const minutes = Number(snoozeMinutes ?? DEFAULT_SNOOZE_MINUTES);
    if (!Number.isFinite(minutes) || minutes < SNOOZE_MIN_MINUTES || minutes > SNOOZE_MAX_MINUTES) {
      return { error: `稍后时长需在 ${SNOOZE_MIN_MINUTES}～${SNOOZE_MAX_MINUTES} 分钟` };
    }
    if ((reminder.snooze_count || 0) >= MAX_SNOOZE_COUNT) {
      return { error: `最多稍后 ${MAX_SNOOZE_COUNT} 次，请确认完成或请求帮助` };
    }
    reminder.snooze_count = (reminder.snooze_count || 0) + 1;
    reminder.snooze_until = now + minutes * 60000;
  }
  if (to === 'triggered') reminder.snooze_until = null;
  reminder.state = to;
  reminder.state_ts = now;
  reminder.version = (reminder.version || 1) + 1;

  let incident = null;
  if (to === 'help_requested') {
    incident = {
      category: '需要帮助', level: '紧急', trigger_word: 'help_requested',
      text: `老人对提醒「${reminder.title}」（${reminder.time}）请求帮助`,
      source_reminder_id: reminder.id,
    };
  } else if (to === 'missed') {
    incident = {
      category: '提醒超时', level: '普通', trigger_word: 'missed',
      text: `提醒「${reminder.title}」（${reminder.time}）超时未确认，已通知亲属`,
      source_reminder_id: reminder.id,
    };
  }
  return { reminder, incident };
}

/** 当日是否已为同一提醒生成过同类工单（防重）。 */
export function incidentExistsToday(store, userId, reminderId, category, now = Date.now()) {
  const since = dayStart(dayKey(now));
  return store.getAnalyticsEvents({ userId, kind: 'incident', since, limit: 1000 })
    .some((e) => e.source_reminder_id === reminderId && e.category === category);
}

/** 把工单草稿补全为完整事件并写入。 */
export function saveReminderIncident(store, reminder, draft, now = Date.now()) {
  const user = store.getUserById(reminder.user_id) || {};
  const contactName = user.emergency_contact_name || '';
  const relation = user.emergency_contact_relation || '';
  store.saveAnalyticsEvent({
    kind: 'incident',
    user_id: reminder.user_id,
    username: user.username || '',
    nickname: user.nickname || user.username || '',
    text: draft.text,
    trigger_word: draft.trigger_word,
    category: draft.category,
    contact_name: contactName,
    contact_phone: user.emergency_contact_phone || '',
    level: draft.level,
    status: '待处理',
    notified_whom: contactName ? `${contactName}${relation ? '（' + relation + '）' : ''}` : '',
    source_reminder_id: draft.source_reminder_id,
    ts: now,
  });
}

/**
 * 云端巡检（替代原生 AlarmManager + 超时闹钟 + 60s 云端兜底）。
 * 到点触发、稍后到期再触发、超时判 missed、重复提醒跨天重置。
 * 返回变更条数。now 可注入以便离线测试。
 */
export function sweepReminders(store, now = Date.now()) {
  const todayKey = dayKey(now);
  const todayStart = dayStart(todayKey);
  let changed = 0;
  for (const r of store.allReminders()) {
    if (r.enabled === false) continue;
    if (!activeOn(r, todayKey)) continue;

    // 重复提醒跨天重置（completed/missed/help_requested 是“当日终态”）
    if (r.repeat !== 'once' && ['completed', 'missed', 'help_requested'].includes(r.state)
      && dayKey(r.state_ts || r.ts || now) < todayKey) {
      r.state = 'scheduled'; r.snooze_count = 0; r.snooze_until = null;
      r.state_ts = now; r.version = (r.version || 1) + 1;
      store.saveReminder(r); changed += 1;
      continue;
    }

    const due = dueTs(r, todayStart);
    if (r.state === 'scheduled' && due <= now) {
      r.state = 'triggered'; r.state_ts = now; r.version = (r.version || 1) + 1;
      store.saveReminder(r); changed += 1;
    } else if (r.state === 'snoozed' && r.snooze_until && r.snooze_until <= now) {
      r.state = 'triggered'; r.state_ts = now; r.snooze_until = null; r.version = (r.version || 1) + 1;
      store.saveReminder(r); changed += 1;
    } else if (r.state === 'triggered'
      && now - (r.state_ts || now) > ((r.timeout_minutes || DEFAULT_TIMEOUT_MINUTES) + TIMEOUT_TOLERANCE_MINUTES) * 60000) {
      const result = applyTransition(r, 'missed', { now });
      if (!result.error) {
        store.saveReminder(r); changed += 1;
        if (result.incident && !incidentExistsToday(store, r.user_id, r.id, '提醒超时', now)) {
          saveReminderIncident(store, r, result.incident, now);
        }
      }
    }
  }
  return changed;
}