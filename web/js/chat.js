/**
 * 胖墩儿 AI 智能体 — 对话交互逻辑
 */

// ==================== 全局状态 ====================
const Chat = {
  userId: null,
  username: '',
  sessionToken: '',
  apiBase: '',  // 运行时自动检测
};

// ==================== 登录状态 ====================
// 登录信息存 localStorage 而不是 sessionStorage：老人端 App 的 WebView 在
// onDestroy 里 destroy()，而 sessionStorage 是纯内存的、随渲染进程一起消失，
// 于是每次清后台或重启手机，老人都要重新登录一遍。location.js 的坐标缓存
// 早就是按"要跨会话保留"来存的，这里跟上。
const LOGIN_KEY = 'pangduner_user';
const DEVICE_KEY = 'pangduner_device_id';
const FONT_PREF_KEY = 'pangduner_font_size';
let fontChoiceTouched = false;

function currentDeviceId() {
  try {
    let value = localStorage.getItem(DEVICE_KEY);
    if (!value) {
      value = (crypto.randomUUID?.() || ('web-' + Date.now() + '-' + Math.random())).replace(/[^a-zA-Z0-9-]/g, '');
      localStorage.setItem(DEVICE_KEY, value);
    }
    return value;
  } catch (e) {
    return 'web-session-' + Date.now();
  }
}

function readLoggedInUser() {
  // 先读 localStorage，读不到再回退 sessionStorage——升级前已登录的会话还在
  // 那里，不查的话那批人会莫名其妙被登出一次。
  for (const store of [localStorage, sessionStorage]) {
    try {
      const raw = store.getItem(LOGIN_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) { /* 隐私模式下访问 storage 可能直接抛异常 */ }
  }
  return null;
}

function rememberLoggedInUser(user) {
  try { localStorage.setItem(LOGIN_KEY, JSON.stringify(user)); } catch (e) {}
  // 清掉 sessionStorage 里的旧副本：留着它，等 localStorage 被清空时它会
  // "复活"出一个更早的账号。
  try { sessionStorage.removeItem(LOGIN_KEY); } catch (e) {}
  tellNativeWhoWeAre(user && user.username);
}

function forgetLoggedInUser() {
  try { localStorage.removeItem(LOGIN_KEY); } catch (e) {}
  try { sessionStorage.removeItem(LOGIN_KEY); } catch (e) {}
}

/**
 * 把登录名交给原生层（老人端 App）。
 *
 * 为什么需要：云端按用户名（external_user_id）建老人档案，而 App 不知道手机的
 * 主人叫什么——它只知道自己的设备 ID。不知道名字就只能猜 elder_id，「邀请家人」
 * 会把家人绑到别人家的档案上。这里是那个名字唯一的来源。
 *
 * 在普通浏览器里打开时没有这个桥，静默跳过。
 */
function tellNativeWhoWeAre(username) {
  try {
    const bridge = window.PangdunerNative;
    if (bridge && typeof bridge.setUsername === 'function') {
      bridge.setUsername(String(username || ''));
    }
  } catch (e) {}
}

/**
 * 告诉原生层"这个人退出了"。
 *
 * 只清网页这边的 localStorage 是不够的：原生层另存了一份名字和凭据，
 * 不同步清掉的话，老人以为退了，家人再点「邀请家人」却仍然绑在上一个人身上。
 * 普通浏览器里没有这个桥，静默跳过。
 */
function tellNativeSignOut() {
  try {
    const bridge = window.PangdunerNative;
    if (bridge && typeof bridge.signOut === 'function') {
      bridge.signOut();
    }
  } catch (e) {}
}

// ==================== 初始化 ====================
document.addEventListener('DOMContentLoaded', () => {
  // 自动检测 API 地址：本地直连后端，公网同源请求
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1') {
    // 端口跟着页面自己的端口走，不写死 8765：本地前端和后端本来就是同一台机器，
    // 用 PANGDUNER_PORT 换个端口起服务时，写死会让页面上的接口全部打空。
    // （公网走 https 域名，不会进这个分支。）
    Chat.apiBase = `http://${host}:${window.location.port || 8765}`;
  } else {
    // 公网统一由当前站点的 HTTPS/Nginx 转发，避免浏览器拦截混合内容，
    // 同时不向客户端暴露内部服务端口。
    Chat.apiBase = '';
  }

  // 检查是否已登录
  const savedUser = readLoggedInUser();
  if (savedUser) {
    if (!savedUser._sessionToken) {
      forgetLoggedInUser();
      if (window.location.pathname.endsWith('/chat.html')) {
        window.location.href = '/index.html';
        return;
      }
    }
    if (savedUser._sessionToken) {
      Chat.userId = savedUser.id;
      Chat.username = savedUser.username;
      Chat.sessionToken = savedUser._sessionToken;
      // 名字也交给原生层：App 可能刚重装过（原生凭据没了）而网页还留着登录态，
      // 这时只有这里能把它补回去。
      tellNativeWhoWeAre(Chat.username);
    }
  }

  // 登录前也使用老人自己选过的字号；没有单独选择时回退到账号设置，再回退标准字号。
  let preferredFontSize = savedUser && savedUser.font_size;
  try { preferredFontSize = localStorage.getItem(FONT_PREF_KEY) || preferredFontSize; } catch (e) {}
  applyFontSize(preferredFontSize || 24);

  // 加载历史聊天记录
  loadChatHistory();
  initializeNewInterface();

  // 滚动条只在用户滚动消息时短暂显示，轨道始终透明
  const messagesArea = document.getElementById('messagesArea');
  if (messagesArea) {
    let scrollbarTimer;
    messagesArea.addEventListener('scroll', () => {
      messagesArea.classList.add('is-scrolling');
      clearTimeout(scrollbarTimer);
      scrollbarTimer = setTimeout(() => messagesArea.classList.remove('is-scrolling'), 700);
    }, { passive: true });
  }
});

let prototypeCode = '';

function initializeNewInterface() {
  const date = new Date();
  const dateEl = document.getElementById('todayDate');
  const weekdayEl = document.getElementById('todayWeekday');
  const greetingEl = document.getElementById('timeGreeting');
  if (dateEl) dateEl.textContent = `${date.getMonth() + 1}月${date.getDate()}日`;
  if (weekdayEl) weekdayEl.textContent = `星期${'日一二三四五六'[date.getDay()]}`;
  if (greetingEl) {
    const hour = date.getHours();
    greetingEl.textContent = `${hour < 11 ? '上午好' : hour < 18 ? '下午好' : '晚上好'}，今天过得怎么样？`;
  }
  const toggle = document.getElementById('largeTextToggle');
  if (toggle) toggle.addEventListener('change', () => {
    chooseLoginFontSize(toggle.checked ? 28 : 24);
  });
  const cards = document.getElementById('contactCards');
  if (cards) cards.innerHTML = [1, 2].map((n) => `
    <section class="onboarding-card contact-card">
      <h2>联系人 ${n}${n === 2 ? '<small>（可选）</small>' : ''}</h2>
      <label class="inline-field"><span>姓名</span><input id="contactName${n}" type="text" placeholder="请输入姓名" autocomplete="name"></label>
      <label class="inline-field"><span>关系</span><select id="contactRelation${n}"><option value="">请选择与您的关系</option><option>子女</option><option>配偶</option><option>亲属</option><option>朋友</option><option>监护人</option></select></label>
      <label class="inline-field"><span>手机号</span><input id="contactPhone${n}" type="tel" inputmode="numeric" maxlength="11" placeholder="请输入手机号" autocomplete="tel"></label>
    </section>`).join('');
}

function requestLoginCode() {
  const phone = document.getElementById('loginPhone')?.value.trim() || '';
  if (!/^1\d{10}$/.test(phone)) { showError('请输入正确的 11 位手机号'); return; }
  prototypeCode = String(Math.floor(100000 + Math.random() * 900000));
  sessionStorage.setItem('pangduner_prototype_code', prototypeCode);
  document.getElementById('codeHint').textContent = `原型验证码：${prototypeCode}。正式上线前将接入短信服务。`;
  showError('');
}

/**
 * 当前是「登录」还是「注册」。
 *
 * 这两者**共用同一张表**：手机号 + 验证码两者都要，区别只在"要不要顺手建档案"。
 * 服务端的 `/api/login` 本来就是"没有就建、有就登"（见 user_manager.login_or_register），
 * 所以不做两条后端路径，只决定**页面显示哪些字段**和**要不要写档案**。
 *
 * 以前没有这个开关，登录页一上来就把姓名/年龄/城市全摆出来、标题还写着
 * 「首次使用，完善信息」——老用户看到的是一张注册表，会以为自己走错了地方。
 */
let authMode = 'login';

function setAuthMode(mode) {
  authMode = mode === 'register' ? 'register' : 'login';
  const register = authMode === 'register';
  document.getElementById('profileCard')?.classList.toggle('hidden', !register);
  document.getElementById('loginTitle')?.replaceChildren(register ? '第一次用胖墩儿' : '欢迎回来');
  document.getElementById('loginSubtitle')?.replaceChildren(register
    ? '填好这几项，胖墩儿就能一直陪着您'
    : '输入手机号，接着跟胖墩儿聊');
  document.getElementById('submitButton')?.replaceChildren(register ? '注册并进入　→' : '登录并进入　→');
  document.getElementById('switchModeButton')?.replaceChildren(register
    ? '已经有账号？直接登录'
    : '第一次用？注册新账号');
  showError('');
}

function toggleAuthMode() {
  setAuthMode(authMode === 'register' ? 'login' : 'register');
}

async function submitAuth() {
  const phone = document.getElementById('loginPhone')?.value.trim() || '';
  const code = document.getElementById('loginCode')?.value.trim() || '';
  const expected = prototypeCode || sessionStorage.getItem('pangduner_prototype_code');
  if (!/^1\d{10}$/.test(phone)) return showError('请输入正确的 11 位手机号');
  if (!expected || code !== expected) return showError('请先获取并输入正确的原型验证码');
  const register = authMode === 'register';
  // 姓名只有注册时才问。老用户重登不该被要求把资料再填一遍——那正是"登录页看着像注册页"的来源。
  const name = register ? (document.getElementById('profileName')?.value.trim() || '') : '';
  if (register && !name) return showError('请输入您的姓名');
  try {
    // 登录时 nickname 传空串是安全的：服务端在用户已存在时**根本不看这个字段**，
    // 只在新注册时拿它做显示名（user_manager.login_or_register:18-27），不会覆盖已有的名字。
    const result = await api('/api/login', { username: phone, nickname: name, device_id: currentDeviceId() });
    Chat.sessionToken = result.session_token;
    if (register) {
      const profileResult = await api('/api/user/profile', {
        username: phone,
        nickname: name,
        age_group: document.getElementById('profileAge').value,
        city: document.getElementById('profileCity').value.trim(),
        font_size: currentFontSize,
      });
      if (profileResult.user) result.user = profileResult.user;
    }
    Chat.userId = result.user.id; Chat.username = result.user.username;
    // 登录页主动改过字号，就把这次选择同步到账号；没改过则继续尊重账号原设置。
    if (!register && fontChoiceTouched) {
      result.user.font_size = currentFontSize;
      await api('/api/user/settings', { username: Chat.username, font_size: currentFontSize }).catch(() => {});
    } else if (result.user.font_size) {
      applyFontSize(result.user.font_size);
    }
    result.user._sessionToken = result.session_token;
    rememberLoggedInUser(result.user);
    result.need_emergency_setup ? showEmergencySetup() : (window.location.href = '/chat.html');
  } catch (e) { showError('登录失败：' + e.message); }
}

function familyAssistLogin() {
  showError('家人协助登录将在家庭绑定 API 完成后开放。目前请使用本人手机号进入。');
}

async function saveEmergencyContacts() {
  const name = document.getElementById('contactName1').value.trim();
  const phone = document.getElementById('contactPhone1').value.trim();
  if (!name || !/^1\d{10}$/.test(phone)) return alert('请完整填写联系人 1 的姓名和手机号');
  const contact2 = {
    name: document.getElementById('contactName2').value.trim(),
    relation: document.getElementById('contactRelation2').value,
    phone: document.getElementById('contactPhone2').value.trim(),
  };
  if ((contact2.name || contact2.relation || contact2.phone) &&
      (!contact2.name || !/^1\d{10}$/.test(contact2.phone))) {
    return alert('联系人 2 已填写部分信息，请补全姓名和正确手机号，或全部留空');
  }
  try {
    await api('/api/user/emergency-contacts', {
      username: Chat.username,
      contact_1: { name, relation: document.getElementById('contactRelation1').value, phone },
      contact_2: contact2,
    });
    window.location.href = '/chat.html';
  } catch (e) { alert('保存失败：' + e.message); }
}

function skipEmergencyContacts() {
  if (confirm('跳过后，紧急情况下将无法一键联系家人。确定暂时跳过吗？')) window.location.href = '/chat.html';
}

function confirmEmergencyCall() {
  const phone = document.getElementById('contactPhone1')?.value.trim();
  if (!phone) return alert('请先填写联系人 1 的手机号');
  if (confirm(`确定呼叫联系人 1（${phone}）吗？`)) window.location.href = `tel:${phone}`;
}

function openMoreFunctions() { document.getElementById('moreFunctionsModal')?.classList.remove('hidden'); }
function closeMoreFunctions() { document.getElementById('moreFunctionsModal')?.classList.add('hidden'); }

/**
 * 退出登录。登录态现在存在 localStorage 里，不再随关掉 App 而消失，
 * 所以必须显式给一个出口——否则名字一旦输错（比如把"张桂英"打成"张桂兰"），
 * 老人就被永久锁在那个名字上了。
 *
 * 文案与原生「我的」页的「退出登录」保持一致：都保证**提醒不会被删**。
 * 真正会删提醒的那条路在原生页面的「换个人登」，不放在这里——网页上一句话
 * 说不清"删了找不回来"的后果。
 */
function switchUser() {
  if (!confirm('退出以后需要重新输入名字，已经设好的提醒不受影响。\n\n要退出吗？')) return;
  tellNativeSignOut();
  forgetLoggedInUser();
  window.location.href = '/index.html';
}

// ==================== API 封装 ====================
async function api(path, body) {
  const url = Chat.apiBase + path;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(Chat.sessionToken ? { 'Authorization': 'Bearer ' + Chat.sessionToken } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时');
    throw e;
  } finally {
    clearTimeout(timeout);
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/api/login' && path !== '/api/voice-login') {
      forgetLoggedInUser();
      Chat.sessionToken = '';
      window.location.href = '/index.html';
    }
    throw new Error(err.detail || `请求失败 (${res.status})`);
  }
  return res.json();
}

// ==================== 登录 ====================
async function doLogin() {
  const input = document.getElementById('loginUsername');
  const username = input.value.trim();
  if (!username) {
    input.style.borderColor = '#C0392B';
    input.placeholder = '请在这里输入你的名字';
    return;
  }
  input.style.borderColor = '';

  try {
    const result = await api('/api/login', { username, nickname: username, device_id: currentDeviceId() });
    Chat.userId = result.user.id;
    Chat.username = result.user.username;
    Chat.sessionToken = result.session_token;
    result.user._sessionToken = result.session_token;
    rememberLoggedInUser(result.user);

    if (result.need_emergency_setup) {
      showEmergencySetup();
    } else {
      window.location.href = '/chat.html';
    }
  } catch (e) {
    showError('登录失败：' + e.message);
  }
}

async function doVoiceLogin() {
  const btn = document.getElementById('btnVoiceLogin');
  btn.classList.add('listening');
  showError('');

  try {
    const text = await Voice.startListening();
    btn.classList.remove('listening');
    if (!text) {
      showError('没有听到声音，请在输入框里输入你的名字');
      return;
    }

    // 显示识别结果
    document.getElementById('loginUsername').value = text;

    const result = await api('/api/voice-login', { text, device_id: currentDeviceId() });
    if (result.error) {
      showError(result.error + '\n\n听到你说的是：「' + text + '」');
      return;
    }

    Chat.userId = result.user.id;
    Chat.username = result.user.username;
    Chat.sessionToken = result.session_token;
    result.user._sessionToken = result.session_token;
    rememberLoggedInUser(result.user);

    if (result.need_emergency_setup) {
      showEmergencySetup();
    } else {
      window.location.href = '/chat.html';
    }
  } catch (e) {
    btn.classList.remove('listening');
    showError('语音识别失败，请在输入框里输入你的名字');
  }
}

// ==================== 紧急联系人设置 ====================
function showEmergencySetup() {
  document.getElementById('loginSection').classList.add('hidden');
  document.getElementById('setupSection').classList.remove('hidden');
}

async function saveEmergencyContact() {
  const name = document.getElementById('emergencyName').value.trim();
  const phone = document.getElementById('emergencyPhone').value.trim();

  if (!name) { alert('请输入紧急联系人姓名'); return; }
  if (!phone) { alert('请输入紧急联系人电话'); return; }

  try {
    await api('/api/user/emergency-contact', {
      username: Chat.username,
      contact_name: name,
      contact_phone: phone,
    });
    window.location.href = '/chat.html';
  } catch (e) {
    alert('保存失败：' + e.message);
  }
}

// ==================== 对话 ====================
async function sendMessage() {
  const input = document.getElementById('msgInput');
  const text = input.value.trim();
  if (!text || !Chat.userId) return;
  input.value = '';

  // 打车流程中：拦截消息走打车逻辑
  if (window._taxiWaitingForDest) {
    Taxi._lastDest = text;
    await Taxi.handleDestination(text);
    return;
  }
  if (window._taxiChoosingVehicle) {
    await Taxi.handleChoice(text);
    return;
  }
  if (window._taxiConfirmingOrder || window._taxiRideReady) {
    await Taxi.handleOrderFollowup(text);
    return;
  }

  await processMessage(text);
}

function sendQuickPrompt(text) {
  if (!text || !Chat.userId) return;
  const chips = document.querySelector('.suggestion-chips');
  if (chips) chips.remove();
  processMessage(text);
}

function toggleQuickActions() {
  const actions = document.getElementById('moreActions');
  const button = document.querySelector('.more-button');
  if (!actions || !button) return;
  const collapsed = actions.classList.toggle('collapsed');
  button.setAttribute('aria-expanded', String(!collapsed));
}

let voicePressActive = false;
let voiceStartPromise = null;

async function _beginVoicePress(event) {
  event.preventDefault();
  if (voicePressActive || voiceStartPromise) return;
  voicePressActive = true;
  event.currentTarget.setPointerCapture?.(event.pointerId);
  voiceStartPromise = sendVoiceMessage();
  await voiceStartPromise;
  voiceStartPromise = null;
  // 用户在系统权限框出现期间已经松手：权限回来后立即收尾，不留下后台录音。
  if (!voicePressActive) await _finishVoiceRecording(document.getElementById('btnVoice'));
}

async function _endVoicePress(event) {
  event.preventDefault();
  voicePressActive = false;
  if (voiceStartPromise) {
    await voiceStartPromise;
    voiceStartPromise = null;
  }
  await _finishVoiceRecording(document.getElementById('btnVoice'));
}

document.addEventListener('DOMContentLoaded', () => {
  const button = document.getElementById('btnVoice');
  if (!button) return;
  button.addEventListener('pointerdown', _beginVoicePress);
  button.addEventListener('pointerup', _endVoicePress);
  button.addEventListener('pointercancel', _endVoicePress);
});

async function sendVoiceMessage() {
  if (!Chat.userId) return;
  const btn = document.getElementById('btnVoice');
  const input = document.getElementById('msgInput');

  // 主路径: MediaRecorder → 服务端 ASR
  if (Voice.supportsRecording()) {
    btn.classList.add('listening');
    input.placeholder = '正在听您说话…';

    try {
      await Voice.startRecording();
      // startRecording 返回后，await stopRecording 在 _finishVoiceRecording 中
    } catch (e) {
      btn.classList.remove('listening');
      input.placeholder = '在这里输入要说的话';
      if (e.message === 'not-allowed') {
        return _fallbackToSpeechRecognition(btn);
      }
      appendMessage('assistant', '麦克风没打开，请检查浏览器权限设置。');
    }
    return;
  }

  // 回退路径: 浏览器 SpeechRecognition
  await _fallbackToSpeechRecognition(btn);
}

async function _finishVoiceRecording(btn) {
  if (!Voice.isRecording) return;

  btn.classList.remove('listening');
  const input = document.getElementById('msgInput');
  input.placeholder = '正在识别您说的话…';

  let wavBlob;
  try {
    wavBlob = await Voice.stopRecording();
  } catch (e) {
    input.placeholder = '在这里输入要说的话';
    return;
  }

  if (!wavBlob || wavBlob.size < 100) {
    input.placeholder = '在这里输入要说的话';
    return;
  }

  // 第一步: ASR 识别 → 立刻显示用户说的话
  let asrResult;
  try {
    asrResult = await _apiAsr(wavBlob);
  } catch (e) {
    input.placeholder = '在这里输入要说的话';
    appendMessage('assistant', '语音发送失败了，要不打字试试？');
    scrollToBottom();
    return;
  }

  input.placeholder = '在这里输入要说的话';

  if (asrResult.error) {
    appendMessage('assistant', asrResult.error);
    scrollToBottom();
    return;
  }

  const text = (asrResult.text || '').trim();
  if (!text) {
    appendMessage('assistant', '胖墩儿没听清楚，你再说一遍好不好？\n\n（小提示：按住话筒按钮，说完一句话再松开）');
    scrollToBottom();
    return;
  }
  if (text.length > 1000) {
    appendMessage('assistant', '一次说得有点多，我们分几次慢慢说。每次最多可以输入1000个字。');
    scrollToBottom();
    return;
  }

  if (await routeLocalCapability(text)) return;

  input.value = text;
  await processMessage(text);
}

async function _apiAsr(audioBlob) {
  const formData = new FormData();
  formData.append('audio', audioBlob, 'recording.wav');

  const url = Chat.apiBase + '/api/asr';
  const res = await fetch(url, { method: 'POST', body: formData });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `请求失败 (${res.status})`);
  }
  return res.json();
}

async function _fallbackToSpeechRecognition(btn) {
  btn.classList.add('listening');
  try {
    const text = await Voice.startListening();
    btn.classList.remove('listening');
    if (text) {
      document.getElementById('msgInput').value = text;
      await processMessage(text);
    }
  } catch (e) {
    btn.classList.remove('listening');
    let errMsg = '语音识别没成功，要不打字试试？';
    if (e.message === 'not-allowed') {
      errMsg = '麦克风没打开，请点击浏览器地址栏旁边的小锁图标，允许使用麦克风';
    } else if (e.message === 'network') {
      errMsg = '网络不通，语音识别需要联网，请检查网络连接';
    }
    appendMessage('assistant', errMsg);
    scrollToBottom();
  }
}

async function processMessage(text) {
  text = String(text || '').trim();
  if (!text) return;
  if (text.length > 1000) {
    appendMessage('assistant', '一次说得有点多，我们分几次慢慢说。每次最多可以输入1000个字。');
    scrollToBottom();
    return;
  }

  // 打车流程中：拦截消息走打车逻辑
  if (window._taxiWaitingForDest) {
    Taxi._lastDest = text;
    await Taxi.handleDestination(text);
    return;
  }
  if (window._taxiChoosingVehicle) {
    await Taxi.handleChoice(text);
    return;
  }

  if (window._taxiConfirmingOrder || window._taxiRideReady) {
    await Taxi.handleOrderFollowup(text);
    return;
  }

  if (await handlePendingCapabilityConfirmation(text)) return;

  if (await routeLocalCapability(text)) return;

  // 显示用户消息
  appendMessage('user', text);
  scrollToBottom();

  // 显示"正在输入"
  const typingId = showTyping();

  try {
    const result = await api('/api/chat', {
      user_id: Chat.userId,
      message: text,
      location: getCoarseChatLocation(),
    });

    removeTyping(typingId);

    // 显示 AI 回复
    appendMessage('assistant', result.reply, result.emotion);

    // 语音播报（非紧急时）
    if (!result.is_emergency) {
      Voice.speak(result.reply);
    }

    // 紧急情况：触发前端警报
    if (result.is_emergency && result.emergency) {
      Emergency.show(result.emergency);
    }

    scrollToBottom();
  } catch (e) {
    removeTyping(typingId);
    appendMessage('assistant', '哎呀，胖墩儿刚才走神了，你再说一遍好不好？');
  }
}

/**
 * 高影响操作由确定性规则和现有界面执行，绝不让大模型自行拨号或下单。
 * 所有拨号、车型选择和最终跳转仍保留老人可见的确认步骤。
 */
async function routeLocalCapability(text) {
  const normalized = String(text || '').trim();
  const taxiIntent = /(?:帮我|给我|替我|我要|我想|麻烦你|请你).{0,20}(?:叫|打)(?:一|个|辆)?(?:辆)?车/.test(normalized)
    || /^(?:叫|打)(?:一|个|辆)?(?:辆)?车/.test(normalized);
  if (taxiIntent) {
    appendMessage('user', normalized);
    scrollToBottom();
    const destinationMatch = normalized.match(/(?:打车|叫车|叫辆车|打辆车|打个车)(?:去|到)(.+)$/);
    const sameTurnDestination = destinationMatch ? cleanDestination(destinationMatch[1]) : '';
    const recentDestination = sameTurnDestination || findRecentDestination();
    if (recentDestination) {
      window._taxiDestinationToConfirm = recentDestination;
      const prompt = '您刚才说想去“' + recentDestination + '”，是要打车去这里吗？请说“是”或“不是”。';
      appendMessage('assistant', prompt);
      Voice.speak(prompt);
      scrollToBottom();
    } else {
      await Taxi.start();
    }
    return true;
  }

  const callIntent = /^(?:请|麻烦|帮我|我要|我想|给我)?(?:给.{0,8})?(?:打|拨)(?:个)?电话/.test(normalized)
    || /^(?:请|麻烦|帮我)?联系(?:一下)?(?:家人|儿子|女儿|老伴)/.test(normalized);
  if (callIntent) {
    appendMessage('user', normalized);
    appendMessage('assistant', '好的，我先帮您找到已经设置的家人。拨号前还会请您确认，不会直接打出去。');
    Voice.speak('好的，我先帮您找到已经设置的家人。拨号前还会请您确认。');
    scrollToBottom();
    await Emergency.quickCall();
    return true;
  }

  return false;
}

async function handlePendingCapabilityConfirmation(text) {
  const pendingDestination = String(window._taxiDestinationToConfirm || '').trim();
  if (!pendingDestination) return false;

  const normalized = String(text || '').trim();
  appendMessage('user', normalized);
  scrollToBottom();

  if (/^(?:是|是的|对|对的|没错|好|好的|可以|嗯|就去)(?:[，。！! ]|$)/.test(normalized)) {
    window._taxiDestinationToConfirm = '';
    await Taxi.start(pendingDestination);
    return true;
  }

  if (/^(?:不是|不对|不要|换一个|换个)(?:[，。！! ]|$)/.test(normalized)) {
    window._taxiDestinationToConfirm = '';
    await Taxi.start();
    return true;
  }

  const replacement = extractDestination(normalized);
  if (replacement) {
    window._taxiDestinationToConfirm = '';
    await Taxi.start(replacement);
    return true;
  }

  const reminder = '我再确认一下：是去“' + pendingDestination + '”吗？请说“是”，或者告诉我新的目的地。';
  appendMessage('assistant', reminder);
  Voice.speak(reminder);
  scrollToBottom();
  return true;
}

function findRecentDestination() {
  const bubbles = Array.from(document.querySelectorAll('.msg-row.user .msg-bubble'));
  for (let i = bubbles.length - 1; i >= Math.max(0, bubbles.length - 6); i -= 1) {
    const destination = extractDestination(bubbles[i].textContent || '');
    if (destination) return destination;
  }
  return '';
}

function extractDestination(text) {
  const match = String(text || '').match(/(?:想去|要去|准备去|打算去|到|去)([^，。！？,.!?]{1,30})/);
  return match ? cleanDestination(match[1]) : '';
}

function cleanDestination(text) {
  return String(text || '')
    .trim()
    .replace(/[，, ]*(?:请|麻烦)?(?:你)?(?:帮我|给我|替我)?(?:叫|打)(?:一|个|辆)?(?:辆)?车.*$/g, '')
    .replace(/(?:看看|看病|一趟|一下|办事|玩玩|吧|呀|啊)$/g, '')
    .trim()
    .slice(0, 30);
}

function getCoarseChatLocation() {
  if (typeof LocationBar === 'undefined' || !LocationBar.ready || !LocationBar.address) return '';
  const city = String(LocationBar.address.city || '').trim();
  const district = String(LocationBar.address.district || '').trim();
  return (city + district).slice(0, 80);
}

// ==================== 消息渲染 ====================
function appendMessage(role, content, emotion) {
  const area = document.getElementById('messagesArea');
  const row = document.createElement('div');
  row.className = `msg-row ${role}`;

let avatar;
if (role === 'user') {
    avatar = '您';
} else if (role === 'emergency') {
    avatar = '急';
} else {
    avatar = '<img src="/pangdun-avatar-v2.png" alt="胖墩儿">';
}

  const safeContent = String(content || '').trim() ||
    (role === 'assistant' ? '我刚才没组织好语言，请再和我说一次。' : '');
  let bubbleContent = renderSafeMarkdown(safeContent);

  // 添加情绪标签
  if (emotion && emotion.has_emotion && emotion.level !== 'normal') {
    const cls = emotion.level === '轻度' ? 'light' : emotion.level === '中度' ? 'medium' : 'heavy';
    const labels = { '轻度': '轻微低落', '中度': '需要关怀', '重度': '需要关怀', 'emergency': '紧急' };
    bubbleContent += `<br><span class="msg-emotion-tag ${cls}">${labels[emotion.level] || ''}</span>`;
  }

  const sender = role === 'emergency' ? '<div class="msg-sender">紧急提醒</div>' : '';
  row.innerHTML = `
    <div class="msg-avatar">${avatar}</div>
    <div class="msg-content">
      ${sender}
      <div class="msg-bubble">${bubbleContent}</div>
    </div>
  `;
  area.appendChild(row);
}

/**
 * 聊天消息只支持老人真正用得到的 Markdown 子集。先整体转义，再转换标记，
 * 因此模型即使返回 HTML 也只能按文字显示，不会获得执行页面脚本的机会。
 */
function renderSafeMarkdown(content) {
  // 大模型有时把换行写成正文里实实在在的两个字符 “\n”，展示层先还原成真换行（气泡是 pre-wrap）。
  const normalized = String(content || '')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\[nr]/g, '\n')
    .replace(/\\t/g, '\t');
  return escapeHtml(normalized)
    .replace(/\*\*([^*\n][^*]*?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n][^_]*?)__/g, '<strong>$1</strong>')
    .replace(/~~([^~\n][^~]*?)~~/g, '<s>$1</s>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>');
}

function showTyping(msg) {
  const area = document.getElementById('messagesArea');
  const row = document.createElement('div');
  row.className = 'msg-row assistant';
  row.id = 'typing-' + Date.now();
  row.innerHTML = `
    <div class="msg-avatar"><img src="/pangdun-avatar-v2.png" alt="胖墩儿"></div>
    <div class="msg-content">
      <div class="msg-bubble typing-bubble">${msg || '胖墩儿正在想……'}</div>
    </div>
  `;
  area.appendChild(row);
  scrollToBottom();
  return row.id;
}

function removeTyping(id) {
  const el = document.getElementById(id);
  if (el) el.remove();
}

function scrollToBottom() {
  const area = document.getElementById('messagesArea');
  setTimeout(() => { area.scrollTop = area.scrollHeight; }, 50);
}

// ==================== 字体大小切换 ====================
let currentFontSize = 24;
function applyFontSize(size) {
  const requested = Number(size);
  const safeSize = requested <= 24 ? 24 : requested <= 28 ? 28 : 32;
  currentFontSize = safeSize;
  const scale = safeSize / 24;
  document.documentElement.style.setProperty('--font-scale', scale);
  try { localStorage.setItem(FONT_PREF_KEY, String(safeSize)); } catch (e) {}
  const label = document.getElementById('fontSizeLabel');
  if (label) {
    const names = { 24: '标准', 28: '大字', 32: '超大字' };
    label.textContent = names[safeSize];
  }
  syncLoginFontUi(safeSize);
}

function syncLoginFontUi(size) {
  document.querySelectorAll('.login-font-options button').forEach((button) => {
    const active = Number(button.dataset.fontSize) === Number(size);
    button.classList.toggle('on', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const toggle = document.getElementById('largeTextToggle');
  if (toggle) toggle.checked = Number(size) >= 28;
  const state = document.getElementById('largeTextState');
  if (state) state.textContent = Number(size) >= 32 ? '超大字' : Number(size) >= 28 ? '已开启' : '未开启';
}

function chooseLoginFontSize(size) {
  fontChoiceTouched = true;
  applyFontSize(size);
}

function toggleFontSize() {
  currentFontSize = currentFontSize >= 32 ? 24 : currentFontSize + 4;
  applyFontSize(currentFontSize);

  // 持久化
  if (Chat.username) {
    api('/api/user/settings', { username: Chat.username, font_size: currentFontSize }).catch(() => {});
  }
}

// ==================== 音量调节 ====================
function adjustVolume(delta) {
  const newVol = Math.round((Voice.volume + delta) * 10) / 10;
  Voice.setVolume(newVol);
  const label = document.getElementById('volumeLabel');
  if (label) label.textContent = '音量' + Math.round(newVol * 100) + '%';

  if (Chat.username) {
    api('/api/user/settings', { username: Chat.username, volume: newVol }).catch(() => {});
  }
}

// ==================== 工具函数 ====================
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function showError(msg) {
  const el = document.getElementById('loginError');
  if (el) el.textContent = msg;
}

// ==================== 历史记录加载 ====================
async function loadChatHistory() {
  if (!Chat.userId) return;
  try {
    const url = Chat.apiBase + '/api/chat/history?user_id=' + Chat.userId + '&limit=20';
    const res = await fetch(url, { headers: { 'Authorization': 'Bearer ' + Chat.sessionToken } });
    if (!res.ok) return;
    const result = await res.json();
    if (!result.history || result.history.length === 0) return;

    // 逐条渲染（API 返回 ASC=早→新，appendChild 按序插入后早在上面、新在下面）
    for (const msg of result.history) {
      if (msg.is_emergency) {
        appendMessage('emergency', msg.content, null);
      } else {
        appendMessage(msg.role, msg.content, null);
      }
    }
    // 滚到底部看最新消息
    scrollToBottom();
    console.log('[胖墩儿] 已加载', result.history.length, '条历史记录');
  } catch (e) {
    console.log('[胖墩儿] 历史记录加载失败:', e.message);
  }
}

// 回车发送
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && document.activeElement?.id === 'msgInput') {
    sendMessage();
  }
  if (e.key === 'Enter' && document.activeElement?.id === 'loginUsername') {
    doLogin();
  }
});

// ==================== 拍照识字 ====================
function sendImageMessage() {
  if (!Chat.userId) return;
  const input = document.getElementById('imageInput');
  if (input) input.click();
}

async function _handleImagePicked(fileInput) {
  const file = fileInput.files[0];
  if (!file || !Chat.userId) return;

  const button = document.getElementById('btnOCR');
  if (button) button.disabled = true;
  // 图片识字是工具操作，不是老人说出的一句话。
  const ocrCardId = appendOcrCard('正在识别图片里的文字…');
  scrollToBottom();

  const typingId = showTyping('胖墩儿正在看图片...');
  const slowTimer = setTimeout(() => {
    updateOcrCard(ocrCardId, '图片已经收到，正在仔细识别，请稍等…');
  }, 8000);

  try {
    const formData = new FormData();
    formData.append('image', file);
    formData.append('user_id', Chat.userId);

    const url = Chat.apiBase + '/api/ocr-chat';
    const controller = new AbortController();
    const requestTimeout = setTimeout(() => controller.abort(), 45000);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + Chat.sessionToken },
      body: formData,
      signal: controller.signal,
    });
    clearTimeout(requestTimeout);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || '请求失败');
    }
    const result = await res.json();
    removeTyping(typingId);

    const count = (result.ocr_text || '').trim().length;
    updateOcrCard(
      ocrCardId,
      count ? `识字完成 · 共识别 ${count} 个字` : '图片中没有识别到清楚的文字',
      result.ocr_text,
    );

    // 显示 AI 解释
    appendMessage('assistant', result.reply, result.emotion);

    if (!result.is_emergency) {
      Voice.speak(result.reply);
    }
    if (result.is_emergency && result.emergency) {
      Emergency.show(result.emergency);
    }
    scrollToBottom();
  } catch (e) {
    removeTyping(typingId);
    const timedOut = e && e.name === 'AbortError';
    updateOcrCard(
      ocrCardId,
      timedOut ? '等待时间太久，已停止本次识别' : '这张照片没有识别成功',
      '',
      true,
    );
    appendMessage('assistant', timedOut
      ? '这次识字等得太久了，没有让您一直等。请重新拍一张，我再帮您看看。'
      : '照片没识别成功，要不换个角度再拍一张？');
    scrollToBottom();
  } finally {
    clearTimeout(slowTimer);
    if (button) button.disabled = false;
  }

  // 清空 file input，允许重复选同一文件
  fileInput.value = '';
}

function appendOcrCard(status) {
  const area = document.getElementById('messagesArea');
  const row = document.createElement('div');
  row.className = 'msg-row tool';
  row.id = 'ocr-' + Date.now();
  row.innerHTML = `
    <div class="tool-icon" aria-hidden="true">字</div>
    <div class="msg-content">
      <div class="msg-sender">图片识字</div>
      <div class="msg-bubble">
        <strong class="ocr-status">${escapeHtml(status)}</strong>
        <div class="ocr-text hidden"></div>
        <button class="ocr-retry hidden" type="button" onclick="sendImageMessage()">重新拍一张</button>
      </div>
    </div>`;
  area.appendChild(row);
  return row.id;
}

function updateOcrCard(id, status, text = '', failed = false) {
  const row = document.getElementById(id);
  if (!row) return;
  const statusEl = row.querySelector('.ocr-status');
  const textEl = row.querySelector('.ocr-text');
  const retry = row.querySelector('.ocr-retry');
  if (statusEl) statusEl.textContent = status;
  if (textEl) {
    textEl.textContent = text;
    textEl.classList.toggle('hidden', !text);
  }
  if (retry) retry.classList.toggle('hidden', !failed);
  row.classList.toggle('failed', failed);
}
