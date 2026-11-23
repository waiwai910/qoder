/**
 * 亲属看板页面流程验证：访客自动登录 → 看板总览 → 老人提醒 → 状态机互动。
 * 需要本地服务已启动。运行：node tests/dashboard-flow.js
 */
const BASE = process.argv[2] || 'http://localhost:8765';
// Sites 网关校验 Origin（浏览器自带，脚本 fetch 需显式补上）；本地服务忽略该头。
const ORIGIN = BASE.startsWith('https://') ? { Origin: new URL(BASE).origin } : {};
let pass = 0, fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (d ? ' — ' + d : '')); } };

const uname = '亲属访客' + Math.random().toString(36).slice(2, 8);
const login = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN }, body: JSON.stringify({ username: uname, nickname: uname, device_id: 'family-' + uname }) }).then(r => r.json());
const H = { Authorization: 'Bearer ' + login.session_token, 'Content-Type': 'application/json', ...ORIGIN };
check('访客自动登录', !!login.session_token);

const o = await fetch(BASE + '/api/analytics/overview', { headers: H }).then(r => r.json());
check('看板总览', o.elder && o.elder.username === '张桂英');
const dashboardHtml = await fetch(BASE.replace(/\/functions\/v1\/app$/, '') + '/dashboard.html').then(r => r.text());
check('亲属端有独立照护入口与页面', dashboardHtml.includes('data-nav="care"') && dashboardHtml.includes('id="page-care"') && dashboardHtml.includes('id="carePlanList"'));
check('看板含趋势/情绪/关键词/警报', o.daily.length > 0 && o.emotions.length > 0 && o.keywords.length > 0 && o.incidents.length > 0);
check('V2 情绪影子模式与数据质量', o.emotion_v2?.mode === 'shadow' && o.data_quality?.versions?.weekly === 'weekly-v2');
check('情绪变化支持 7/14/30 日历周期', o.emotion_v2?.daily?.length === 30);
const causeEntries = o.emotions.flatMap(e => e.emotion_analysis_v2?.possible_causes || []);
check('可能诱因返回可展示结构', causeEntries.length > 0 && causeEntries.every(c => typeof c?.label === 'string' && !c.label.includes('[object Object]')));
check('他人事件保留原话但排除趋势', o.emotions.some(e => e.evidence.includes('邻居家的猫死了') && e.emotion_analysis_v2?.included_in_trend === false));
check('警报返回完整对话证据', o.incidents.some(i => i.original_text && i.evidence_context?.length >= 3 && i.judgment?.safety_rule_version));
const reviewTarget = o.emotions.find(e => e.evidence.includes('孤独，没人管我'));
const reviewed = await fetch(BASE + '/api/emotions/review', { method: 'POST', headers: H, body: JSON.stringify({ id: reviewTarget.event_id, label: '准确' }) }).then(r => r.json());
check('家属复核情绪信号可持久化', reviewed.review?.label === '准确' && reviewed.review?.by);
const afterReview = await fetch(BASE + '/api/analytics/overview', { headers: H }).then(r => r.json());
check('复核结果回到 V2 数据', afterReview.emotions.some(e => e.event_id === reviewTarget.event_id && e.emotion_analysis_v2?.family_review?.label === '准确'));

const rem = await fetch(BASE + '/api/reminders?user_id=' + o.elder.id, { headers: H }).then(r => r.json());
check('演示老人提醒列表', rem.reminders.length >= 4);
console.log('    ↳ ' + rem.reminders.map(r => `${r.time} ${r.title}[${r.state}]`).join(' / '));

// 状态机互动（访客自己的账号）
const created = await fetch(BASE + '/api/reminders', { method: 'POST', headers: H, body: JSON.stringify({ title: '演示：吃降压药', time: '08:00', kind: 'medication', important: true }) }).then(r => r.json());
check('创建演示提醒', created.reminder.state === 'scheduled');
const id = created.reminder.id;
const step = async (state) => (await fetch(BASE + '/api/reminders/state', { method: 'POST', headers: H, body: JSON.stringify({ id, state }) }).then(r => r.json())).reminder.state;
check('scheduled→triggered', await step('triggered') === 'triggered');
check('triggered→snoozed', await step('snoozed') === 'snoozed');
check('snoozed→triggered', await step('triggered') === 'triggered');
check('triggered→help_requested', await step('help_requested') === 'help_requested');

// 求助后应为终态：再创建一条走 completed 路径
const c2 = await fetch(BASE + '/api/reminders', { method: 'POST', headers: H, body: JSON.stringify({ title: '演示2', time: '09:00', kind: 'medication' }) }).then(r => r.json());
const id2 = c2.reminder.id;
const step2 = async (state) => (await fetch(BASE + '/api/reminders/state', { method: 'POST', headers: H, body: JSON.stringify({ id: id2, state }) }).then(r => r.json())).reminder.state;
await step2('triggered');
check('triggered→completed', await step2('completed') === 'completed');

console.log(`\n========== 看板流程：${pass} 通过，${fail} 失败 ==========`);
if (fail) process.exit(1);
