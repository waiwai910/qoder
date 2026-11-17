/**
 * 离线域测试：照护提醒七态状态机 / 云端巡检 / 警报工单流转与心理复核 / AI 周报。
 * 不依赖网络与真实 store，用内存桩 store + 注入 now，保证可复算。
 * 由 tests/run-all.js 调用：await run(check, section)。
 */
import {
  normalizeCreate, applyTransition, sweepReminders, displayState, activeOn,
  dayStart, addDays, dueTs,
  MAX_DAILY_TASKS, MAX_DAILY_IMPORTANT_TASKS, MAX_SNOOZE_COUNT,
} from '../server/reminders.js';
import { applyStatus, applyRiskReview, isPsychIncident } from '../server/incidents.js';
import { weekStartOf, buildWeeklyFacts, templateReport, generateWeeklyReport } from '../server/weekly.js';

// 固定基准：2026-11-17（周二）09:00 CST
const NOW = Date.parse('2026-11-17T09:00:00+08:00');
const TODAY = '2026-11-17';
const TODAY_START = dayStart(TODAY);
const DAY_MS = 86400000;

const ELDER = {
  id: 7, username: 'test-elder', nickname: '测试奶奶', is_demo: false,
  emergency_contact_name: '测试女儿', emergency_contact_relation: '女儿',
  emergency_contact_phone: '13800000000',
};

function makeStore({ users = [ELDER], reminders = [], events = [], messages = [], reports = [] } = {}) {
  return {
    users, reminders, events, messages, reports,
    getUserById: (id) => users.find((u) => u.id === Number(id)) || null,
    getUserByUsername: (name) => users.find((u) => u.username === name) || null,
    listReminders: (uid) => reminders.filter((r) => r.user_id === Number(uid)),
    allReminders: () => reminders,
    saveReminder(r) {
      const i = reminders.findIndex((x) => x.id === r.id);
      if (i >= 0) reminders[i] = r; else reminders.push(r);
    },
    getAnalyticsEvents({ userId, kind, since, limit = 1000 } = {}) {
      return events
        .filter((e) => (userId == null || e.user_id === Number(userId))
          && (!kind || e.kind === kind) && (since == null || e.ts >= since))
        .slice(-limit);
    },
    saveAnalyticsEvent(e) { events.push({ id: events.length + 1, ...e }); },
    getConversationHistory: (uid, limit = 2000) => messages.filter((m) => m.user_id === Number(uid)).slice(-limit),
    getWeeklyReport: (uid, ws) => reports.find((r) => r.elder_id === Number(uid) && r.week_start === ws) || null,
    saveWeeklyReport(rec) {
      const i = reports.findIndex((r) => r.elder_id === rec.elder_id && r.week_start === rec.week_start);
      if (i >= 0) reports[i] = rec; else reports.push(rec);
    },
  };
}

function mkRem(overrides = {}) {
  return {
    id: 'rem-test', user_id: 7, title: '吃降压药', time: '08:00', kind: 'medication',
    important: false, state: 'scheduled', created_by: 'family',
    repeat: 'always', effective_from: TODAY, effective_until: null, enabled: true,
    snooze_count: 0, snooze_until: null, timeout_minutes: 30,
    ts: NOW - DAY_MS, state_ts: NOW - DAY_MS, version: 1,
    ...overrides,
  };
}

export async function run(check, section) {
  // ==================== 新建提醒校验 ====================
  section('提醒域 · 新建校验');
  {
    const { reminder, error } = normalizeCreate({ title: '量血压', time: '09:30' }, { now: NOW, userId: 7 });
    check('默认值：scheduled/always/general', !error && reminder.state === 'scheduled'
      && reminder.repeat === 'always' && reminder.kind === 'general' && reminder.effective_until === null);
    check('默认超时 30 分钟', reminder.timeout_minutes === 30);
    check('created_by 默认 family', reminder.created_by === 'family');
  }
  check('空标题拒绝', normalizeCreate({ title: '  ', time: '08:00' }, { now: NOW, userId: 7 }).error);
  check('超长标题拒绝', normalizeCreate({ title: '药'.repeat(61), time: '08:00' }, { now: NOW, userId: 7 }).error);
  check('非法时间拒绝', normalizeCreate({ title: '吃药', time: '25:00' }, { now: NOW, userId: 7 }).error);
  check('非法重复方式拒绝', normalizeCreate({ title: '吃药', time: '08:00', repeat: '9d' }, { now: NOW, userId: 7 }).error);
  check('非法类型拒绝', normalizeCreate({ title: '吃药', time: '08:00', kind: 'game' }, { now: NOW, userId: 7 }).error);
  check('非法开始日期拒绝', normalizeCreate({ title: '吃药', time: '08:00', effective_from: '2026-13-99' }, { now: NOW, userId: 7 }).error);
  {
    const r = normalizeCreate({ title: '吃药', time: '23:00', effective_from: '2026-11-10' }, { now: NOW, userId: 7 }).reminder;
    check('过去开始日期钳到今天', r.effective_from === TODAY);
  }
  {
    const r = normalizeCreate({ title: '吃药', time: '08:00' }, { now: NOW, userId: 7 }).reminder;
    check('今天时刻已过顺延明天', r.effective_from === '2026-11-18');
  }
  {
    const mk = (repeat) => normalizeCreate({ title: '吃药', time: '23:00', repeat }, { now: NOW, userId: 7 }).reminder;
    check('once 窗口仅当天', mk('once').effective_until === TODAY);
    check('3d 窗口 +2 天', mk('3d').effective_until === addDays(TODAY, 2));
    check('7d 窗口 +6 天', mk('7d').effective_until === addDays(TODAY, 6));
    check('14d 窗口 +13 天', mk('14d').effective_until === addDays(TODAY, 13));
    check('always 无截止', mk('always').effective_until === null);
  }
  {
    const existing = Array.from({ length: MAX_DAILY_TASKS }, (_, i) => mkRem({ id: `x${i}`, time: `1${i}:00` }));
    check('每日 12 项上限', normalizeCreate({ title: '新药', time: '23:00' }, { now: NOW, userId: 7, existing }).error?.includes('12'));
    const imp = Array.from({ length: MAX_DAILY_IMPORTANT_TASKS }, (_, i) => mkRem({ id: `i${i}`, time: `1${i}:00`, important: true }));
    imp.push(mkRem({ id: 'n0', time: '20:00' }));
    check('重要 10 项上限', normalizeCreate({ title: '新药', time: '23:00', important: true }, { now: NOW, userId: 7, existing: imp }).error?.includes('10'));
    check('未超重要上限可建普通项', !normalizeCreate({ title: '新药', time: '23:00' }, { now: NOW, userId: 7, existing: imp }).error);
  }
  {
    const existing = [mkRem()];
    check('同时刻同名去重', normalizeCreate({ title: '吃降压药', time: '08:00' }, { now: NOW, userId: 7, existing }).error);
    check('同时刻不同名可建', !normalizeCreate({ title: '量血压', time: '08:00' }, { now: NOW, userId: 7, existing }).error);
  }
  {
    const t = (v) => normalizeCreate({ title: '吃药', time: '23:00', timeout_minutes: v }, { now: NOW, userId: 7 }).reminder.timeout_minutes;
    check('超时钳制 1→5', t(1) === 5);
    check('超时钳制 999→240', t(999) === 240);
    check('超时非数回退 30', t('abc') === 30);
  }

  // ==================== 状态机 ====================
  section('提醒域 · 七态状态机');
  {
    const r = mkRem();
    check('scheduled→triggered 合法', !applyTransition(r, 'triggered', { now: NOW }).error && r.state === 'triggered');
    check('流转递增 version', r.version === 2);
    const v = r.version;
    const same = applyTransition(r, 'triggered', { now: NOW });
    check('同态幂等不递增 version', !same.error && r.version === v);
  }
  check('scheduled→completed 非法', applyTransition(mkRem(), 'completed', { now: NOW }).error);
  check('completed→cancelled 终态拒绝', applyTransition(mkRem({ state: 'completed' }), 'cancelled', { now: NOW }).error);
  check('cancelled→triggered 终态拒绝', applyTransition(mkRem({ state: 'cancelled' }), 'triggered', { now: NOW }).error);
  {
    const r = mkRem({ state: 'triggered' });
    check('稍后 4 分钟拒绝', applyTransition(r, 'snoozed', { now: NOW, snoozeMinutes: 4 }).error);
    check('稍后 61 分钟拒绝', applyTransition(r, 'snoozed', { now: NOW, snoozeMinutes: 61 }).error);
    const ok = applyTransition(r, 'snoozed', { now: NOW, snoozeMinutes: 10 });
    check('稍后 10 分钟合法', !ok.error && r.state === 'snoozed' && r.snooze_until === NOW + 600000 && r.snooze_count === 1);
    applyTransition(r, 'triggered', { now: NOW + 600000 });
    check('再触发清空 snooze_until', r.snooze_until === null);
    applyTransition(r, 'snoozed', { now: NOW + 600000, snoozeMinutes: 10 });
    applyTransition(r, 'triggered', { now: NOW + 1200000 });
    applyTransition(r, 'snoozed', { now: NOW + 1200000, snoozeMinutes: 10 });
    applyTransition(r, 'triggered', { now: NOW + 1800000 });
    check('第 4 次稍后拒绝', applyTransition(r, 'snoozed', { now: NOW + 1800000, snoozeMinutes: 10 }).error?.includes(String(MAX_SNOOZE_COUNT)));
  }
  {
    const r = mkRem({ state: 'triggered' });
    const { incident } = applyTransition(r, 'help_requested', { now: NOW });
    check('求助生成紧急工单草稿', incident.category === '需要帮助' && incident.level === '紧急' && incident.source_reminder_id === r.id);
    const r2 = mkRem({ state: 'triggered', id: 'rem-2' });
    const m = applyTransition(r2, 'missed', { now: NOW });
    check('超时生成普通工单草稿', m.incident.category === '提醒超时' && m.incident.level === '普通');
  }
  {
    check('displayState 暂停优先', displayState(mkRem({ enabled: false, state: 'triggered' }), NOW) === 'paused');
    check('displayState 窗口结束', displayState(mkRem({ effective_until: '2026-11-16' }), NOW) === 'ended');
    check('activeOn 暂停不生效', !activeOn(mkRem({ enabled: false }), TODAY));
    check('activeOn 窗口外不生效', !activeOn(mkRem({ effective_until: '2026-11-16' }), TODAY));
    check('dueTs 计算正确', dueTs(mkRem({ time: '08:30' }), TODAY_START) === TODAY_START + 8.5 * 3600000);
  }

  // ==================== 云端巡检 ====================
  section('提醒域 · 云端巡检（注入 now）');
  {
    const store = makeStore({ reminders: [mkRem()] });
    check('到点 scheduled→triggered', sweepReminders(store, NOW) === 1 && store.reminders[0].state === 'triggered');
  }
  {
    const store = makeStore({ reminders: [mkRem({ time: '10:00' })] });
    check('未到点不触发', sweepReminders(store, NOW) === 0 && store.reminders[0].state === 'scheduled');
  }
  {
    const store = makeStore({ reminders: [mkRem({ state: 'snoozed', snooze_until: NOW - 60000, snooze_count: 1 })] });
    check('稍后到期再触发', sweepReminders(store, NOW) === 1 && store.reminders[0].state === 'triggered' && store.reminders[0].snooze_until === null);
  }
  {
    const store = makeStore({ reminders: [mkRem({ state: 'snoozed', snooze_until: NOW + 600000 })] });
    check('稍后未到期不动', sweepReminders(store, NOW) === 0);
  }
  {
    const store = makeStore({ reminders: [mkRem({ state: 'triggered', state_ts: NOW - 36 * 60000 })] });
    const changed = sweepReminders(store, NOW);
    const inc = store.events.find((e) => e.kind === 'incident');
    check('超时 36>30+5 判 missed', changed === 1 && store.reminders[0].state === 'missed');
    check('超时工单含联系人', inc && inc.category === '提醒超时' && inc.status === '待处理'
      && inc.notified_whom === '测试女儿（女儿）' && inc.contact_phone === '13800000000');
  }
  {
    const store = makeStore({ reminders: [mkRem({ state: 'triggered', state_ts: NOW - 35 * 60000 })] });
    check('容忍边界 35=30+5 不判超时', sweepReminders(store, NOW) === 0 && store.reminders[0].state === 'triggered');
  }
  {
    const store = makeStore({
      reminders: [mkRem({ state: 'triggered', state_ts: NOW - 36 * 60000 })],
      events: [{ kind: 'incident', user_id: 7, source_reminder_id: 'rem-test', category: '提醒超时', ts: NOW - 3600000 }],
    });
    sweepReminders(store, NOW);
    check('当日同类工单防重', store.reminders[0].state === 'missed' && store.events.length === 1);
  }
  {
    const store = makeStore({ reminders: [mkRem({ state: 'completed', state_ts: NOW - DAY_MS, snooze_count: 2 })] });
    check('重复提醒跨天重置', sweepReminders(store, NOW) === 1 && store.reminders[0].state === 'scheduled' && store.reminders[0].snooze_count === 0);
  }
  {
    const store = makeStore({ reminders: [mkRem({ repeat: 'once', state: 'completed', state_ts: NOW - DAY_MS })] });
    check('once 不跨天重置', sweepReminders(store, NOW) === 0 && store.reminders[0].state === 'completed');
  }
  {
    const store = makeStore({ reminders: [mkRem({ enabled: false })] });
    check('暂停不参与巡检', sweepReminders(store, NOW) === 0);
  }
  {
    const store = makeStore({ reminders: [mkRem({ effective_until: '2026-11-16' })] });
    check('窗口结束不参与巡检', sweepReminders(store, NOW) === 0);
  }

  // ==================== 警报工单 ====================
  section('警报域 · 状态流转与心理复核');
  {
    const inc = { category: '摔倒类', level: '紧急' }; // 实时管线写入可能缺 status
    check('缺 status 按待处理对待', !applyStatus(inc, { status: '已确认', by: '评委', now: NOW }).error && inc.status === '已确认');
    check('记录处理人', inc.acknowledged_by === '评委');
    check('已确认→已解决', !applyStatus(inc, { status: '已解决', note: '已电话联系', now: NOW }).error && inc.resolved_at === NOW && inc.resolution_note === '已电话联系');
    check('终态不能再变更', applyStatus(inc, { status: '误报', now: NOW }).error?.includes('完结'));
  }
  {
    const inc = { category: '呼救类', status: '待处理' };
    check('同态幂等', !applyStatus(inc, { status: '待处理', now: NOW }).error);
    check('已确认不能退回待处理', applyStatus({ category: '呼救类', status: '已确认' }, { status: '待处理', now: NOW }).error);
    check('缺少目标状态报错', applyStatus({ category: '呼救类' }, { now: NOW }).error);
    check('备注超 500 字拒绝', applyStatus({ category: '呼救类', status: '待处理' }, { status: '已确认', note: '注'.repeat(501), now: NOW }).error);
    check('误报为终态', !applyStatus({ category: '呼救类', status: '待处理' }, { status: '误报', now: NOW }).error
      && applyStatus({ category: '呼救类', status: '误报' }, { status: '已确认', now: NOW }).error);
  }
  {
    check('非心理类不可复核', applyRiskReview({ category: '摔倒类' }, { label: '准确', now: NOW }).error);
    check('isPsychIncident 识别', isPsychIncident({ category: '心理安全风险' }) && !isPsychIncident({ type: '摔倒类' }));
    const inc = { category: '心理安全风险', status: '待处理' };
    check('非法复核结论拒绝', applyRiskReview(inc, { label: '差不多', now: NOW }).error);
    check('复核备注超 500 拒绝', applyRiskReview(inc, { label: '准确', note: '注'.repeat(501), now: NOW }).error);
    applyRiskReview(inc, { label: '准确', note: '情绪确实低落', by: '评委', now: NOW });
    check('复核写入 risk_review', inc.risk_review.label === '准确' && inc.risk_review.by === '评委');
    applyRiskReview(inc, { label: '继续观察', now: NOW + 1000 });
    check('复核历史追加', inc.risk_reviews.length === 2 && inc.risk_review.label === '继续观察');
    check('复核独立于状态流转', inc.status === '待处理');
  }

  // ==================== AI 周报 ====================
  section('周报域 · 事实/模板/LLM/缓存');
  check('weekStartOf 周二→本周一', weekStartOf(NOW).week_start === '2026-11-16');
  check('weekStartOf 周日→上周一', weekStartOf(Date.parse('2026-11-22T12:00:00+08:00')).week_start === '2026-11-16');
  check('weekStartOf 周一→当天', weekStartOf(Date.parse('2026-11-16T12:00:00+08:00')).week_start === '2026-11-16');

  const seededStore = () => makeStore({
    events: [
      { kind: 'emotion', user_id: 7, ts: NOW - 3600000, level: 'normal', keywords: [], text: '今天挺好' },
      { kind: 'incident', user_id: 7, ts: NOW - 1800000, category: '摔倒类', level: '紧急', status: '待处理' },
    ],
    messages: [
      { user_id: 7, role: 'user', ts: NOW - 3600000, content: '今天挺好' },
      { user_id: 7, role: 'assistant', ts: NOW - 3500000, content: '真好呀' },
      { user_id: 7, role: 'user', ts: NOW - 1800000, content: '我摔倒了' },
    ],
    reminders: [
      mkRem({ id: 'w1', state: 'completed', state_ts: NOW - 3600000 }),
      mkRem({ id: 'w2', state: 'missed', state_ts: NOW - 1800000 }),
    ],
  });
  {
    const facts = buildWeeklyFacts(seededStore(), 7, NOW);
    check('事实：昵称与风险等级', facts.nickname === '测试奶奶' && facts.risk_level === '高风险');
    check('事实：本周交流 2 次 1 天', facts.week_conversations === 2 && facts.week_active_days === 1);
    check('事实：待处理/紧急警报各 1', facts.pending_incidents === 1 && facts.emergency_incidents_30d === 1);
    check('事实：提醒 2 项完成 1 超时 1', facts.reminders_total === 2 && facts.reminders_completed === 1 && facts.reminders_missed === 1);
    const text = templateReport(facts);
    check('模板含昵称与交流数', text.includes('测试奶奶') && text.includes('2 次有效交流'));
    check('模板含高风险建议', text.includes('高风险') && text.includes('尽快电话联系'));
  }
  {
    const store = seededStore();
    let calls = 0; let seenOpts = null;
    const goodText = '本周测试奶奶总体平稳，共交流两次，情绪积极。摔倒警报已提醒家属尽快确认。建议每天固定时间通电话，周末上门陪伴，并留意血压变化。';
    const llm = async (messages, purpose, opts) => { calls += 1; seenOpts = opts; return { reply: goodText }; };
    const r1 = await generateWeeklyReport(store, 7, llm, { now: NOW });
    check('LLM 成功 ai_generated=true', r1.ai_generated === true && r1.report_text === goodText);
    check('周报调用带 maxTokens/timeout 覆盖', seenOpts && seenOpts.maxTokens === 2048 && seenOpts.timeoutMs === 60000);
    check('周报落库 week_start', r1.week_start === '2026-11-16' && store.reports.length === 1);
    const r2 = await generateWeeklyReport(store, 7, llm, { now: NOW + 1000 });
    check('12 小时内命中缓存不重复调 LLM', calls === 1 && r2.generated_at === r1.generated_at);
    const r3 = await generateWeeklyReport(store, 7, llm, { now: NOW + 2000, force: true });
    check('force=1 重新生成', calls === 2 && r3.generated_at === NOW + 2000);
  }
  {
    const store = seededStore();
    const r = await generateWeeklyReport(store, 7, async () => { throw new Error('LLM 不可用'); }, { now: NOW });
    check('LLM 故障回退模板', r.ai_generated === false && r.report_text.includes('测试奶奶'));
  }
  {
    const store = seededStore();
    const r = await generateWeeklyReport(store, 7, async () => ({ reply: '太短' }), { now: NOW });
    check('过短回复回退模板', r.ai_generated === false && r.report_text.length > 20);
  }
  {
    const r = await generateWeeklyReport(seededStore(), 999, async () => ({ reply: 'x' }), { now: NOW });
    check('不存在的老人报错', r.error === '老人账号不存在');
  }
}