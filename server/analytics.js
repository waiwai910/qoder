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

export function buildOverview(store, elderId = null) {
  const elder0 = elderId != null ? store.getUserById(elderId) : store.getUserByUsername(DEMO_USERNAME);
  if (!elder0) return emptyOverview();
  const isDemo = Boolean(elder0.is_demo);
  const demoNote = isDemo
    ? '本页为演示数据，展示虚构老人「张桂英」的照护记录，不包含任何真实访客的聊天。'
    : '本页展示您绑定的测试账号的实时照护数据，仅绑定者可见；解除绑定后回到演示视图。';

  const now = Date.now();
  const todayKey = dayKey(now);
  const todayStart = dayStart(todayKey);
  const weekSince = todayStart - 6 * DAY_MS;
  const fortnightSince = todayStart - 13 * DAY_MS;

  const events = store.getAnalyticsEvents({ userId: elder0.id, limit: 5000 });
  const emotionEvents = events.filter((e) => e.kind === 'emotion');
  const incidentEvents = events.filter((e) => e.kind === 'incident');
  const messages = store.getConversationHistory(elder0.id, 2000);
  const userMessages = messages.filter((m) => m.role === 'user');

  // ---- 每日趋势（近 30 天，只保留有样本的日期） ----
  const byDay = new Map();
  for (const e of emotionEvents) {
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
    }));
  const monthSince = todayStart - 29 * DAY_MS;
  const pendingIncidents = incidents.filter((i) => i.status === '待处理').length;
  const emergencyIncidents = incidentEvents.filter((e) => e.ts >= monthSince && (e.level || (EMERGENCY_CATEGORIES.has(e.category) ? '紧急' : '普通')) === '紧急').length;

  // ---- 风险等级 ----
  const recentEmergency = incidentEvents.some((e) => e.ts >= now - 48 * 3600000 && (e.level || (EMERGENCY_CATEGORIES.has(e.category) ? '紧急' : '普通')) === '紧急');
  const recentNegative = emotionEvents.some((e) => e.ts >= weekSince && NEGATIVE_LEVELS.has(e.level) && e.level !== '轻度');
  const riskLevel = recentEmergency ? '高风险' : (recentNegative || consecutive >= 2) ? '关注' : '正常';

  // ---- 情绪记录（近 14 天，最新在前） ----
  const emotions = emotionEvents
    .filter((e) => e.ts >= fortnightSince)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 40)
    .map((e) => {
      const d = dist(e.level);
      return {
        created_at: iso(e.ts),
        emotions: (e.keywords && e.keywords.length) ? e.keywords : ['平静'],
        evidence: e.text || '',
        pos: d.pos, neu: d.neu, neg: d.neg,
      };
    });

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
    generated_at: iso(now),
  };
}