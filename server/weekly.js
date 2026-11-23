/**
 * AI 照护周报。
 * 原项目 caregiver_app/widgets/weekly_report_card.dart 是端侧模板拼字符串，
 * 后端从未生成过周报（weekly_reports 是死表）。这里升级为：
 * 确定性统计事实（与看板同一口径）→ LLM 撰写周报 → 失败时回退原模板文案。
 * 隐私：只为演示老人或已绑定测试账号生成，绝不触碰未绑定用户。
 * 缓存：同一老人同一周按最新事件、提醒版本、算法与模板版本复用；任一变化立即失效。
 */
import { buildOverview, EMOTION_ALGORITHM_VERSION } from './analytics.js';
import { dayKey, dayStart, DAY_MS, CST_OFFSET_MS } from './reminders.js';
import { looksIncomplete } from '../core/persona.js';

export const WEEKLY_TEMPLATE_VERSION = 'weekly-v2';

/** 本周周一（CST）的日期键与起始时间戳。 */
export function weekStartOf(now = Date.now()) {
  const key = dayKey(now);
  const dow = new Date(dayStart(key) + CST_OFFSET_MS).getUTCDay(); // 0=周日
  const monday = dayStart(key) - ((dow + 6) % 7) * DAY_MS;
  return { week_start: dayKey(monday), week_start_ts: monday };
}

/** 确定性事实（全部来自与看板相同的聚合口径，LLM 只负责措辞）。 */
export function buildWeeklyFacts(store, elderId, now = Date.now()) {
  const o = buildOverview(store, elderId, now);
  const reminders = store.listReminders(elderId);
  const { week_start_ts } = weekStartOf(now);
  const weekEndTs = week_start_ts + 7 * DAY_MS;
  const weekMessages = store.getConversationHistory(elderId, 2000)
    .filter((message) => message.role === 'user' && message.ts >= week_start_ts && message.ts < weekEndTs);
  const incidents = (o.incidents || []).filter((i) => {
    const ts = Date.parse(i.created_at);
    return ts >= week_start_ts && ts < weekEndTs;
  });
  const topKeywords = (o.keywords || []).slice(0, 8).map((k) => `${k.keyword}×${k.count}`);
  const daily = o.daily || [];
  const weekDaily = daily.filter((d) => {
    const ts = dayStart(d.day);
    return ts >= week_start_ts && ts < weekEndTs;
  });
  const avgScore = weekDaily.length
    ? Math.round(weekDaily.reduce((s, d) => s + d.score, 0) / weekDaily.length) : null;
  const worstDay = weekDaily.length
    ? weekDaily.reduce((a, b) => (b.score < a.score ? b : a)) : null;
  return {
    nickname: o.elder ? o.elder.nickname : '',
    is_demo: Boolean(o.elder && o.elder.is_demo),
    risk_level: o.elder ? o.elder.risk_level : '正常',
    today_status: o.elder ? o.elder.today_status : '',
    week_conversations: weekMessages.length,
    week_active_days: new Set(weekMessages.map((message) => dayKey(message.ts))).size,
    week_positive_ratio: o.week_positive_ratio,
    week_negative_ratio: o.week_negative_ratio,
    consecutive_negative_days: o.consecutive_negative_days,
    avg_score_7d: avgScore,
    worst_day: worstDay ? { day: worstDay.day, score: worstDay.score } : null,
    pending_incidents: incidents.filter((i) => i.status === '待处理' || i.status === '已确认').length,
    emergency_incidents_30d: o.emergency_incidents,
    incident_types: [...new Set(incidents.map((i) => i.type))],
    reminders_total: reminders.length,
    reminders_completed: reminders.filter((r) => r.state === 'completed').length,
    reminders_missed: reminders.filter((r) => r.state === 'missed').length,
    reminders_help: reminders.filter((r) => r.state === 'help_requested').length,
    reminders_snoozed: reminders.filter((r) => r.state === 'snoozed').length,
    reminder_completion_rate: reminders.length
      ? Math.round(reminders.filter((r) => r.state === 'completed').length / reminders.length * 100) : 0,
    incidents_new: incidents.length,
    incidents_resolved: incidents.filter((i) => i.status === '已解决').length,
    incidents_false_alarm: incidents.filter((i) => i.status === '误报').length,
    evidence_quotes: (o.emotions || [])
      .filter((e) => e.emotion_analysis_v2?.included_in_trend && e.evidence)
      .slice(0, 2).map((e) => e.evidence),
    data_quality: o.data_quality,
    algorithm_version: EMOTION_ALGORITHM_VERSION,
    template_version: WEEKLY_TEMPLATE_VERSION,
    top_keywords: topKeywords,
  };
}

function cacheSignature(store, elderId, facts, weekStart) {
  const events = store.getAnalyticsEvents({ userId: elderId, limit: 5000 });
  const latestEvent = events.reduce((max, event) => Math.max(max, event.updated_at || event.ts || 0), 0);
  const latestReminderVersion = store.listReminders(elderId)
    .reduce((sum, reminder) => sum + Number(reminder.version || 0), 0);
  return [elderId, weekStart, latestEvent, latestReminderVersion,
    EMOTION_ALGORITHM_VERSION, WEEKLY_TEMPLATE_VERSION].join(':');
}

/** 原项目端侧模板的等价兜底文案（LLM 不可用时保证周报仍有内容）。 */
export function templateReport(facts) {
  const parts = [
    `${facts.nickname || '老人'}近一周状态总体${facts.risk_level === '正常' ? '平稳' : '需要留意'}，` +
    `共进行 ${facts.week_conversations} 次有效交流（${facts.week_active_days} 天）。` +
    `当前数据质量为${facts.data_quality?.level || '不足'}，情绪变化仅作为家庭照护参考。`,
  ];
  if (facts.consecutive_negative_days >= 2) {
    parts.push(`已连续 ${facts.consecutive_negative_days} 天情绪偏低，建议多打电话或上门看看。`);
  }
  if (facts.emergency_incidents_30d > 0) {
    parts.push(`近 30 天出现过 ${facts.emergency_incidents_30d} 次紧急警报，务必保持联系畅通。`);
  }
  if (facts.pending_incidents > 0) {
    parts.push(`还有 ${facts.pending_incidents} 条警报待处理，请尽快在看板里确认。`);
  }
  if (facts.reminders_missed > 0 || facts.reminders_help > 0) {
    parts.push(`提醒方面有 ${facts.reminders_missed} 次超时未确认、${facts.reminders_help} 次主动求助，建议核对提醒时间是否合适。`);
  }
  if (facts.risk_level === '高风险') {
    parts.push('当前风险等级为高风险：请尽快电话联系老人，必要时上门陪伴，并考虑寻求专业心理支持。');
  }
  return parts.join('');
}

export const REPORT_SYSTEM = [
  '你是「胖墩儿」独居老人照护平台的周报撰写助手，读者是老人的家属。',
  '根据给出的确定性统计事实，写一段 150～300 字的中文周报。要求：',
  '1. 只依据事实措辞，不编造数字、病情或事件；不做医学诊断。',
  '2. 语气温和、具体、可执行，像一位细心的照护顾问在跟家人说话。',
  '3. 内容顺序：总体状态 → 情绪亮点或低落信号 → 警报与提醒情况 → 给家属的 1～2 条具体建议。',
  '4. 若风险等级为高风险或连续低落，明确建议尽快电话联系或上门陪伴，并提醒必要时寻求专业心理支持。',
  '5. 直接输出周报正文，不要标题、署名或markdown符号。',
].join('\n');

/**
 * 生成（或取缓存）周报。llm(messages, purpose) 与聊天管线同一适配器。
 * 返回 {elder_id, week_start, report_text, ai_generated, facts, generated_at}。
 */
export async function generateWeeklyReport(store, elderId, llm, { now = Date.now(), force = false } = {}) {
  const elder = store.getUserById(elderId);
  if (!elder) return { error: '老人账号不存在' };
  const { week_start } = weekStartOf(now);
  const facts = buildWeeklyFacts(store, elderId, now);
  const signature = cacheSignature(store, elderId, facts, week_start);
  const cached = store.getWeeklyReport(elderId, week_start);
  if (cached && !force && cached.cache_signature === signature) return cached;
  let reportText = '';
  let aiGenerated = false;
  try {
    const userPrompt = `以下是本周照护统计事实（JSON）：\n${JSON.stringify(facts, null, 1)}\n请据此撰写周报。`;
    const r = await llm([
      { role: 'system', content: REPORT_SYSTEM },
      { role: 'user', content: userPrompt },
    ], 'weekly-report', { maxTokens: 2048, timeoutMs: 60000 });
    const text = String(r?.reply || '').trim();
    if (text.length >= 40 && !looksIncomplete(text)) {
      reportText = text;
      aiGenerated = true;
    }
  } catch (e) {
    console.warn(`[胖墩儿] 周报 LLM 失败，回退模板: ${e.message}`);
  }
  if (!reportText) reportText = templateReport(facts);

  const record = {
    elder_id: Number(elderId), week_start,
    report_text: reportText, ai_generated: aiGenerated,
    facts, generated_at: now,
    cache_signature: signature,
    algorithm_version: EMOTION_ALGORITHM_VERSION,
    template_version: WEEKLY_TEMPLATE_VERSION,
  };
  store.saveWeeklyReport(record);
  return record;
}
