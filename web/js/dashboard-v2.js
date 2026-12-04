const host = location.hostname;
const apiBase = (host === 'localhost' || host === '127.0.0.1') ? `http://${host}:${location.port || 8765}` : '';
const FAMILY_KEY = 'pangduner_family_user';
const BIND_KEY = 'pangduner_family_bind';
const DIMENSION_LABELS = { loneliness: '孤独感', sadness: '低落', anxiety: '焦虑', irritability: '烦躁', sleep_problem: '睡眠', physical_discomfort: '身体不适', social_withdrawal: '社交退缩' };
const STATE_LABELS = { scheduled: '未开始', triggered: '待确认', completed: '已完成', snoozed: '稍后', help_requested: '已求助', missed: '超时', cancelled: '已取消', paused: '已暂停', ended: '已结束' };
const KIND_LABELS = { medication: '用药提醒', activity: '日常活动', appointment: '健康安排', family_call: '沟通陪伴', general: '一般提醒' };
const REPEAT_LABELS = { once: '只这一次', '3d': '连续 3 天', '7d': '连续 7 天', '14d': '连续 14 天', always: '一直提醒' };

const state = { token: '', bind: readBind(), overview: null, reminders: [], weekly: null, page: 'overview', eventFilter: 'all', careFilter: 'today', dimension: 'loneliness', trendPeriod: 14, dimensionTouched: false, noteCtx: null, reminderEditing: null };
const $ = (id) => document.getElementById(id);
const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const pct = (value) => `${Math.round(Number(value || 0) * 100)}%`;
const shortDay = (value) => String(value || '').slice(5).replace('-', '/');
const todayKey = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);

function fmtTime(value, withDate = true) {
  if (!value) return '时间未知';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${withDate ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` : ''}${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
/** 相对日期：事件卡显示「今天 / 昨天 / N 天前」，绝对时间放 title，避免旧事件在「今日」标题下显得陈旧。 */
function relativeDay(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const today = todayKey();
  const day = new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
  if (day === today) return '今天';
  const diff = Math.round((Date.parse(today + 'T00:00:00+08:00') - Date.parse(day + 'T00:00:00+08:00')) / 86400000);
  if (diff === 1) return '昨天';
  if (diff > 1) return `${diff} 天前`;
  return day;
}
function readBind() { try { const value = JSON.parse(localStorage.getItem(BIND_KEY) || 'null'); return value?.token && value?.elder ? value : null; } catch { return null; } }
function writeBind(value) { state.bind = value; try { value ? localStorage.setItem(BIND_KEY, JSON.stringify(value)) : localStorage.removeItem(BIND_KEY); } catch {} renderBind(); }
function authToken() { return state.bind?.token || state.token; }
function familyUsername() { try { const current = JSON.parse(localStorage.getItem(FAMILY_KEY) || 'null'); if (current?.username) return current.username; } catch {} const username = `亲属访客${Math.random().toString(36).slice(2, 8)}`; try { localStorage.setItem(FAMILY_KEY, JSON.stringify({ username })); } catch {} return username; }

async function ensureSession() {
  const username = familyUsername();
  const response = await fetch(`${apiBase}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, nickname: username, device_id: `family-${username}` }) });
  if (!response.ok) throw new Error(`登录失败 ${response.status}`);
  state.token = (await response.json()).session_token;
}
async function api(path, options = {}, retried = false) {
  const response = await fetch(apiBase + path, { ...options, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken()}`, ...(options.headers || {}) } });
  if (response.status === 401 && state.bind && !retried) { writeBind(null); await ensureSession(); toast('绑定已失效，已回到演示视图', 'bad'); return api(path, options, true); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || `${path} → ${response.status}`);
  return data;
}
let toastTimer;
function toast(message, kind = '') { const el = $('toast'); el.textContent = message; el.className = `show ${kind}`; clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.className = ''; }, 2800); }
function showError(message = '') { $('err').hidden = !message; $('err').textContent = message ? `无法完成：${message}` : ''; }

function navigate(page) {
  state.page = page;
  document.querySelectorAll('.page').forEach((el) => el.classList.toggle('active', el.dataset.page === page));
  document.querySelectorAll('[data-nav]').forEach((el) => el.classList.toggle('active', el.dataset.nav === page));
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (page === 'weekly' && !state.weekly) loadWeekly(false);
}
function openDetail(type, payload = null) {
  const page = $('detailPage');
  if (type === 'quality') renderQualityDetail();
  if (type === 'care') renderCareDetail();
  if (type === 'event') renderEventDetail(payload);
  page.classList.add('open'); page.setAttribute('aria-hidden', 'false'); document.body.style.overflow = 'hidden';
}
function closeDetail() { $('detailPage').classList.remove('open'); $('detailPage').setAttribute('aria-hidden', 'true'); document.body.style.overflow = ''; }
function badge(text, kind = 'neutral') { return `<span class="badge ${kind}">${esc(text)}</span>`; }

function renderBind() {
  $('bindArea').innerHTML = state.bind
    ? `<span class="bind-chip">已绑定 ${esc(state.bind.elder.nickname || state.bind.elder.username)} <button type="button" id="unbindBtn">解除</button></span>`
    : '<button class="bind-btn" type="button" id="openBindBtn">绑定老人</button>';
  $('openBindBtn')?.addEventListener('click', () => openModal('bindModal'));
  $('unbindBtn')?.addEventListener('click', revokeBind);
}
function openModal(id) { $(id).classList.remove('hidden'); }
function closeModal(id) { $(id).classList.add('hidden'); }
async function submitBind() {
  const phone = $('bindPhone').value.trim(), code = $('bindCode').value.trim();
  if (!/^1\d{10}$/.test(phone)) { $('bindErr').textContent = '请输入 11 位手机号'; return; }
  if (!/^\d{6}$/.test(code)) { $('bindErr').textContent = '绑定码应为 6 位数字'; return; }
  $('bindOk').disabled = true; $('bindErr').textContent = '';
  try {
    const response = await fetch(`${apiBase}/api/bind/redeem`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, code, nickname: $('bindNick').value.trim(), relation: $('bindRel').value }) });
    const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data.detail || '绑定失败');
    writeBind({ token: data.token, elder: data.elder, relative: data.relative }); closeModal('bindModal'); state.weekly = null; await loadAll(); toast('绑定成功', 'good');
  } catch (error) { $('bindErr').textContent = error.message; } finally { $('bindOk').disabled = false; }
}
async function revokeBind() { if (!confirm('解除绑定后将回到演示视图，确定继续吗？')) return; try { await api('/api/bind/revoke', { method: 'POST', body: '{}' }); } catch {} writeBind(null); state.weekly = null; await loadAll(); toast('已解除绑定'); }

function renderHeader() {
  const overview = state.overview, elder = overview.elder || {};
  document.querySelectorAll('[data-elder-label]').forEach((el) => { el.textContent = `${elder.nickname || '老人'}⌄`; });
  $('elderPicker').textContent = `${elder.nickname || '老人'}⌄`;
  $('demoBanner').classList.toggle('bound', !overview.demo); $('demoNote').textContent = overview.demo_note || '';
  const pending = (overview.incidents || []).filter((item) => ['待处理', '已确认'].includes(item.status)).length;
  $('navEventCount').hidden = pending === 0; $('navEventCount').textContent = String(pending);
}

function renderOverview() {
  const overview = state.overview, incidents = overview.incidents || [], reminders = state.reminders;
  const openIncidents = incidents.filter((item) => ['待处理', '已确认'].includes(item.status));
  const urgent = openIncidents.find((item) => item.level === '紧急') || openIncidents[0];
  $('overviewGreeting').textContent = `${overview.elder.nickname}近 14 天的照护信息已按紧急程度整理。`;
  $('overviewHero').innerHTML = urgent ? `<section class="hero-alert"><div class="hero-icon">!</div><div><p class="eyebrow">${urgent.level === '紧急' ? '需要立即关注' : '需要处理'}</p><h2>${esc(urgent.type)}</h2><p>“${esc(urgent.original_text || urgent.resolution_note || '有一条事件等待处理')}” · <span title="${fmtTime(urgent.created_at)}">${relativeDay(urgent.created_at)} ${fmtTime(urgent.created_at, false)}</span></p></div><div class="hero-actions"><button class="danger-btn" data-action="contact">立即联系</button><button class="secondary-btn" data-event-id="${urgent.id}">查看证据</button></div></section>`
    : '<section class="hero-alert safe"><div class="hero-icon">✓</div><div><p class="eyebrow">当前状态</p><h2>暂无未处理紧急事件</h2><p>提醒和趋势仍会持续更新，家属可按计划陪伴。</p></div><div class="hero-actions"><button class="secondary-btn" data-nav="events">查看记录</button></div></section>';
  const todayReminders = reminders.filter(reminderActiveToday);
  const done = todayReminders.filter((item) => item.state === 'completed').length;
  $('overviewMetrics').innerHTML = metric('待处理事件', openIncidents.length, 'red', '明确接手后才算闭环') + metric('今日提醒', todayReminders.length, '', `已完成 ${done}`) + metric('有效会话', overview.week_conversations || 0, 'teal', '滚动近 7 个日历日') + metric('数据质量', overview.data_quality?.level || '不足', 'amber', `${overview.data_quality?.score || 0} 分`);
  $('overviewCare').innerHTML = reminders.length ? reminders.slice().sort((a, b) => String(a.time).localeCompare(String(b.time))).slice(0, 4).map(reminderMini).join('') : empty('还没有照护提醒');
  $('overviewEvents').innerHTML = incidents.length ? incidents.slice(0, 3).map(eventMini).join('') : empty('暂无事件');
  renderOverviewTrend(); renderOverviewQuality();
}
function metric(label, value, kind, hint) { return `<article class="metric-card ${kind}"><small>${esc(label)}</small><strong>${esc(value)}</strong><span>${esc(hint)}</span></article>`; }
function reminderMini(item) { const status = displayReminderState(item); const kind = ['completed'].includes(status) ? 'good' : ['triggered', 'snoozed'].includes(status) ? 'warn' : 'neutral'; return `<div class="care-mini"><span class="time-pill">${esc(item.time)}</span><div class="body"><strong>${esc(item.title)}</strong><p>${esc(KIND_LABELS[item.kind] || '照护提醒')} · ${esc(item.created_by === 'elder' ? '老人设置' : '家属设置')}</p></div>${badge(STATE_LABELS[status] || status, kind)}</div>`; }
function eventMini(item) { const kind = item.level === '紧急' ? 'bad' : ['待处理', '已确认'].includes(item.status) ? 'warn' : 'good'; return `<button class="event-mini" type="button" data-event-id="${item.id}" style="width:100%;border:0;background:transparent;text-align:left"><div class="body"><strong>${esc(item.type)}</strong><p>${esc(item.original_text || item.resolution_note || '事件记录')} · ${fmtTime(item.created_at)}</p></div>${badge(item.status, kind)}</button>`; }
function renderOverviewTrend() { const rows = (state.overview.emotion_v2?.daily || []).slice(-7), dimension = strongestDimension(rows); const values = rows.map((day) => day.dimensions[dimension]); $('overviewTrend').innerHTML = `<div class="mini-chart">${lineSvg(values, 420, 138, false)}</div><div class="insight-callout"><strong>${esc(DIMENSION_LABELS[dimension])}：</strong>${esc(trendSummary(dimension, rows))}</div>`; }
function renderOverviewQuality() { const quality = state.overview.data_quality || {}; $('overviewQuality').innerHTML = `<div class="quality-ring" style="--p:${quality.score || 0}%"><strong>${quality.score || 0}</strong></div><div class="quality-summary"><h3>${esc(quality.level || '不足')}</h3><p>${esc(quality.summary || '当前数据不足')}</p></div>`; }

function buildEvents() {
  const incidents = (state.overview.incidents || []).map((item) => ({ ...item, eventKind: item.source_reminder_id ? 'reminder' : 'urgent', title: item.type, quote: item.original_text || item.resolution_note || '提醒事件' }));
  const incidentTexts = new Set(incidents.map((item) => item.original_text));
  const emotions = (state.overview.emotions || []).filter((item) => {
    const v2 = item.emotion_analysis_v2;
    const meaningful = v2?.needs_human_review || v2?.included_in_trend === false || Object.values(v2?.dimensions || {}).some((value) => value >= .35);
    return item.evidence && !incidentTexts.has(item.evidence) && meaningful;
  }).map((item) => ({ ...item, id: `emotion-${item.event_id}`, source_event_id: item.event_id, eventKind: item.emotion_analysis_v2?.included_in_trend ? 'emotion' : 'excluded', title: item.emotion_analysis_v2?.included_in_trend ? '情绪信号' : '已排除 · 他人事件', quote: item.evidence, created_at: item.created_at, status: item.emotion_analysis_v2?.family_review ? `已复核·${item.emotion_analysis_v2.family_review.label}` : item.emotion_analysis_v2?.needs_human_review ? '待复核' : '已分类' }));
  return [...incidents, ...emotions].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}
function renderEvents() {
  const events = buildEvents(), pending = events.filter((item) => item.status === '待处理').length, reviews = events.filter((item) => item.status === '待复核').length, closed = events.filter((item) => ['已解决', '误报'].includes(item.status)).length;
  $('eventSummary').innerHTML = statusItem('待处理', pending) + statusItem('待复核', reviews) + statusItem('已闭环', closed);
  const filtered = events.filter((item) => state.eventFilter === 'all' || item.eventKind === state.eventFilter);
  $('eventList').innerHTML = filtered.length ? filtered.map(eventCard).join('') : empty('当前筛选下没有事件');
}
function statusItem(label, value) { return `<div class="status-item"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`; }
function eventCard(item) {
  const urgent = item.level === '紧急', excluded = item.eventKind === 'excluded', review = item.status === '待复核';
  const cls = urgent ? 'urgent' : excluded ? 'excluded' : review ? 'review' : item.status === '已解决' ? 'good' : '';
  const typeBadge = excluded ? badge('不进入趋势', 'neutral') : urgent ? badge(item.status || '待处理', 'bad') : review ? badge('待复核', 'warn') : badge(item.status || '已分类', 'good');
  const v2 = item.emotion_analysis_v2;
  const meta = excluded ? v2?.exclusion_reason : v2 ? `${DIMENSION_LABELS.loneliness} ${pct(v2.dimensions.loneliness)} · 置信度 ${pct(v2.confidence)}` : `${item.judgment?.subject || '事件'} · 置信度 ${pct(item.judgment?.confidence)}`;
  return `<article class="event-card ${cls}" data-event-key="${esc(item.id)}"><div class="event-card-head"><strong>${esc(item.title)}</strong>${typeBadge}<time>${fmtTime(item.created_at)}</time></div><div class="event-quote">“${esc(item.quote)}”</div><div class="event-meta"><span>${esc(meta || '原话已保留')}</span>${excluded ? badge('原话已保留', 'neutral') : ''}</div><div class="event-card-actions">${urgent ? '<button class="danger-btn" data-action="contact">立即联系</button>' : ''}<button class="secondary-btn" data-event-key="${esc(item.id)}">${excluded ? '查看判断依据' : '查看证据'}</button></div></article>`;
}

function reminderActiveToday(item) {
  const key = todayKey(), from = item.effective_from || key, until = item.effective_until || null;
  return item.enabled !== false && key >= from && (!until || key <= until);
}
function reminderStatusKind(status) { return status === 'completed' ? 'good' : ['missed', 'help_requested'].includes(status) ? 'bad' : ['triggered', 'snoozed'].includes(status) ? 'warn' : 'neutral'; }
function renderCarePage() {
  const all = state.reminders.slice().sort((a, b) => String(a.time).localeCompare(String(b.time)));
  const today = all.filter(reminderActiveToday), completed = today.filter((item) => item.state === 'completed').length;
  const attentionPriority = { help_requested: 0, missed: 1, triggered: 2, snoozed: 3 };
  const attention = today.filter((item) => item.state in attentionPriority).sort((a, b) => attentionPriority[a.state] - attentionPriority[b.state]);
  $('careSummary').innerHTML = `<article class="care-summary-card"><small>今日计划</small><strong>${today.length}</strong><span>最多 12 项</span></article><article class="care-summary-card good"><small>已完成</small><strong>${completed}</strong><span>${today.length ? Math.round(completed / today.length * 100) : 0}% 完成</span></article><article class="care-summary-card warn"><small>待确认</small><strong>${today.filter((item) => ['triggered', 'snoozed'].includes(item.state)).length}</strong><span>到点后等待老人回应</span></article><article class="care-summary-card bad"><small>需要关注</small><strong>${today.filter((item) => ['help_requested', 'missed'].includes(item.state)).length}</strong><span>求助或超时</span></article>`;
  renderCareAttention(attention[0]);
  const filtered = state.careFilter === 'today' ? today : state.careFilter === 'paused' ? all.filter((item) => displayReminderState(item) === 'paused') : all;
  $('careListEyebrow').textContent = state.careFilter === 'today' ? '今天的安排' : state.careFilter === 'paused' ? '暂不触发' : '全部提醒计划';
  $('careListTitle').textContent = state.careFilter === 'paused' ? '已暂停提醒' : '提醒时间线';
  $('careListCount').textContent = `${filtered.length} 项`;
  $('carePlanList').innerHTML = filtered.length ? filtered.map(carePlanRow).join('') : empty(state.careFilter === 'paused' ? '没有已暂停的提醒' : '当前没有提醒，家属可以新建一项');
  document.querySelectorAll('[data-care-filter]').forEach((button) => button.classList.toggle('active', button.dataset.careFilter === state.careFilter));
}
function renderCareAttention(item) {
  if (!item) { $('careAttention').innerHTML = '<section class="care-attention safe"><span class="care-attention-icon">✓</span><div><p class="eyebrow">当前状态</p><h2>暂无需要立即处理的提醒</h2><p>照护计划会持续同步，老人确认、稍后、求助或超时都会更新。</p></div><button class="secondary-btn" type="button" data-nav="events">查看记录</button></section>'; return; }
  const status = item.state, urgent = ['help_requested', 'missed'].includes(status);
  const title = status === 'help_requested' ? '老人请求帮助' : status === 'missed' ? '提醒已超时未确认' : status === 'snoozed' ? '老人选择了稍后提醒' : '提醒正在等待确认';
  const hint = status === 'help_requested' ? '建议立即联系老人，并明确一位家属接手。' : status === 'missed' ? '建议先电话确认情况，处理记录会进入事件闭环。' : '暂时无需判断完成，继续等待老人端反馈。';
  $('careAttention').innerHTML = `<section class="care-attention ${urgent ? 'urgent' : 'waiting'}"><span class="care-attention-icon">${urgent ? '!' : '⌛'}</span><div><p class="eyebrow">${urgent ? '需要家属关注' : '正在执行'}</p><h2>${esc(title)} · ${esc(item.title)}</h2><p>${esc(item.time)} · ${esc(hint)}</p></div><div class="care-attention-actions">${urgent ? '<button class="danger-btn" type="button" data-action="contact">联系老人</button>' : ''}<button class="secondary-btn" type="button" data-nav="events">查看事件</button></div></section>`;
}
function carePlanRow(item) {
  const status = displayReminderState(item), kind = reminderStatusKind(status), editable = ['scheduled', 'triggered', 'snoozed', 'completed'].includes(item.state);
  return `<article class="care-plan-item ${kind}"><time>${esc(item.time)}</time><span class="care-plan-dot"></span><div class="care-plan-body"><div class="care-plan-title"><strong>${esc(item.title)}</strong>${item.important ? badge('重要', 'warn') : ''}</div><p>${esc(KIND_LABELS[item.kind] || '照护提醒')} · ${item.created_by === 'elder' ? '老人设置' : '家属设置'} · ${esc(REPEAT_LABELS[item.repeat] || '一直提醒')}</p>${editable ? `<div class="care-plan-actions"><button class="secondary-btn" type="button" data-reminder-edit="${esc(item.id)}">调整时间</button>${item.enabled === false ? `<button class="secondary-btn" type="button" data-reminder-pause="${esc(item.id)}" data-enabled="true">恢复</button>` : `<button class="secondary-btn" type="button" data-reminder-pause="${esc(item.id)}" data-enabled="false">暂停</button>`}</div>` : '<div class="care-plan-result">当日结果已记录，重复提醒将在下一生效日自动重置。</div>'}</div>${badge(STATE_LABELS[status] || status, kind)}</article>`;
}

function renderTrend() {
  const rows = selectedTrendRows();
  if (!state.dimensionTouched) state.dimension = strongestDimension(rows);
  const quality = state.overview.data_quality || {}, stats = dimensionStats(rows, state.dimension), values = rows.map((row) => row.dimensions[state.dimension]);
  $('trendQuality').textContent = `样本${quality.level || '不足'} · 查看详情`;
  document.querySelectorAll('[data-period]').forEach((button) => button.classList.toggle('active', Number(button.dataset.period) === state.trendPeriod));
  $('dimensionTabs').innerHTML = Object.entries(DIMENSION_LABELS).map(([key, label]) => {
    const item = dimensionStats(rows, key), level = signalLevel(item.recent);
    return `<button class="emotion-selector ${key === state.dimension ? 'active' : ''}" data-dimension="${key}" aria-pressed="${key === state.dimension}"><span>${esc(label)}</span><strong>${item.validCount ? esc(level.label) : '暂无数据'}</strong><small>${item.validCount ? `${Math.round(item.recent * 100)}%` : '—'}</small></button>`;
  }).join('');
  renderTrendOverview(rows, stats, quality);
  const enough = stats.validCount >= 4, currentText = stats.current == null ? '—' : `${Math.round(stats.current * 100)}%`, baselineText = stats.baseline == null ? '—' : `${Math.round(stats.baseline * 100)}%`, deltaText = stats.delta == null ? '—' : `${stats.delta > 0 ? '+' : ''}${Math.round(stats.delta * 100)}%`;
  $('trendChart').innerHTML = `<div class="panel-head trend-chart-head"><div><p class="eyebrow">${esc(DIMENSION_LABELS[state.dimension])}</p><h2>${esc(DIMENSION_LABELS[state.dimension])}变化曲线</h2><p>${esc(stats.validCount ? signalLevel(stats.recent).description : '本期还没有足够的有效会话')}</p></div>${badge(enough ? '可参考' : '数据不足', enough ? 'good' : 'warn')}</div><div class="trend-metrics"><div class="trend-metric"><small>最近一次</small><strong>${currentText}</strong><span>${stats.current == null ? '无样本' : signalLevel(stats.current).label}</span></div><div class="trend-metric"><small>个人基线</small><strong>${baselineText}</strong><span>仅比较本人</span></div><div class="trend-metric"><small>近 3 次变化</small><strong class="${stats.delta > .08 ? 'metric-up' : stats.delta < -.08 ? 'metric-down' : ''}">${deltaText}</strong><span>相对个人基线</span></div><div class="trend-metric"><small>有效数据</small><strong>${stats.validCount}/${rows.length}</strong><span>有样本天数</span></div></div>${stats.validCount ? lineSvg(values, 760, 260, true, rows.map((row) => shortDay(row.day)), stats.baseline) : '<div class="trend-empty"><span>⌁</span><strong>本期暂无可绘制的数据</strong><p>继续自然交流后，这里会按会话展示变化。</p></div>'}<div class="legend"><span><i></i>每日会话聚合</span><span><i class="base"></i>个人近期基线</span></div><div class="insight-callout">按会话聚合，不把连续多句话重复计数；“0%”表示本期未识别到该信号，不代表医学意义上的绝对没有。</div>`;
  renderTrendInsights(rows, stats);
}
function selectedTrendRows() { return (state.overview.emotion_v2?.daily || []).slice(-state.trendPeriod); }
function dimensionStats(rows, dimension) {
  const valid = rows.map((row) => row.dimensions?.[dimension]).filter((value) => value != null), recentValues = valid.slice(-3), baselineValues = valid.length >= 6 ? valid.slice(0, -3) : valid;
  const average = (items) => items.length ? items.reduce((sum, value) => sum + value, 0) / items.length : null;
  const baseline = average(baselineValues), recent = average(recentValues);
  return { validCount: valid.length, current: valid.length ? valid.at(-1) : null, baseline, recent, delta: baseline == null || recent == null ? null : recent - baseline };
}
function strongestDimension(rows) { return Object.keys(DIMENSION_LABELS).map((key) => { const stats = dimensionStats(rows, key); return { key, value: Math.max(stats.recent ?? 0, Math.abs(stats.delta ?? 0)) }; }).sort((a, b) => b.value - a.value)[0]?.key || 'loneliness'; }
function signalLevel(value) {
  if (value == null) return { label: '数据不足', description: '还不能形成可靠的变化判断' };
  if (value >= .65) return { label: '明显', description: '本期出现较明显信号，建议优先查看原话' };
  if (value >= .35) return { label: '需留意', description: '本期出现可关注信号，建议结合生活情况判断' };
  if (value > 0) return { label: '轻微信号', description: '本期仅出现轻微信号，可继续观察' };
  return { label: '无明显信号', description: '本期未识别到明显信号' };
}
function renderTrendOverview(rows, stats, quality) {
  let tone = 'stable', icon = '✓', title = `${DIMENSION_LABELS[state.dimension]}整体平稳`, action = '保持当前陪伴节奏，继续自然交流。';
  if (stats.validCount < 3) { tone = 'insufficient'; icon = '…'; title = '数据不足，暂不下结论'; action = '继续积累自然会话，不需要刻意询问或诱导。'; }
  else if (stats.delta > .08) { tone = 'attention'; icon = '↑'; title = `${DIMENSION_LABELS[state.dimension]}较个人基线上升`; action = '建议今天主动联系一次，并先查看下方原话证据。'; }
  else if (stats.delta < -.08) { tone = 'improving'; icon = '↓'; title = `${DIMENSION_LABELS[state.dimension]}较个人基线缓解`; action = '可以延续近期有效的陪伴或生活安排。'; }
  else if (stats.recent === 0) title = '本期未发现明显情绪压力信号';
  $('trendOverview').className = `trend-overview-card ${tone}`;
  $('trendOverview').innerHTML = `<div class="trend-overview-icon">${icon}</div><div class="trend-overview-main"><p>本期最值得看的变化</p><h2>${esc(title)}</h2><span>${esc(trendSummary(state.dimension, rows))}</span></div><div class="trend-overview-side"><small>建议家属</small><strong>${esc(action)}</strong><em>${stats.validCount}/${rows.length} 天有样本 · 数据质量${esc(quality.level || '不足')}</em></div>`;
}
function lineSvg(values, width, height, labels = false, days = [], baseline = null) {
  const pad = { x: 30, top: 16, bottom: labels ? 28 : 10 }, usableW = width - pad.x * 2, usableH = height - pad.top - pad.bottom;
  const points = values.map((value, index) => value == null ? null : { x: pad.x + (values.length === 1 ? usableW / 2 : index / (values.length - 1) * usableW), y: pad.top + (1 - value) * usableH, value, index });
  let grid = [0, .25, .5, .75, 1].map((value) => `<line x1="${pad.x}" y1="${pad.top + (1 - value) * usableH}" x2="${width - pad.x}" y2="${pad.top + (1 - value) * usableH}" stroke="#e7edf5"/><text x="${pad.x - 6}" y="${pad.top + (1 - value) * usableH + 4}" text-anchor="end" font-size="9" fill="#8694a8">${value.toFixed(2)}</text>`).join('');
  if (baseline != null) grid += `<line x1="${pad.x}" y1="${pad.top + (1 - baseline) * usableH}" x2="${width - pad.x}" y2="${pad.top + (1 - baseline) * usableH}" stroke="#0f9f8c" stroke-dasharray="7 5" stroke-width="2"/>`;
  let paths = '', current = [];
  points.forEach((point) => { if (point) current.push(point); else if (current.length) { paths += polyline(current); current = []; } }); if (current.length) paths += polyline(current);
  const labelStep = Math.max(1, Math.ceil(values.length / 7));
  const circles = points.filter(Boolean).map((point) => `<circle cx="${point.x}" cy="${point.y}" r="4" fill="#fff" stroke="#194f9b" stroke-width="2"><title>${Math.round(point.value * 100)}%</title></circle>${labels && (point.index % labelStep === 0 || point.index === values.length - 1) ? `<text x="${point.x}" y="${height - 7}" text-anchor="middle" font-size="9" fill="#7d899a">${esc(days[point.index] || '')}</text>` : ''}`).join('');
  return `<svg class="${labels ? 'trend-svg' : ''}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="趋势折线图">${grid}${paths}${circles}</svg>`;
}
function polyline(points) { return `<polyline points="${points.map((point) => `${point.x},${point.y}`).join(' ')}" fill="none" stroke="#194f9b" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`; }
function trendSummary(dimension, rows = selectedTrendRows()) { const stats = dimensionStats(rows, dimension); if (stats.validCount < 3) return '当前样本不足，继续自然交流后再观察变化。'; if (stats.delta > .08) return `近 3 次有效会话中，${DIMENSION_LABELS[dimension]}高于本人近期基线。`; if (stats.delta < -.08) return `近 3 次有效会话中，${DIMENSION_LABELS[dimension]}低于本人近期基线，呈缓解迹象。`; return `近 3 次有效会话中，${DIMENSION_LABELS[dimension]}接近本人近期基线。`; }
function normalizeCauses(emotions) {
  const entries = emotions.flatMap((item) => {
    const causes = item.emotion_analysis_v2?.possible_causes;
    if (Array.isArray(causes)) return causes.map((cause) => typeof cause === 'string' ? { label: cause, evidence: item.evidence, eventId: item.event_id } : { ...cause, evidence: cause.evidence || item.evidence, eventId: item.event_id });
    if (causes?.labels) return causes.labels.map((label, index) => ({ label, evidence: causes.matched_phrases?.[index] || item.evidence, eventId: item.event_id }));
    return [];
  }).filter((item) => item?.label);
  return [...new Map(entries.map((item) => [`${item.label}|${item.evidence}`, item])).values()];
}
function renderTrendInsights(rows, stats) {
  const start = rows[0]?.day || '0000-00-00', startTs = Date.parse(`${start}T00:00:00+08:00`), allEmotions = (state.overview.emotions || []).filter((item) => Date.parse(item.created_at) >= startTs), included = allEmotions.filter((item) => item.emotion_analysis_v2?.included_in_trend), signals = included.filter((item) => (item.emotion_analysis_v2?.dimensions?.[state.dimension] || 0) > 0).slice(0, 4), causes = normalizeCauses(included).slice(0, 3), recovery = included.find((item) => /(舒坦|踏实|好多了|热闹|放心|开心)/.test(item.evidence));
  const signalHtml = signals.length ? signals.map((item) => { const value = item.emotion_analysis_v2.dimensions[state.dimension]; return `<button class="change-evidence" type="button" data-event-key="emotion-${item.event_id}"><span class="change-date">${fmtTime(item.created_at)}</span><div><strong>${esc(signalLevel(value).label)} · ${esc(DIMENSION_LABELS[state.dimension])}</strong><p>“${esc(item.evidence)}”</p></div><span class="change-score">${Math.round(value * 100)}% ›</span></button>`; }).join('') : empty(`本期没有识别到${DIMENSION_LABELS[state.dimension]}相关原话`);
  const causeHtml = causes.length ? causes.map((cause) => `<div class="cause-evidence"><div><strong>${esc(cause.label)}</strong><p>“${esc(cause.evidence || '原话证据已保留')}”</p></div>${badge('待家属判断', 'warn')}</div>`).join('') : empty('暂未发现可解释的稳定诱因');
  $('trendInsights').innerHTML = `<section class="panel span-7"><div class="panel-head"><div><p class="eyebrow">点击可看完整语境</p><h2>本期相关原话</h2></div><span class="evidence-count">${signals.length} 条</span></div>${signalHtml}</section><section class="panel span-5"><div class="panel-head"><div><p class="eyebrow">解释线索</p><h2>可能诱因</h2></div></div>${causeHtml}<p class="cause-note">诱因来自规则提取，只是线索，必须结合实际生活情况判断。</p></section><section class="panel span-6"><div class="panel-head"><div><p class="eyebrow">改善迹象</p><h2>恢复信号</h2></div></div>${recovery ? `<div class="quote-box">“${esc(recovery.evidence)}”</div><div class="recovery-meta">${badge('原话已保留', 'good')}<span>${fmtTime(recovery.created_at)}</span></div>` : empty('本期暂未发现明确恢复表达')}</section><section class="panel span-6"><div class="panel-head"><div><p class="eyebrow">怎么理解</p><h2>本期结论</h2></div></div><p class="report-text">${esc(trendSummary(state.dimension, rows))}</p><div class="interpretation-grid"><span>最近信号<strong>${stats.recent == null ? '—' : `${Math.round(stats.recent * 100)}%`}</strong></span><span>个人基线<strong>${stats.baseline == null ? '—' : `${Math.round(stats.baseline * 100)}%`}</strong></span></div><p class="cause-note">数值用于同一位老人不同时期的相对比较，不用于人与人之间比较。</p></section>`;
}

async function loadWeekly(force = false) {
  $('weeklyBtn').disabled = true; if (force) $('weeklyContent').innerHTML = '<div class="skeleton tall"></div>';
  try { state.weekly = await api(`/api/analytics/weekly-report${force ? '?force=1' : ''}`); renderWeekly(); if (force) toast(state.weekly.ai_generated ? '周报已更新' : '模型不可用，已使用结构化模板', state.weekly.ai_generated ? 'good' : ''); }
  catch (error) { $('weeklyContent').innerHTML = `<div class="panel"><p class="report-text">周报加载失败：${esc(error.message)}</p></div>`; }
  finally { $('weeklyBtn').disabled = false; }
}
function renderWeekly() {
  const report = state.weekly, facts = report.facts || {}, quality = facts.data_quality || state.overview.data_quality || {}, start = report.week_start, end = new Date(Date.parse(`${start}T00:00:00+08:00`) + 6 * 86400000).toISOString().slice(0, 10);
  $('weeklyPeriod').textContent = `${shortDay(start)}–${shortDay(end)} · ${report.ai_generated ? 'AI 撰写' : '模板生成'} · ${report.template_version || 'weekly-v2'}`;
  $('weeklyQuality').innerHTML = `<span>数据质量：${esc(quality.level || '不足')} · 覆盖 ${quality.coverage_days || 0}/7 天</span><span>查看详情 →</span>`;
  const evidence = facts.evidence_quotes?.[0] || state.overview.emotions?.find((item) => item.emotion_analysis_v2?.included_in_trend)?.evidence || '本周暂无足够的情绪证据原话';
  $('weeklyContent').innerHTML = `<section class="weekly-card"><h2>本周概览</h2><div class="weekly-kpis">${weeklyKpi('有效会话', facts.week_conversations || 0)}${weeklyKpi('提醒完成率', `${facts.reminder_completion_rate || 0}%`)}${weeklyKpi('新警报', facts.incidents_new || 0)}${weeklyKpi('待处理', facts.pending_incidents || 0)}</div></section><section class="weekly-card"><h2>情绪信号</h2><div class="signal-grid"><div class="signal-box"><small>主要变化</small><strong>${facts.risk_level === '正常' ? '整体平稳' : '需要关注'}</strong></div><div class="signal-box"><small>数据置信度</small><strong>${quality.score || 0}% · ${esc(quality.level || '不足')}</strong></div><div class="signal-box"><small>最低情绪日</small><strong>${facts.worst_day ? `${shortDay(facts.worst_day.day)} · ${facts.worst_day.score}` : '数据不足'}</strong></div><div class="signal-box"><small>连续低落</small><strong>${facts.consecutive_negative_days || 0} 天</strong></div></div><div class="quote-box">“${esc(evidence)}”</div></section><section class="weekly-card"><h2>照护执行</h2><div class="weekly-kpis">${weeklyKpi('计划', facts.reminders_total || 0)}${weeklyKpi('完成', facts.reminders_completed || 0)}${weeklyKpi('稍后', facts.reminders_snoozed || 0)}${weeklyKpi('超时', facts.reminders_missed || 0)}</div><div class="progress" style="margin-top:14px"><span style="width:${facts.reminder_completion_rate || 0}%"></span></div></section><section class="weekly-card"><h2>风险事件</h2><div class="signal-grid"><div class="signal-box"><small>本周新增</small><strong>${facts.incidents_new || 0}</strong></div><div class="signal-box"><small>已解决</small><strong>${facts.incidents_resolved || 0}</strong></div><div class="signal-box"><small>待处理</small><strong>${facts.pending_incidents || 0}</strong></div><div class="signal-box"><small>误报</small><strong>${facts.incidents_false_alarm || 0}</strong></div></div></section><section class="weekly-card"><h2>家属建议</h2><div class="advice-list"><div class="advice"><b>1</b><span>${facts.pending_incidents ? '今天电话确认待处理事件，并明确一位家属接手。' : '本周保持一次主动电话联系。'}</span></div><div class="advice"><b>2</b><span>${facts.reminders_missed ? '检查容易超时的提醒时间是否合适。' : '维持当前提醒节奏，避免一次安排过多。'}</span></div><div class="advice"><b>3</b><span>安排一次视频或上门陪伴，并观察是否出现恢复表达。</span></div></div></section><section class="weekly-card"><h2>周报正文</h2><p class="report-text">${esc(report.report_text || '暂无正文')}</p></section><section class="weekly-card"><h2>报告说明</h2><div class="version-row"><span>${report.ai_generated ? 'AI 生成' : '模板兜底'}</span><span>${esc(report.algorithm_version || facts.algorithm_version || 'emotion-v2-shadow')}</span><span>${esc(report.template_version || 'weekly-v2')}</span><span>新事件自动使缓存失效</span></div></section>`;
}
function weeklyKpi(label, value) { return `<div class="weekly-kpi"><small>${esc(label)}</small><strong>${esc(value)}</strong></div>`; }

function renderFamily() {
  const relative = state.bind?.relative || { nickname: '李敏', relation: '女儿' }, elder = state.overview.elder, pending = (state.overview.incidents || []).filter((item) => ['待处理', '已确认'].includes(item.status)).length;
  $('familySummary').innerHTML = statusItem('家庭成员', state.bind ? 2 : 3) + statusItem('今日值守', relative.nickname || '李敏') + statusItem('待接任务', pending);
  $('familyContent').innerHTML = `<section class="panel span-6"><div class="panel-head"><div><p class="eyebrow">绑定关系</p><h2>家庭成员</h2></div></div>${member(relative.nickname || '李敏', `${relative.relation || '家属'} · 管理员`, '今日值守')}${member(state.overview.demo ? '王伟' : '其他家属', '协作者', '可管理提醒')}${member(elder.nickname, '本人 · 数据主体', '可查看留痕')}</section><section class="panel span-6"><div class="panel-head"><div><p class="eyebrow">明确负责人</p><h2>待办与分工</h2></div></div>${task('电话确认近期情况', relative.nickname || '李敏', pending ? '进行中' : '已安排', pending ? 'bad' : 'good')}${task('今晚视频联系', '其他家属', '接手', 'neutral')}${task('本周陪伴安排', '未分配', '待接', 'warn')}</section><section class="panel span-7"><div class="panel-head"><div><p class="eyebrow">最小权限</p><h2>敏感信息权限</h2></div></div>${permission('查看趋势与周报', '全部绑定家属')}${permission('查看完整对话原文', '管理员与事件处理人')}${permission('展开敏感原话', '主动点击并记录')}${permission('导出数据', '仅管理员')}</section><section class="panel span-5"><div class="panel-head"><div><p class="eyebrow">避免漏接</p><h2>协作规则</h2></div></div><p class="report-text">警报必须明确接手，避免所有人都以为别人已经处理。</p><div class="permission-row"><div class="row-body"><strong>未接手 10 分钟后再次通知</strong><small>只通知有处理权限的家属</small></div><span class="switch"></span></div></section><section class="panel span-12"><div class="panel-head"><div><p class="eyebrow">访问留痕</p><h2>最近操作记录</h2></div></div>${audit('刚刚', `${relative.nickname || '李敏'}查看家庭总览`)}${audit('09:50', `${relative.nickname || '李敏'}接手事件处理`)}${audit('昨天', '家属调整散步提醒')}<div class="authority-note">所有敏感访问均留痕，可由老人查看。</div></section>`;
}
function member(name, meta, tag) { return `<div class="member-row"><span class="avatar">${esc(String(name).slice(0, 1))}</span><div class="row-body"><strong>${esc(name)}</strong><small>${esc(meta)}</small></div>${badge(tag, 'good')}</div>`; }
function task(name, owner, status, kind) { return `<div class="task-row"><div class="row-body"><strong>${esc(name)}</strong><small>负责人：${esc(owner)}</small></div>${badge(status, kind)}</div>`; }
function permission(name, scope) { return `<div class="permission-row"><div class="row-body"><strong>${esc(name)}</strong><small>${esc(scope)}</small></div><span>›</span></div>`; }
function audit(time, text) { return `<div class="audit-row"><time>${esc(time)}</time><div class="row-body"><strong>${esc(text)}</strong></div></div>`; }

function renderEventDetail(key) {
  const event = buildEvents().find((item) => String(item.id) === String(key)); if (!event) return;
  state.detailEventKey = key;
  $('detailEyebrow').textContent = '原始证据与判断分离'; $('detailTitle').textContent = event.eventKind === 'excluded' ? '语境判断详情' : '事件证据'; $('detailBadge').innerHTML = badge(event.status || event.title, event.level === '紧急' ? 'bad' : event.eventKind === 'excluded' ? 'neutral' : 'warn');
  const incident = typeof event.id === 'number' || /^\d+$/.test(String(event.id));
  const context = event.evidence_context?.length ? event.evidence_context : [{ role: 'user', content: event.quote, created_at: event.created_at, is_trigger: true }];
  const v2 = event.emotion_analysis_v2;
  const judgment = event.judgment || { subject: v2?.context === 'third_party' ? '邻居家的猫（他人事件）' : '老人本人', time_context: '当前', negation_or_quote: '未发现', rule: v2?.exclusion_reason || '情绪信号', confidence: v2?.confidence || .72 };
  const reviewSection = event.eventKind === 'emotion' || event.eventKind === 'excluded' || event.type === '心理安全风险' ? `<section class="detail-section"><h3>家属复核</h3><div class="review-buttons"><button data-review="准确">判断准确</button><button data-review="误报">误报</button><button data-review="不确定">不确定 / 继续观察</button></div>${v2?.family_review ? `<div class="authority-note">最近复核：${esc(v2.family_review.label)} · ${esc(v2.family_review.by || '家属')}</div>` : ''}</section>` : '';
  $('detailContent').innerHTML = `<div class="evidence-hero"><p class="eyebrow">原始内容未改写</p><blockquote>“${esc(event.quote)}”</blockquote><p>${fmtTime(event.created_at)} · ${esc(event.context_id || '情绪记录')}</p></div><section class="detail-section"><h3>完整对话证据（连续上下文）</h3><div class="transcript">${context.map(messageBubble).join('')}</div><div class="context-meta"><span>保留范围：触发前后连续语句</span><span>内容校验：${esc(event.evidence_integrity || '完整')}</span><span>原始内容不可被判断结果覆盖</span></div></section><section class="detail-section"><h3>机器判断（可复核）</h3><div class="judgment-grid">${judgmentItem('主体', judgment.subject)}${judgmentItem('时间', judgment.time_context)}${judgmentItem('否定/引用', judgment.negation_or_quote)}${judgmentItem('规则或模型', judgment.rule)}${judgmentItem('置信度', pct(judgment.confidence))}${judgmentItem('算法版本', judgment.safety_rule_version || v2?.algorithm_version || 'emotion-v2-shadow')}</div><div class="rule-note">${event.eventKind === 'excluded' ? '原话保留，但不进入老人情绪趋势。' : '安全规则只能提高风险，大模型无权降低。'}</div></section>${reviewSection}${incident ? `<div class="detail-actions"><button class="danger-btn" data-action="contact">立即联系老人</button><button class="primary-btn" data-note-id="${event.id}" data-note-mode="status" data-note-target="已解决">标记已处理</button></div>` : ''}`;
}
function messageBubble(message) { return `<div class="message ${message.role === 'user' ? 'user' : ''} ${message.is_trigger ? 'trigger' : ''}"><time>${fmtTime(message.created_at, false)}</time><div class="bubble"><span class="speaker">${message.role === 'user' ? '老人' : '胖墩儿'}${message.is_trigger ? ' · 触发句' : ''}</span>${esc(message.content)}</div></div>`; }
function judgmentItem(label, value) { return `<div class="judgment-item"><small>${esc(label)}</small><strong>${esc(value || '数据不足')}</strong></div>`; }

function renderQualityDetail() {
  const quality = state.overview.data_quality || {}, evidence = quality.evidence || {}, exclusions = quality.exclusions || {};
  $('detailEyebrow').textContent = '结论为什么可信'; $('detailTitle').textContent = '数据质量详情'; $('detailBadge').innerHTML = badge(quality.level || '不足', quality.level === '充分' ? 'good' : 'warn');
  $('detailContent').innerHTML = `<div class="quality-hero"><div><h3>本周可参考：${esc(quality.level || '不足')}</h3><p>${esc(quality.summary || '数据不足')}</p></div><div class="quality-score">${quality.score || 0}%</div></div><section class="detail-section"><h3>样本覆盖</h3><div class="quality-grid">${qualityItem('覆盖天数', `${quality.coverage_days || 0}/7`)}${qualityItem('有效会话', quality.effective_sessions || 0)}${qualityItem('情绪样本', quality.emotion_samples || 0)}${qualityItem('待人工复核', quality.pending_reviews || 0)}</div><div class="calendar-row" style="margin-top:12px">${(quality.calendar_days || []).map((day) => `<div class="calendar-day ${day.has_data ? '' : 'empty'}">${shortDay(day.day)}<br>${day.has_data ? '✓' : '—'}</div>`).join('')}</div></section><section class="detail-section"><h3>证据完整性</h3><div class="quality-grid">${qualityItem('原始对话', evidence.raw_dialogue_retained ? '已保留' : '缺失')}${qualityItem('时间戳', evidence.timestamps_complete ? '完整' : '不完整')}${qualityItem('连续上下文', `${evidence.contexts_complete || 0}/${evidence.contexts_total || 0}`)}${qualityItem('敏感原话', '默认折叠')}</div></section><section class="detail-section"><h3>排除与清洗</h3><div class="quality-grid">${qualityItem('他人事件', exclusions.third_party || 0)}${qualityItem('家属标记误报', exclusions.family_false_positive || 0)}${qualityItem('引用/转述', exclusions.quoted_or_relayed || 0)}${qualityItem('重复表达合并', exclusions.merged_repeats || 0)}</div>${exclusions.examples?.length ? `<div class="quote-box">示例：“${esc(exclusions.examples[0])}”——原话保留，但不进入趋势分数。</div>` : ''}</section><section class="detail-section"><h3>为什么不是“充分”？</h3>${quality.reasons?.length ? `<ul class="reason-list">${quality.reasons.map((reason) => `<li>${esc(reason)}</li>`).join('')}</ul>` : '<p class="report-text">当前覆盖与样本分布已达到充分标准。</p>'}</section><section class="detail-section"><h3>算法与版本</h3><div class="version-row"><span>${esc(quality.versions?.emotion || 'emotion-v2-shadow')}</span><span>${esc(quality.versions?.safety || 'safety-rules-v3')}</span><span>${esc(quality.versions?.weekly || 'weekly-v2')}</span><span>影子模式：不改变正式警报</span></div></section><section class="detail-section"><h3>如何改善数据质量</h3><ol class="reason-list"><li>保持自然交流，不需要刻意制造内容。</li><li>完成待复核事件，纠正误报。</li><li>连续记录 14–30 天形成个人基线。</li></ol><div class="authority-note">敏感原话仅绑定家属按权限展开；所有趋势都是参考信号，不是医学诊断。</div></section><div class="detail-actions"><button class="primary-btn" data-go-events>查看待复核事件</button></div>`;
}
function qualityItem(label, value) { return `<div class="quality-item"><small>${esc(label)}</small><strong>${esc(value)}</strong></div>`; }

function displayReminderState(item) { if (item.enabled === false) return 'paused'; if (item.state === 'scheduled' && item.effective_until && todayKey() > item.effective_until) return 'ended'; return item.state; }
function renderCareDetail() {
  const reminders = state.reminders.slice().sort((a, b) => String(a.time).localeCompare(String(b.time))), done = reminders.filter((item) => item.state === 'completed').length;
  $('detailEyebrow').textContent = '提醒与随访任务'; $('detailTitle').textContent = '照护计划'; $('detailBadge').innerHTML = `<button class="primary-btn" data-reminder-new>＋ 新增</button>`;
  $('detailContent').innerHTML = `<div class="quality-hero"><div><h3>今日 ${reminders.length} 项</h3><p>已完成 ${done} · 待确认 ${reminders.filter((item) => item.state === 'triggered').length} · 未开始 ${reminders.filter((item) => item.state === 'scheduled').length}</p></div><div class="quality-score">${reminders.length ? Math.round(done / reminders.length * 100) : 0}%</div></div><section class="detail-section"><h3>今日时间线</h3><div class="care-timeline">${reminders.length ? reminders.map(careRow).join('') : empty('还没有提醒')}</div><div class="authority-note">AI 仅提供建议；提醒的新增、修改、暂停必须由老人或家属确认。</div></section><section class="detail-section"><h3>本周完成情况</h3><div class="quality-grid">${qualityItem('计划', reminders.length)}${qualityItem('完成', done)}${qualityItem('稍后', reminders.filter((item) => item.state === 'snoozed').length)}${qualityItem('超时', reminders.filter((item) => item.state === 'missed').length)}</div><div class="progress" style="margin-top:14px"><span style="width:${reminders.length ? done / reminders.length * 100 : 0}%"></span></div></section>`;
}
function careRow(item) { const status = displayReminderState(item), kind = status === 'completed' ? 'good' : ['triggered', 'snoozed', 'missed'].includes(status) ? 'warn' : 'neutral'; return `<div class="care-row"><time>${esc(item.time)}</time><div><h4>${esc(item.title)}</h4><p>${esc(KIND_LABELS[item.kind] || '照护提醒')} · ${item.created_by === 'elder' ? '老人设置' : '家属设置'}</p><div class="care-actions"><button class="secondary-btn" data-reminder-edit="${esc(item.id)}">调整时间</button>${item.enabled === false ? `<button class="secondary-btn" data-reminder-pause="${esc(item.id)}" data-enabled="true">恢复</button>` : `<button class="secondary-btn" data-reminder-pause="${esc(item.id)}" data-enabled="false">暂停</button>`}</div></div>${badge(STATE_LABELS[status] || status, kind)}</div>`; }

function openNote(id, mode, target) { state.noteCtx = { id: Number(id), mode, target }; $('noteTitle').textContent = mode === 'review' ? `复核：${target}` : `标记为“${target}”`; $('noteSub').textContent = mode === 'review' ? '复核结论与事件处理状态分开保存，并记录操作人和时间。' : '处理记录会进入家庭协作留痕。'; $('noteText').value = ''; $('noteErr').textContent = ''; openModal('noteModal'); }
async function submitNote() { const ctx = state.noteCtx; if (!ctx) return; $('noteOk').disabled = true; try { const path = ctx.mode === 'review' ? '/api/incidents/risk-review' : '/api/incidents/status'; const body = ctx.mode === 'review' ? { id: ctx.id, label: ctx.target, note: $('noteText').value.trim() } : { id: ctx.id, status: ctx.target, note: $('noteText').value.trim() }; await api(path, { method: 'POST', body: JSON.stringify(body) }); closeModal('noteModal'); closeDetail(); await loadAll(); toast('处理记录已保存', 'good'); } catch (error) { $('noteErr').textContent = error.message; } finally { $('noteOk').disabled = false; } }
async function reviewEmotion(event, label) {
  try {
    await api('/api/emotions/review', { method: 'POST', body: JSON.stringify({ id: event.source_event_id, label }) });
    await loadAll(); renderEventDetail(event.id); toast('家属复核已保存，并写入数据清洗记录', 'good');
  } catch (error) { toast(error.message, 'bad'); }
}

function openReminderEditor(id = null) {
  state.reminderEditing = id ? state.reminders.find((item) => item.id === id) : null; const item = state.reminderEditing;
  $('reminderTitle').textContent = item ? '修改提醒' : '新建提醒'; $('reminderErr').textContent = '';
  $('reminderForm').innerHTML = `${item ? `<label>提醒名称<input id="remName" value="${esc(item.title)}" disabled></label>` : '<label>提醒名称<input id="remName" maxlength="60" placeholder="例如：吃降压药"></label>'}<div class="form-grid"><label>时间<input id="remTime" type="time" value="${esc(item?.time || '08:00')}"></label><label>类型<select id="remKind" ${item ? 'disabled' : ''}>${Object.entries(KIND_LABELS).map(([key, label]) => `<option value="${key}" ${item?.kind === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label></div><label>重复方式<select id="remRepeat">${Object.entries(REPEAT_LABELS).map(([key, label]) => `<option value="${key}" ${(item?.repeat || 'always') === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label>${item ? '' : '<label><input id="remImportant" type="checkbox" style="display:inline;width:auto;margin-right:8px">重要事项</label>'}<div class="authority-note">大模型不能创建或修改提醒；本次操作需要由您明确保存。</div>`; openModal('reminderModal');
}
async function saveReminder() {
  const title = $('remName').value.trim(), time = $('remTime').value, repeat = $('remRepeat').value; if (!title || !time) { $('reminderErr').textContent = '请填写名称和时间'; return; }
  $('reminderOk').disabled = true;
  try { if (state.reminderEditing) await api('/api/reminders/update', { method: 'POST', body: JSON.stringify({ id: state.reminderEditing.id, time, repeat, effective_from: todayKey() }) }); else await api('/api/reminders', { method: 'POST', body: JSON.stringify({ user_id: state.overview.elder.id, title, time, kind: $('remKind').value, repeat, important: $('remImportant').checked, effective_from: todayKey(), timeout_minutes: 30 }) }); closeModal('reminderModal'); await loadAll(); toast('提醒已保存，老人端将同步显示', 'good'); }
  catch (error) { $('reminderErr').textContent = error.message; } finally { $('reminderOk').disabled = false; }
}
async function pauseReminder(id, enabled) { try { await api('/api/reminders/pause', { method: 'POST', body: JSON.stringify({ id, enabled }) }); await loadAll(); toast(enabled ? '已恢复提醒' : '已暂停提醒', 'good'); } catch (error) { toast(error.message, 'bad'); } }

function empty(message) { return `<div class="empty-state">${esc(message)}</div>`; }
async function loadAll() {
  try {
    if (!state.token && !state.bind) await ensureSession();
    state.overview = await api('/api/analytics/overview');
    const reminderData = await api(`/api/reminders?user_id=${state.overview.elder.id}`); state.reminders = reminderData.reminders || [];
    $('loading').style.display = 'none'; renderHeader(); renderOverview(); renderEvents(); renderCarePage(); renderTrend(); renderFamily(); if (state.weekly) renderWeekly(); showError();
  } catch (error) { $('loading').style.display = 'none'; showError(`请确认本地服务已启动。${error.message}`); }
}

document.addEventListener('click', (event) => {
  const nav = event.target.closest('[data-nav]'); if (nav) { navigate(nav.dataset.nav); return; }
  const detail = event.target.closest('[data-detail]'); if (detail) { openDetail(detail.dataset.detail); return; }
  const close = event.target.closest('[data-close]'); if (close) { closeModal(close.dataset.close); return; }
  if (event.target.closest('#detailBack')) { closeDetail(); return; }
  const eventButton = event.target.closest('[data-event-id],[data-event-key]'); if (eventButton) { openDetail('event', eventButton.dataset.eventId || eventButton.dataset.eventKey); return; }
  const filter = event.target.closest('[data-filter]'); if (filter) { state.eventFilter = filter.dataset.filter; document.querySelectorAll('[data-filter]').forEach((el) => el.classList.toggle('active', el === filter)); renderEvents(); return; }
  const careFilter = event.target.closest('[data-care-filter]'); if (careFilter) { state.careFilter = careFilter.dataset.careFilter; renderCarePage(); return; }
  const period = event.target.closest('[data-period]'); if (period) { state.trendPeriod = Number(period.dataset.period) || 14; state.dimensionTouched = false; renderTrend(); return; }
  const dimension = event.target.closest('[data-dimension]'); if (dimension) { state.dimension = dimension.dataset.dimension; state.dimensionTouched = true; renderTrend(); return; }
  if (event.target.closest('[data-action="contact"]')) { toast('请使用手机拨号或家庭联系方式联系老人'); return; }
  const review = event.target.closest('[data-review]'); if (review) { const current = buildEvents().find((item) => String(item.id) === String(state.detailEventKey)); if (current?.type === '心理安全风险') openNote(current.id, 'review', review.dataset.review === '不确定' ? '继续观察' : review.dataset.review); else if (current?.source_event_id) reviewEmotion(current, review.dataset.review); return; }
  const note = event.target.closest('[data-note-id]'); if (note) { openNote(note.dataset.noteId, note.dataset.noteMode, note.dataset.noteTarget); return; }
  if (event.target.closest('[data-go-events]')) { closeDetail(); navigate('events'); return; }
  if (event.target.closest('[data-reminder-new]')) { openReminderEditor(); return; }
  const edit = event.target.closest('[data-reminder-edit]'); if (edit) { openReminderEditor(edit.dataset.reminderEdit); return; }
  const pause = event.target.closest('[data-reminder-pause]'); if (pause) { pauseReminder(pause.dataset.reminderPause, pause.dataset.enabled === 'true'); return; }
  if (event.target.closest('#inviteFamilyBtn')) { state.bind ? toast('请在老人端“邀请家人”生成新的 6 位绑定码') : openModal('bindModal'); }
});

document.querySelectorAll('.modal-backdrop').forEach((modal) => modal.addEventListener('click', (event) => { if (event.target === modal) closeModal(modal.id); }));
document.addEventListener('keydown', (event) => { if (event.key !== 'Escape') return; const open = [...document.querySelectorAll('.modal-backdrop:not(.hidden)')].at(-1); if (open) closeModal(open.id); else if ($('detailPage').classList.contains('open')) closeDetail(); });
$('bindOk').addEventListener('click', submitBind); $('noteOk').addEventListener('click', submitNote); $('reminderOk').addEventListener('click', saveReminder); $('weeklyBtn').addEventListener('click', () => loadWeekly(true)); $('refreshBtn').addEventListener('click', async () => { state.weekly = null; await loadAll(); toast('已刷新', 'good'); });
renderBind(); loadAll(); setInterval(loadAll, 60000);
