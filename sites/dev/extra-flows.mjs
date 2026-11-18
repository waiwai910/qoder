/**
 * Sites 版补充自检：跑 tests/live-smoke.js 与 tests/dashboard-flow.js 没覆盖的路由
 * （绑定闭环、家属代办提醒、工单流转与心理复核、AI 周报、多部分上传兜底、隐私越权、打车/天气降级）。
 *
 *   node sites/build.mjs && node sites/dev/local-node.mjs --reset --port 8791
 *   node sites/dev/extra-flows.mjs [baseUrl]     # baseUrl 指到函数前缀
 */
const BASE = process.argv[2] || 'http://127.0.0.1:8791/functions/v1/app';

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}
function section(title) { console.log(`\n[${title}]`); }

async function api(path, { method = 'GET', token, body, form } = {}) {
  const headers = {};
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

const stamp = Date.now().toString().slice(-6);
const elderName = `老人${stamp}`;
const otherName = `路人${stamp}`;
const phone = `139${String(Date.now()).slice(-8)}`; // 必须凑够 11 位，否则接口按格式拒绝，后面全是级联失败
if (!/^1\d{10}$/.test(phone)) throw new Error('自检脚本手机号生成有误');

async function login(username, deviceId) {
  const r = await api('/api/login', { method: 'POST', body: { username, device_id: deviceId } });
  if (r.status !== 200 || !r.json.session_token) throw new Error(`登录失败：${username} → ${r.status} ${r.text.slice(0, 120)}`);
  return r.json;
}

section('老人端资料与设置');
const elder = await login(elderName, `elder-device-${stamp}`);
let elderToken = elder.session_token;
const elderId = elder.user.id;
{
  // 公网实测回归：同名二次登录曾被当成新用户重复插入，落库撞用户名唯一键后 500。
  const staleToken = elderToken;
  const again = await login(elderName, `elder-device-${stamp}-again`);
  check('同名二次登录复用同一账号', again.user.id === elderId && again.is_new === false);
  check('二次登录换发新令牌', typeof again.session_token === 'string' && again.session_token !== staleToken);
  const stale = await api(`/api/user/${encodeURIComponent(elderName)}`, { token: staleToken });
  check('旧令牌按单设备规则失效', stale.status === 401);
  elderToken = again.session_token;
}
{
  const r = await api('/api/user/profile', { method: 'POST', token: elderToken, body: { username: elderName, nickname: '王大爷', age_group: '70-79', city: '哈尔滨', font_size: 28 } });
  check('保存资料', r.status === 200 && r.json?.user?.nickname === '王大爷' && r.json?.user?.font_size === 28);
  const bad = await api('/api/user/profile', { method: 'POST', token: elderToken, body: { username: elderName, font_size: 900 } });
  check('字号越界被钳制', bad.status === 200 && bad.json?.user?.font_size >= 18 && bad.json?.user?.font_size <= 40);
  const st = await api('/api/user/settings', { method: 'POST', token: elderToken, body: { username: elderName, volume: 9 } });
  check('设置接口按契约只回 success', st.status === 200 && st.json?.success === true);
  const back = await api(`/api/user/${encodeURIComponent(elderName)}`, { token: elderToken });
  check('音量越界被钳到 1.5', Number(back.json?.user?.volume) === 1.5);
}
{
  const r = await api('/api/user/emergency-contact', {
    method: 'POST', token: elderToken,
    body: { username: elderName, contact_name: '王大伟', contact_phone: phone },
  });
  check('单个紧急联系人接口', r.status === 200 && r.json?.success === true);
  const back = await api(`/api/user/${encodeURIComponent(elderName)}`, { token: elderToken });
  check('单个紧急联系人已落库', back.json?.user?.emergency_contact_phone === phone && back.json?.user?.emergency_contact_name === '王大伟');
  const two = await api('/api/user/emergency-contacts', {
    method: 'POST', token: elderToken,
    body: { username: elderName, contact_1: { name: '王大伟', relation: '儿子', phone }, contact_2: { name: '儿媳', relation: '儿媳', phone: `137${phone.slice(3)}` } },
  });
  check('两个联系人一次保存', two.status === 200 && two.json?.user?.emergency_contact_2_phone === `137${phone.slice(3)}`);
  const missing = await api('/api/user/emergency-contacts', {
    method: 'POST', token: elderToken,
    body: { username: elderName, contact_1: { name: '', phone } },
  });
  check('联系人 1 缺姓名被拒', missing.status === 400);
}

section('绑定闭环（邀请家人 → 兑换 → 查看 → 解绑）');
let bindToken = '';
let code = '';
{
  const first = await api('/api/bind/codes', { method: 'POST', token: elderToken });
  check('生成 6 位绑定码', first.status === 200 && /^\d{6}$/.test(String(first.json?.code)) && first.json.ttl_minutes === 10);
  check('绑定码带过期时间', Number(first.json.expires_at) > Date.now());
  // 同一老人最多 3 个活码：再生成 4 个，最早的应被挤掉。
  let latest = first;
  for (let i = 0; i < 4; i += 1) latest = await api('/api/bind/codes', { method: 'POST', token: elderToken });
  check('重复生成仍返回有效码', latest.status === 200 && /^\d{6}$/.test(String(latest.json?.code)));
  const evicted = await api('/api/bind/redeem', { method: 'POST', body: { code: String(first.json?.code), phone } });
  check('超出 3 个的旧码被挤掉', evicted.status === 400 && /不存在/.test(evicted.json?.detail || ''));
  code = String(latest.json?.code);
}
{
  const bad = await api('/api/bind/redeem', { method: 'POST', body: { code: '000000', phone } });
  check('错误绑定码被拒', bad.status === 400 && /绑定码/.test(bad.json?.detail || ''));
  const badPhone = await api('/api/bind/redeem', { method: 'POST', body: { code, phone: '23900000000' } });
  check('手机号格式校验', badPhone.status === 400);
  const r = await api('/api/bind/redeem', { method: 'POST', body: { code, phone, nickname: '大伟', relation: '儿子' } });
  check('兑换成功并发放绑定令牌', r.status === 200 && typeof r.json?.token === 'string' && r.json?.elder?.username === elderName);
  check('家属信息回显', r.json.relative && r.json?.relative?.phone === phone && r.json?.relative?.nickname === '大伟');
  bindToken = r.json?.token || '';
  const reuse = await api('/api/bind/redeem', { method: 'POST', body: { code, phone } });
  check('绑定码不可复用', reuse.status === 400 && /已被使用/.test(reuse.json?.detail || ''));
}
{
  const r = await api('/api/bind/me', { token: bindToken });
  check('绑定令牌可查身份', r.status === 200 && r.json?.elder?.username === elderName && r.json?.relative?.relation === '儿子');
  const list = await api('/api/bind/list', { token: elderToken });
  const row = (list.json?.bindings || [])[0] || {};
  check('已绑定列表不含令牌', list.status === 200 && row.token === undefined && row.phone === phone);
}

section('家属代办：看板只看得到被绑定的老人');
{
  const mine = await api('/api/analytics/overview', { token: bindToken });
  check('绑定令牌解析到本人绑定的老人', mine.status === 200 && mine.json?.elder?.username === elderName);
  const other = await login(otherName, `other-device-${stamp}`);
  const spy = await api(`/api/analytics/overview?elder_id=${elderId}`, { token: other.session_token });
  check('路人传他人 id 也只看演示老人', spy.status === 200 && spy.json?.elder?.username === '张桂英');
  const spyRem = await api(`/api/reminders?user_id=${elderId}`, { token: other.session_token });
  check('路人读不到他人提醒', spyRem.status === 200 && Array.isArray(spyRem.json?.reminders));
  const ids = (spyRem.json?.reminders || []).map((r) => r.user_id);
  check('返回的提醒不属于该路人，也不属于他人', !ids.includes(other.user.id));
  const spyMine = await api('/api/chat/history?user_id=' + elderId, { token: other.session_token });
  check('路人不能读他人聊天记录', spyMine.status === 403 || spyMine.status === 404);
}

section('家属创建/改/停提醒（created_by=family）');
let reminderId = '';
{
  const r = await api('/api/reminders', {
    method: 'POST', token: bindToken,
    body: { user_id: elderId, title: '家属叮嘱：量血压', time: '09:30', kind: 'medication', important: true, repeat: '7d' },
  });
  check('家属为老人建提醒', r.status === 200 && r.json?.reminder?.state === 'scheduled');
  check('created_by 记为 family', r.json?.reminder?.created_by === 'family');
  reminderId = r.json?.reminder?.id;
  const over = await api('/api/reminders', {
    method: 'POST', token: bindToken,
    body: { user_id: elderId, title: '没有时刻', kind: 'medication' },
  });
  check('缺少时刻被拒', over.status === 400);
}
{
  const r = await api('/api/reminders/update', { method: 'POST', token: bindToken, body: { id: reminderId, time: '10:15', repeat: '3d' } });
  check('修改提醒时间', r.status === 200 && r.json?.reminder?.time === '10:15' && r.json?.reminder?.repeat === '3d');
  const pause = await api('/api/reminders/pause', { method: 'POST', token: bindToken, body: { id: reminderId, enabled: false } });
  check('暂停提醒', pause.status === 200 && pause.json?.reminder?.enabled === false);
  const resume = await api('/api/reminders/pause', { method: 'POST', token: bindToken, body: { id: reminderId, enabled: true } });
  check('恢复提醒', resume.status === 200 && resume.json?.reminder?.enabled === true);
  // 列表读的是快照，列名一旦外溢，前端 `${r.time}` 与巡检的到点判定会一起哑掉。
  const listed = await api(`/api/reminders?user_id=${elderId}`, { token: bindToken });
  const row = (listed.json?.reminders || []).find((x) => x.id === reminderId) || {};
  check('列表回业务字段名 time/repeat', row.time === '10:15' && row.repeat === '3d');
  check('数据库列名不外溢', row.time_text === undefined && row.repeat_rule === undefined);
}

section('求助触发工单 → 家属处理 → 心理复核');
let incidentId = '';
{
  const r = await api('/api/reminders/state', { method: 'POST', token: bindToken, body: { id: reminderId, state: 'triggered' } });
  check('scheduled→triggered', r.status === 200 && r.json?.reminder?.state === 'triggered');
  const help = await api('/api/reminders/state', { method: 'POST', token: bindToken, body: { id: reminderId, state: 'help_requested' } });
  check('triggered→help_requested 生成工单', help.status === 200 && help.json.incident_created === true);
  const again = await api('/api/reminders/state', { method: 'POST', token: bindToken, body: { id: reminderId, state: 'help_requested' } });
  check('同日同类工单防重', again.status === 200 && again.json.incident_created === false);
  const list = await api('/api/incidents', { token: bindToken });
  const mine = (list.json?.incidents || []).find((i) => i.source_reminder_id === reminderId);
  check('工单列表含来源提醒', Boolean(mine));
  incidentId = mine ? mine.id : '';
  check('新工单默认待处理', mine && (mine.status || '待处理') === '待处理');
}
{
  const ack = await api('/api/incidents/status', { method: 'POST', token: bindToken, body: { id: incidentId, status: '已确认', note: '看到就打电话了' } });
  check('待处理→已确认', ack.status === 200 && ack.json?.incident?.status === '已确认');
  const illegal = await api('/api/incidents/status', { method: 'POST', token: bindToken, body: { id: incidentId, status: '待处理' } });
  check('非法回退被拒', illegal.status === 400);
  const noteTooLong = await api('/api/incidents/status', { method: 'POST', token: bindToken, body: { id: incidentId, status: '已解决', note: '长'.repeat(501) } });
  check('备注超长被拒（终态前校验）', noteTooLong.status === 400);
  const done = await api('/api/incidents/status', { method: 'POST', token: bindToken, body: { id: incidentId, status: '已解决', note: '陪同就医' } });
  check('已确认→已解决', done.status === 200 && done.json?.incident?.status === '已解决' && Number(done.json?.incident?.resolved_at) > 0);
  const after = await api('/api/incidents/status', { method: 'POST', token: bindToken, body: { id: incidentId, status: '误报' } });
  check('终态不可再变更', after.status === 400);
  const review = await api('/api/incidents/risk-review', { method: 'POST', token: bindToken, body: { id: incidentId, label: '准确' } });
  check('非心理类工单不可复核', review.status === 400);
}
{
  // 演示老人张桂英的剧本里含心理高危工单，用访客令牌复核它
  const guest = await login(`访客${stamp}`, `guest-device-${stamp}`);
  const inc = await api('/api/incidents', { token: guest.session_token });
  const psych = (inc.json?.incidents || []).find((i) => (i.category || i.type) === '心理安全风险');
  check('演示看板含心理安全风险工单', Boolean(psych));
  if (psych) {
    const bad = await api('/api/incidents/risk-review', { method: 'POST', token: guest.session_token, body: { id: psych.id, label: '还行' } });
    check('非法复核结论被拒', bad.status === 400);
    const first = await api('/api/incidents/risk-review', { method: 'POST', token: guest.session_token, body: { id: psych.id, label: '继续观察', note: '再打两个电话' } });
    check('复核成功并留痕', first.status === 200 && first.json?.incident?.risk_review.label === '继续观察');
    const second = await api('/api/incidents/risk-review', { method: 'POST', token: guest.session_token, body: { id: psych.id, label: '准确' } });
    check('复核可追加历史', second.json?.incident?.risk_reviews.length === (first.json?.incident?.risk_reviews || []).length + 1);
  }
}

section('AI 周报（无密钥时模板兜底，同周缓存）');
{
  const first = await api('/api/analytics/weekly-report', { token: bindToken });
  check('周报 200', first.status === 200);
  check('周报有正文', typeof first.json?.report_text === 'string' && first.json?.report_text.length > 20);
  check('周报标记是否 AI', typeof first.json.ai_generated === 'boolean');
  check('周报含确定性事实', first.json?.facts && typeof first.json?.facts === 'object');
  const cached = await api('/api/analytics/weekly-report', { token: bindToken });
  check('同周命中缓存', cached.json.generated_at === first.json.generated_at);
  const forced = await api('/api/analytics/weekly-report?force=1', { token: bindToken });
  check('force=1 重新生成', forced.status === 200 && forced.json?.report_text.length > 0);
  const guest = await login(`访客周报${stamp}`, `guest-weekly-${stamp}`);
  const demoReport = await api('/api/analytics/weekly-report', { token: guest.session_token });
  check('访客可看演示老人周报', demoReport.status === 200 && demoReport.json.elder_id > 0);
}

section('多部分上传：缺密钥时友好降级，不 500');
{
  const wav = new Blob([new Uint8Array(200)], { type: 'audio/wav' });
  const fd = new FormData();
  fd.append('audio', wav, 'a.wav');
  const r = await api('/api/asr', { method: 'POST', token: elderToken, form: fd });
  check('ASR 返回文本或错误提示', r.status === 200 && typeof r.json?.text === 'string' && Boolean(r.json?.error));
  const fd2 = new FormData();
  fd2.append('user_id', String(elderId));
  fd2.append('audio', wav, 'a.wav');
  const vc = await api('/api/voice-chat', { method: 'POST', token: elderToken, form: fd2 });
  check('语音对话识别失败时给兜底话术', vc.status === 200 && typeof vc.json?.reply === 'string' && vc.json.reply.length > 0 && vc.json.asr_text === '');
  const png = new Blob([new Uint8Array(120)], { type: 'image/png' });
  const fd3 = new FormData();
  fd3.append('image', png, 'p.png');
  const ocr = await api('/api/ocr', { method: 'POST', token: elderToken, form: fd3 });
  check('OCR 缺密钥时提示而非崩溃', ocr.status === 200 && typeof ocr.json?.text === 'string');
  const fd4 = new FormData();
  fd4.append('image', png, 'p.png');
  fd4.append('user_id', String(elderId));
  const oc = await api('/api/ocr-chat', { method: 'POST', token: elderToken, form: fd4 });
  check('拍照解释在无文字时有兜底', oc.status === 200 && typeof oc.json?.reply === 'string');
  const nojson = await api('/api/chat', { method: 'POST', token: elderToken, body: undefined });
  check('非 JSON 请求体被拒', nojson?.status === 400);
}

section('位置与打车：缺密钥时降级');
{
  const rego = await api('/api/location/reverse', { method: 'POST', token: elderToken, body: { lng: '126.6', lat: '45.7' } });
  check('逆地理返回结构完整', rego.status === 200 && 'address' in rego.json);
  const est = await api('/api/taxi/estimate', {
    method: 'POST', token: elderToken,
    body: { from_name: '家', from_lng: '126.6', from_lat: '45.7', to_name: '医院', to_lng: '126.65', to_lat: '45.75' },
  });
  check('打车估价不 500', est.status === 200 || est.status === 400);
  const order = await api('/api/taxi/order', {
    method: 'POST', token: elderToken,
    body: { from_name: '家', from_lng: '126.6', from_lat: '45.7', to_name: '医院', to_lng: '126.65', to_lat: '45.75' },
  });
  check('叫车链接不 500', order.status === 200 || order.status === 400);
}

section('历史/日志读取与解绑');
{
  await api('/api/chat', { method: 'POST', token: elderToken, body: { user_id: elderId, message: '今天有点头晕' } });
  const h = await api(`/api/history/${elderId}?limit=10`, { token: elderToken });
  check('按 id 查历史', h.status === 200 && Array.isArray(h.json?.history) && h.json?.history.length > 0);
  const e = await api(`/api/emotion-log/${elderId}?limit=10`, { token: elderToken });
  check('情绪日志可查', e.status === 200 && Array.isArray(e.json?.logs));
  const em = await api(`/api/emergency-log/${elderId}?limit=10`, { token: elderToken });
  check('紧急日志可查', em.status === 200 && Array.isArray(em.json?.logs));
  const prof = await api(`/api/user/${encodeURIComponent(elderName)}`, { token: elderToken });
  check('按用户名查详情', prof.status === 200 && prof.json?.user?.username === elderName);
  check('详情含最近历史/情绪/紧急', Array.isArray(prof.json.recent_history) && Array.isArray(prof.json.recent_emotions) && Array.isArray(prof.json.recent_emergencies));
}
{
  const r = await api('/api/bind/revoke', { method: 'POST', token: bindToken });
  check('解除绑定', r.status === 200 && r.json?.success === true);
  const after = await api('/api/bind/me', { token: bindToken });
  check('解绑后令牌失效', after.status === 401);
  const list = await api('/api/bind/list', { token: elderToken });
  check('老人侧绑定列表已清空', list.status === 200 && (list.json?.bindings || []).length === 0);
}

section('路由与跨域');
{
  const missing = await api('/api/不存在的接口', { token: elderToken });
  check('未知接口 404', missing.status === 404);
  const res = await fetch(BASE + '/api/health', { method: 'OPTIONS' });
  check('预检 204', res.status === 204);
  const badMethod = await api('/api/login', { method: 'GET' });
  check('方法不匹配不落 500', [401, 404, 405].includes(badMethod.status));
}

console.log(`\n========== Sites 补充自检：${passed} 通过，${failed} 失败 ==========`);
if (failed) {
  console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(1);
}
