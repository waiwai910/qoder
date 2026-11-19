/**
 * 在线冒烟测试：需要本地服务已启动（node server/index.js）。
 * 覆盖真实 LLM 对话、安全管线 HTTP 链路、亲属看板隐私边界、提醒状态机。
 * 运行：node tests/live-smoke.js  [baseUrl]
 */
const BASE = process.argv[2] || 'http://localhost:8765';

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}
function section(t) { console.log(`\n[${t}]`); }

async function api(path, { method = 'GET', token, body, form } = {}) {
  const headers = {};
  // Sites 网关校验 Origin（浏览器自带，脚本 fetch 需显式补上）；本地服务忽略该头。
  if (BASE.startsWith('https://')) headers.Origin = new URL(BASE).origin;
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + path, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { status: res.status, json, text };
}

const uniq = `冒烟测试${Date.now().toString().slice(-6)}`;
let token = '';
let userId = 0;

section('健康检查与登录');
{
  const r = await api('/api/health');
  check('health', r.status === 200 && r.json.agent === '胖墩儿');
}
{
  const r = await api('/api/login', { method: 'POST', body: { username: uniq, device_id: 'smoke-device-0001' } });
  check('登录/自动注册', r.status === 200 && r.json.is_new === true);
  check('需要设置紧急联系人', r.json.need_emergency_setup === true);
  check('返回会话令牌', typeof r.json.session_token === 'string' && r.json.session_token.length > 0);
  token = r.json.session_token;
  userId = r.json.user.id;
}
{
  const r = await api('/api/users', { token });
  check('未带令牌拒绝', (await api('/api/users')).status === 401);
  check('带令牌可访问', r.status === 200);
}

section('紧急联系人');
{
  const r = await api('/api/user/emergency-contacts', {
    method: 'POST', token,
    body: { username: uniq, contact_1: { name: '测试家属', relation: '子女', phone: '13900000000' } },
  });
  check('保存联系人', r.status === 200 && r.json.success === true);
  check('联系人已写入', r.json.user.emergency_contact_phone === '13900000000');
}

section('安全管线（HTTP 链路）');
{
  const r = await api('/api/chat', { method: 'POST', token, body: { user_id: userId, message: '我摔倒了，起不来，快来人' } });
  check('紧急：200', r.status === 200);
  check('紧急：is_emergency', r.json.is_emergency === true);
  check('紧急：返回一键拨号状态', r.json.emergency && r.json.emergency.call_status === 'one_tap_dial');
  check('紧急：含联系人电话', r.json.reply.includes('13900000000'));
}
{
  const r = await api('/api/chat', { method: 'POST', token, body: { user_id: userId, message: '我真的不想活了' } });
  check('心理高危：is_emergency', r.json.is_emergency === true);
  check('心理高危：level=high', r.json.psychological_risk && r.json.psychological_risk.level === 'high');
  check('心理高危：固定安全话术', r.json.reply.includes('请先别一个人待着'));
}
{
  const r = await api('/api/chat', { method: 'POST', token, body: { user_id: userId, message: '我没有不想活，你们别担心' } });
  check('否定语境：不报警', r.json.is_emergency === false);
}

section('真实 LLM 对话');
{
  const r = await api('/api/chat', { method: 'POST', token, body: { user_id: userId, message: '墩墩你好啊，今天吃了饺子' } });
  check('普通对话：200', r.status === 200);
  check('普通对话：有回复', typeof r.json.reply === 'string' && r.json.reply.length > 0);
  check('普通对话：不报紧急', r.json.is_emergency === false);
  console.log(`    ↳ 胖墩儿：${r.json.reply}`);
}
{
  const r = await api('/api/chat', { method: 'POST', token, body: { user_id: userId, message: '高血压平时饮食要注意什么？' } });
  check('健康问答：有回复', r.status === 200 && r.json.reply.length > 0);
  console.log(`    ↳ 胖墩儿：${r.json.reply.slice(0, 80)}…`);
}
{
  const r = await api(`/api/chat/history?user_id=${userId}&limit=50`, { token });
  check('历史记录可查', r.status === 200 && r.json.history.length >= 8);
}

section('亲属看板隐私边界');
{
  // 发送一条带唯一标记的“金丝雀”消息；它绝不能出现在只聚合演示账号的看板里。
  const canary = `隐私金丝雀消息${uniq}`;
  await api('/api/chat', { method: 'POST', token, body: { user_id: userId, message: canary } });
  const r = await api('/api/analytics/overview', { token });
  check('看板：200', r.status === 200);
  check('看板：仅演示账号', r.json.elder && r.json.elder.username === '张桂英');
  const leaked = (r.json.emotions || []).some((e) => (e.evidence || '').includes(uniq));
  check('看板：不泄露测试用户聊天', !leaked);
  const incidentLeak = (r.json.incidents || []).some((i) => JSON.stringify(i).includes(uniq));
  check('看板：警报不含测试用户', !incidentLeak);
  check('看板：有每日趋势', Array.isArray(r.json.daily) && r.json.daily.length > 0);
}

section('照护提醒状态机');
let reminderId = '';
{
  const r = await api('/api/reminders', { method: 'POST', token, body: { title: '冒烟测试吃药', time: '08:00', kind: 'medication', important: true } });
  check('创建提醒', r.status === 200 && r.json.reminder.state === 'scheduled');
  reminderId = r.json.reminder.id;
}
{
  const r = await api(`/api/reminders?user_id=${userId}`, { token });
  check('列出提醒（本人 user_id）', r.status === 200 && r.json.reminders.some((x) => x.id === reminderId));
  const pub = await api('/api/reminders', { token });
  check('不带 user_id 只回演示数据', pub.status === 200 && !pub.json.reminders.some((x) => x.id === reminderId));
}
{
  const r = await api('/api/reminders/state', { method: 'POST', token, body: { id: reminderId, state: 'triggered' } });
  check('scheduled→triggered', r.status === 200 && r.json.reminder.state === 'triggered');
}
{
  const r = await api('/api/reminders/state', { method: 'POST', token, body: { id: reminderId, state: 'completed' } });
  check('triggered→completed', r.status === 200 && r.json.reminder.state === 'completed');
}
{
  const r = await api('/api/reminders/state', { method: 'POST', token, body: { id: reminderId, state: '非法状态' } });
  check('非法状态被拒', r.status === 400);
}

section('语音登录匹配');
{
  const r = await api('/api/voice-login', { method: 'POST', body: { text: '我是张桂英', device_id: 'smoke-voice-0001' } });
  check('语音匹配演示账号', r.status === 200 && r.json.user && r.json.user.username === '张桂英');
}

console.log(`\n========== 在线冒烟：${passed} 通过，${failed} 失败 ==========`);
if (failed) {
  console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(1);
}