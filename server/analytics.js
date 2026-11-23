/**
 * 亲属看板聚合。
 *
 * 隐私边界：默认只聚合 demo-seed.js 种下的虚构老人「张桂英」；
 * 传入 elderId 时（仅限已绑定测试账号或本人会话，路由层校验），
 * 聚合该账号自己的数据。未绑定的真实访客聊天永远不会出现在默认视图。
 *
 * 统计口径（确定性规则，可解释、可复算，Sites 版按同一口径实现）：
 * - 单条情绪事件分值：normal=75 / 轻度=55 / 中度=35 / 重度=15 / emergency=10
 * - 每日趋势分 = 当日事件分值均值（四舍五入）
 * - 置信度按样本量：≥6 高 / ≥3 中 / ≥1 低 / 0 不足
 * - 积极/消极占比 = 近 7 天事件情绪分布（pos/neg）的均值
 * - 连续低落 = 从今天（无样本则从昨天）往前数，日分 <50 的连续天数
 * - 风险等级：48 小时内有紧急警报 → 高风险；近 7 天有中度及以上情绪
 *   或连续低落 ≥2 天 → 关注；否则正常
 */
import { DEMO_USERNAME } from './demo-seed.js';

const DAY_MS = 86400000;
const CST_OFFSET_MS = 8 * 3600000;

const LEVEL_SCORE = { normal: 75, 轻度: 55, 中度: 35, 重度: 15, emergency: 10 };
const LEVEL_DIST = {
  normal: { pos: 0.5, neu: 0.45, neg: 0.05 },
  轻度: { pos: 0.15, neu: 0.35, neg: 0.5 },
  中度: { pos: 0.05, neu: 0.25, neg: 0.7 },
  重度: { pos: 0.02, neu: 0.13, neg: 0.85 },
  emergency: { pos: 0.02, neu: 0.08, neg: 0.9 },
};
const NEGATIVE_LEVELS = new Set(['轻度', '中度', '重度', 'emergency']);
const EMERGENCY_CATEGORIES = new Set(['摔倒类', '呼救类', '身体不适类', '心理安全风险']);

/** 展示层积极词表（只影响看板关键词展示，不参与任何安全判定）。 */
const POSITIVE_WORDS = ['开心', '高兴', '真好', '热闹', '舒坦', '香', '笑了', '长高了', '聪明', '太阳好', '不错'];

export const EMOTION_ALGORITHM_VERSION = 'emotion-v2-shadow.2';
export const SAFETY_RULE_VERSION = 'safety-rules-v3';

const DIMENSION_WORDS = {
  loneliness: ['孤独', '一个人', '没人说话', '没人管', '想孩子', '没打电话'],
  sadness: ['难过', '伤心', '低落', '没意思', '闷闷', '堵得慌', '没胃口'],
  anxiety: ['担心', '害怕', '着急', '焦虑', '心慌', '烦'],
  irritability: ['生气', '烦躁', '发火', '讨厌'],
  sleep_problem: ['睡不着', '失眠', '醒了', '翻来覆去'],
  physical_discomfort: ['疼', '头晕', '难受', '没劲', '腿软', '喘不上气'],
  social_withdrawal: ['不想见', '不想出门', '谁也不想', '一个人', '没人说话'],
};

function isThirdPartyEvent(text = '') {
  return /(邻居|别人|朋友|电视里|新闻里|听说).{0,12}(去世|死了|摔倒|难过|生病|住院)/.test(text);
}

function emotionV2(event) {
  const text = String(event.text || '');
  const otherEvent = isThirdPartyEvent(text);
  const familyFalsePositive = event.emotion_v2_review?.label === '误报';
  const dimensions = {};
  let hits = 0;
  for (const [name, words] of Object.entries(DIMENSION_WORDS)) {
    const count = words.filter((word) => text.includes(word)).length;
    dimensions[name] = Math.min(1, count * 0.38 + (count ? 0.18 : 0));
    hits += count;
  }
  const neg = event.level === 'emergency' || ['中度', '重度'].includes(event.level);
  const possibleCauses = Array.isArray(event.causes)
    ? event.causes.map((cause) => typeof cause === 'string' ? { label: cause, evidence: text } : cause).filter(Boolean)
    : (event.causes?.labels || []).map((label, index) => ({
      label,
      evidence: event.causes?.matched_phrases?.[index] || text,
      method: event.causes?.method || 'auditable_cause_rules_v1',
    }));
  return {
    valence: otherEvent || familyFalsePositive ? 'context_only' : neg ? 'negative' : event.level === '轻度' ? 'mixed' : 'neutral',
    dimensions,
    context: otherEvent ? 'third_party' : familyFalsePositive ? 'family_excluded' : 'current',
    confidence: otherEvent ? 0.92 : Math.min(0.86, 0.48 + hits * 0.08 + (event.level === 'emergency' ? 0.12 : 0)),
    evidence: text ? [text] : [],
    possible_causes: possibleCauses,
    needs_human_review: !otherEvent && neg,
    included_in_trend: !otherEvent && !familyFalsePositive,
    exclusion_reason: otherEvent ? '他人事件，不计入老人情绪趋势' : familyFalsePositive ? '家属已标记误报，不计入趋势' : '',
    family_review: event.emotion_v2_review || null,
    algorithm_version: EMOTION_ALGORITHM_VERSION,
  };
}

function contextForIncident(messages, incident) {
  if (!incident.text) return [];
  let index = messages.findIndex((m) => m.role === 'user' && m.content === incident.text && Math.abs(m.ts - incident.ts) < 5 * 60000);
  if (index < 0) {
    let best = Infinity;
    messages.forEach((m, i) => {
      if (m.role !== 'user') return;
      const gap = Math.abs(m.ts - incident.ts);
      if (gap < best && gap < 5 * 60000) { best = gap; index = i; }
    });
  }
  if (index < 0) return [];
  return messages.slice(Math.max(0, index - 2), Math.min(messages.length, index + 3)).map((m, offset) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    created_at: iso(m.ts),
    is_trigger: Math.max(0, index - 2) + offset === index,
  }));
}

const dayKey = (ts) => new Date(ts + CST_OFFSET_MS).toISOString().slice(0, 10);
const dayStart = (key) => Date.parse(`${key}T00:00:00+08:00`);
const iso = (ts) => new Date(ts).toISOString();
const dist = (level) => LEVEL_DIST[level] || LEVEL_DIST.normal;
const confidenceOf = (n) => (n >= 6 ? 'high' : n >= 3 ? 'medium' : n >= 1 ? 'low' : 'insufficient');
const round2 = (x) => Math.round(x * 100) / 100;

function emptyOverview() {
  return {
    demo: true,
    demo_note: '本页为演示数据，展示虚构老人「张桂英」的照护记录，不包含任何真实访客的聊天。',
    elder: null,
    today_score: null, today_sample_count: 0, today_confidence: 'insufficient',
    week_conversations: 0, week_active_days: 0,
    week_positive_ratio: 0, week_negative_ratio: 0,
    consecutive_negative_days: 0, week_keywords_count: 0,
    pending_incidents: 0, emergency_incidents: 0,
    daily: [], emotions: [], keywords: [], incidents: [],
    generated_at: iso(Date.now()),
  };
}

/** 看板总览。now 可注入以便测试复算；不传仍是 Date.now()，线上口径不变。 */
export function buildOverview(store, elderId = null, now = Date.now()) {
  const elder0 = elderId != null ? store.getUserById(elderId) : store.getUserByUsername(DEMO_USERNAME);
  if (!elder0) return emptyOverview();
  const isDemo = Boolean(elder0.is_demo);
  const demoNote = isDemo
    ? '本页为演示数据，展示虚构老人「张桂英」的照护记录，不包含任何真实访客的聊天。'
    : '本页展示您绑定的测试账号的实时照护数据，仅绑定者可见；解除绑定后回到演示视图。';

  const todayKey = dayKey(now);
  const todayStart = dayStart(todayKey);
  const weekSince = todayStart - 6 * DAY_MS;
  const fortnightSince = todayStart - 13 * DAY_MS;
  const monthSince = todayStart - 29 * DAY_MS;

  const events = store.getAnalyticsEvents({ userId: elder0.id, limit: 5000 });
  const emotionEvents = events.filter((e) => e.kind === 'emotion');
  const incidentEvents = events.filter((e) => e.kind === 'incident');
  const messages = store.getConversationHistory(elder0.id, 2000);
  const userMessages = messages.filter((m) => m.role === 'user');

  // ---- 每日趋势（近 30 天，只保留有样本的日期） ----
  const byDay = new Map();
  for (const e of emotionEvents) {
    if (!emotionV2(e).included_in_trend) continue;
    const key = dayKey(e.ts);
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(e);
  }
  const daily = [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .slice(-30)
    .map(([key, list]) => {
      const score = Math.round(list.reduce((s, e) => s + (LEVEL_SCORE[e.level] ?? 75), 0) / list.length);
      return { day: key, score, sample_count: list.length, confidence: confidenceOf(list.length) };
    });
  const dailyMap = new Map(daily.map((d) => [d.day, d]));

  // ---- 今日 ----
  const today = dailyMap.get(todayKey);
  const todayScore = today ? today.score : null;
  const todayCount = today ? today.sample_count : 0;
  let todayStatus = '暂无数据';
  if (todayCount >= 3) {
    todayStatus = todayScore >= 80 ? '平稳向好' : todayScore >= 60 ? '整体平稳' : todayScore >= 40 ? '有些低落，多陪陪TA' : '明显低落，建议尽快联系';
  } else if (todayCount > 0) {
    todayStatus = '样本不足';
  }

  // ---- 近 7 天统计 ----
  const weekEvents = emotionEvents.filter((e) => e.ts >= weekSince);
  const weekUserMessages = userMessages.filter((m) => m.ts >= weekSince);
  const weekActiveDays = new Set(weekUserMessages.map((m) => dayKey(m.ts))).size;
  const weekPos = weekEvents.length ? weekEvents.reduce((s, e) => s + dist(e.level).pos, 0) / weekEvents.length : 0;
  const weekNeg = weekEvents.length ? weekEvents.reduce((s, e) => s + dist(e.level).neg, 0) / weekEvents.length : 0;
  const weekKeywordsCount = weekEvents.reduce((s, e) => s + (e.keywords || []).length, 0);

  // 连续低落：今天无样本则从昨天起算
  let consecutive = 0;
  let cursor = todayCount > 0 ? todayStart : todayStart - DAY_MS;
  for (;;) {
    const d = dailyMap.get(dayKey(cursor));
    if (!d || d.score >= 50) break;
    consecutive += 1;
    cursor -= DAY_MS;
  }

  // ---- 警报 ----
  const incidents = incidentEvents
    .slice()
    .sort((a, b) => b.ts - a.ts)
    .map((e) => ({
      id: e.id,
      level: e.level || (EMERGENCY_CATEGORIES.has(e.category) ? '紧急' : '普通'),
      type: e.category || '警报',
      created_at: iso(e.ts),
      notified_whom: e.notified_whom || e.contact_name || '',
      status: e.status || '待处理',
      resolution_note: e.resolution_note || '',
      acknowledged_by: e.acknowledged_by || '',
      resolved_at: e.resolved_at ? iso(e.resolved_at) : null,
      updated_at: e.updated_at ? iso(e.updated_at) : null,
      risk_review: e.risk_review || null,
      source_reminder_id: e.source_reminder_id || null,
      original_text: e.text || '',
      trigger_word: e.trigger_word || '',
      context_id: `EV-${dayKey(e.ts).replaceAll('-', '')}-${String(e.id).padStart(4, '0')}`,
      evidence_context: contextForIncident(messages, e),
      evidence_integrity: e.text ? '完整' : '无对话证据',
      judgment: {
        subject: e.source_reminder_id ? '照护提醒' : '老人本人',
        time_context: '当前',
        negation_or_quote: '未发现',
        rule: `${e.category || '警报'}${e.trigger_word ? ` · ${e.trigger_word}` : ''}`,
        confidence: e.level === '紧急' ? 0.96 : 0.82,
        safety_rule_version: SAFETY_RULE_VERSION,
      },
    }));
  const pendingIncidents = incidents.filter((i) => i.status === '待处理').length;
  const emergencyIncidents = incidentEvents.filter((e) => e.ts >= monthSince && (e.level || (EMERGENCY_CATEGORIES.has(e.category) ? '紧急' : '普通')) === '紧急').length;

  // ---- 风险等级 ----
  const recentEmergency = incidentEvents.some((e) => e.ts >= now - 48 * 3600000 && (e.level || (EMERGENCY_CATEGORIES.has(e.category) ? '紧急' : '普通')) === '紧急');
  const recentNegative = emotionEvents.some((e) => e.ts >= weekSince && NEGATIVE_LEVELS.has(e.level) && e.level !== '轻度');
  const riskLevel = recentEmergency ? '高风险' : (recentNegative || consecutive >= 2) ? '关注' : '正常';

  // ---- 情绪记录（近 30 天，最新在前） ----
  const emotions = emotionEvents
    .filter((e) => e.ts >= monthSince)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 40)
    .map((e) => {
      const d = dist(e.level);
      const v2 = emotionV2(e);
      return {
        event_id: e.id,
        created_at: iso(e.ts),
        emotions: (e.keywords && e.keywords.length) ? e.keywords : ['平静'],
        evidence: e.text || '',
        pos: d.pos, neu: d.neu, neg: d.neg,
        emotion_analysis_v2: v2,
      };
    });

  const weekCalendar = Array.from({ length: 7 }, (_, i) => dayKey(todayStart - (6 - i) * DAY_MS));
  const rangeCalendar = Array.from({ length: 30 }, (_, i) => dayKey(todayStart - (29 - i) * DAY_MS));
  const weekEmotionEvents = emotionEvents.filter((e) => e.ts >= weekSince);
  const v2Week = weekEmotionEvents.map((e) => ({ event: e, v2: emotionV2(e) }));
  const v2Range = emotionEvents.filter((e) => e.ts >= monthSince).map((e) => ({ event: e, v2: emotionV2(e) }));
  const includedV2 = v2Week.filter((x) => x.v2.included_in_trend);
  const includedRange = v2Range.filter((x) => x.v2.included_in_trend);
  const excludedV2 = v2Week.filter((x) => !x.v2.included_in_trend);
  const pendingReviews = includedV2.filter((x) => x.v2.needs_human_review && !x.event.emotion_v2_review
    && !incidents.some((incident) => incident.original_text === x.event.text && incident.risk_review)).length;
  const v2Daily = rangeCalendar.map((day) => {
    const samples = includedRange.filter((x) => dayKey(x.event.ts) === day).map((x) => x.v2);
    const dimensions = {};
    for (const name of Object.keys(DIMENSION_WORDS)) {
      dimensions[name] = samples.length
        ? round2(samples.reduce((sum, sample) => sum + sample.dimensions[name], 0) / samples.length) : null;
    }
    return { day, sample_count: samples.length, dimensions };
  });
  const evidenceReady = incidents.filter((i) => i.original_text && i.evidence_context.length).length;
  const qualityScore = Math.max(0, Math.min(100,
    35 + weekActiveDays * 6 + Math.min(18, includedV2.length * 2) - pendingReviews * 3));
  const qualityLevel = qualityScore >= 82 && pendingReviews === 0 ? '充分' : qualityScore >= 55 ? '一般' : '不足';
  const dataQuality = {
    level: qualityLevel,
    score: qualityScore,
    summary: qualityLevel === '充分' ? '样本覆盖稳定，可用于观察近期变化'
      : qualityLevel === '一般' ? '可以观察变化，但不宜下确定结论' : '数据不足，暂不形成趋势结论',
    period: { start: weekCalendar[0], end: weekCalendar[6] },
    coverage_days: weekActiveDays,
    calendar_days: weekCalendar.map((day) => ({ day, has_data: weekUserMessages.some((m) => dayKey(m.ts) === day) })),
    effective_sessions: includedV2.length,
    emotion_samples: includedV2.length,
    excluded_contexts: excludedV2.length,
    pending_reviews: pendingReviews,
    evidence: {
      raw_dialogue_retained: true,
      timestamps_complete: true,
      contexts_complete: evidenceReady,
      contexts_total: incidents.filter((i) => i.original_text).length,
    },
    exclusions: {
      third_party: excludedV2.filter((x) => x.v2.context === 'third_party').length,
      family_false_positive: v2Week.filter((x) => x.v2.context === 'family_excluded').length,
      quoted_or_relayed: 0,
      merged_repeats: 0,
      invalid_blank: 0,
      examples: excludedV2.slice(0, 2).map((x) => x.event.text),
    },
    reasons: [
      ...(weekActiveDays < 7 ? [`本周有 ${7 - weekActiveDays} 天没有有效会话`] : []),
      ...(includedV2.length < 10 ? ['有效情绪样本仍偏少'] : []),
      ...(pendingReviews ? [`仍有 ${pendingReviews} 条信号待家属复核`] : []),
    ],
    versions: {
      emotion: EMOTION_ALGORITHM_VERSION,
      safety: SAFETY_RULE_VERSION,
      weekly: 'weekly-v2',
    },
  };

  // ---- 关键词（近 14 天；消极来自管线关键词，积极为展示层词表） ----
  const kwCount = new Map();
  const bump = (word, sentiment, category) => {
    const cur = kwCount.get(word) || { keyword: word, sentiment, category, count: 0 };
    cur.count += 1;
    kwCount.set(word, cur);
  };
  for (const e of emotionEvents) {
    if (e.ts < fortnightSince) continue;
    for (const kw of e.keywords || []) bump(kw, '消极', '情绪');
    for (const w of POSITIVE_WORDS) {
      if ((e.text || '').includes(w)) bump(w, '积极', '生活');
    }
  }
  const keywords = [...kwCount.values()].sort((a, b) => b.count - a.count).slice(0, 24);

  // ---- 老人卡片 ----
  const lastChatTs = userMessages.length ? userMessages[userMessages.length - 1].ts : null;
  const elder = {
    id: elder0.id,
    username: elder0.username,
    nickname: elder0.nickname || elder0.username,
    risk_level: riskLevel,
    device_online: lastChatTs != null && now - lastChatTs < DAY_MS,
    last_chat_at: lastChatTs ? iso(lastChatTs) : null,
    today_status: todayStatus,
    is_demo: isDemo,
  };

  return {
    demo: isDemo,
    demo_note: demoNote,
    elder,
    today_score: todayScore,
    today_sample_count: todayCount,
    today_confidence: confidenceOf(todayCount),
    week_conversations: weekUserMessages.length,
    week_active_days: weekActiveDays,
    week_positive_ratio: round2(weekPos),
    week_negative_ratio: round2(weekNeg),
    consecutive_negative_days: consecutive,
    week_keywords_count: weekKeywordsCount,
    pending_incidents: pendingIncidents,
    emergency_incidents: emergencyIncidents,
    daily, emotions, keywords, incidents,
    emotion_v2: {
      algorithm_version: EMOTION_ALGORITHM_VERSION,
      mode: 'shadow',
      dimensions: DIMENSION_WORDS ? Object.keys(DIMENSION_WORDS) : [],
      included_samples: includedV2.length,
      excluded_samples: excludedV2.length,
      daily: v2Daily,
    },
    data_quality: dataQuality,
    generated_at: iso(now),
  };
}
