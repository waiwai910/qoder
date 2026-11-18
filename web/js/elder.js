/**
 * 老人端共享逻辑（聊天 / 今日照护 / 我的 三页共用）。
 *
 * 为什么单独一个文件：原 App 的三个 Tab 共用同一份登录态、字号设置和提醒巡检，
 * 网页版拆成三个 HTML 后，这些公共部分必须只写一遍，否则「在聊天页改了字号、
 * 到照护页又变回小字」这类不一致就会冒出来。
 *
 * 与 chat.js 的关系：chat.js 只管对话，这里只管账号/提醒/导航。两者都从
 * localStorage 的 pangduner_user 读登录态，互不覆盖对方的全局函数。
 */

const Elder = {
  user: null,
  apiBase: '',
  reminders: [],
  onRemindersChange: null, // 页面可挂回调，巡检拿到新列表后重绘
  onEditRequest: null,     // 页面可挂回调（照护页用它打开编辑器）
  _polling: false,
  _timer: null,
  _current: null,          // 正在全屏提醒的那一条
  _countdown: null,
  _snoozeOpen: false,
};

// ==================== 常量（与服务端 server/reminders.js 保持一致） ====================
Elder.STATE_LABELS = {
  scheduled: '待提醒', triggered: '等待确认', snoozed: '稍后提醒', completed: '已完成',
  help_requested: '已请求帮助', missed: '已超时', cancelled: '已取消',
  paused: '已暂停', ended: '已结束',
};
Elder.KIND_LABELS = { medication: '用药', activity: '活动', appointment: '复诊', family_call: '亲情通话', general: '一般' };
Elder.REPEAT_LABELS = { once: '只这一次', '3d': '连着3天', '7d': '连着7天', '14d': '连着14天', always: '一直提醒' };
Elder.ACTIONABLE_STATES = ['scheduled', 'snoozed', 'completed', 'triggered'];
Elder.MAX_SNOOZE = 3;
Elder.LOGIN_KEY = 'pangduner_user';
Elder.TTS_KEY = 'pangduner_reminder_tts';

// ==================== 初始化 ====================
Elder.init = function (navActive) {
  const host = window.location.hostname;
  // 与 chat.js 同一套探测：本地跟着页面端口走，公网同源由站点转发。
  this.apiBase = (host === 'localhost' || host === '127.0.0.1')
    ? `http://${host}:${window.location.port || 8765}` : '';

  this.user = this.readUser();
  if (!this.user) { window.location.replace('/index.html'); return false; }

  this.applyFont(this.user.font_size || 24);
  this.injectChrome();
  if (navActive) this.renderNav(navActive);
  this.fillDate();
  this.startWatch();
  return true;
};

Elder.readUser = function () {
  for (const store of [localStorage, sessionStorage]) {
    try {
      const raw = store.getItem(this.LOGIN_KEY);
      if (!raw) continue;
      const u = JSON.parse(raw);
      // 没有会话 token 的旧记录不能当登录态用：接口会 401，页面会空转。
      if (u && u._sessionToken) return u;
    } catch (e) { /* 隐私模式下 storage 可能直接抛异常 */ }
  }
  return null;
};

Elder.forgetUser = function () {
  try { localStorage.removeItem(this.LOGIN_KEY); } catch (e) {}
  try { sessionStorage.removeItem(this.LOGIN_KEY); } catch (e) {}
};

/** 字号：chat.js 在场就用它的实现（它会同步顶栏标签），否则自己设 CSS 变量。 */
Elder.applyFont = function (size) {
  const n = Number(size) || 24;
  const safe = n <= 24 ? 24 : n <= 28 ? 28 : 32;
  if (typeof window.applyFontSize === 'function') { window.applyFontSize(safe); return safe; }
  document.documentElement.style.setProperty('--font-scale', safe / 24);
  return safe;
};

Elder.fillDate = function () {
  const d = new Date();
  const dateEl = document.getElementById('todayDate');
  const weekEl = document.getElementById('todayWeekday');
  if (dateEl) dateEl.textContent = `${d.getMonth() + 1}月${d.getDate()}日`;
  if (weekEl) weekEl.textContent = `星期${'日一二三四五六'[d.getDay()]}`;
};

/** 服务端按东八区算「今天」，这里跟着同一口径，避免跨时区设备上日期对不上。 */
Elder.todayKey = function (offsetDays = 0) {
  return new Date(Date.now() + 8 * 3600000 + offsetDays * 86400000).toISOString().slice(0, 10);
};

// ==================== 接口 ====================
Elder.api = async function (path, { method = 'GET', body } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let res;
  try {
    res = await fetch(this.apiBase + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(this.user && this.user._sessionToken ? { Authorization: 'Bearer ' + this.user._sessionToken } : {}),
      },
      body: body == null ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时，请检查网络后重试');
    throw e;
  } finally { clearTimeout(timer); }

  if (res.status === 401) {
    this.forgetUser();
    window.location.replace('/index.html');
    throw new Error('登录已过期，请重新登录');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `请求失败 (${res.status})`);
  return data;
};

/** 老人端所有提醒接口都必须显式带上自己的 user_id：不带的话服务端按隐私规则返回演示老人。 */
Elder.reminderQuery = function () { return '/api/reminders?user_id=' + this.user.id; };

Elder.loadReminders = async function () {
  const data = await this.api(this.reminderQuery());
  this.reminders = data.reminders || [];
  if (typeof this.onRemindersChange === 'function') this.onRemindersChange(this.reminders);
  return this.reminders;
};

Elder.setState = async function (id, state, snoozeMinutes) {
  const body = { id, state };
  if (snoozeMinutes != null) body.snooze_minutes = snoozeMinutes;
  const data = await this.api('/api/reminders/state', { method: 'POST', body });
  await this.loadReminders();
  return data;
};

Elder.createReminder = function (payload) {
  return this.api('/api/reminders', { method: 'POST', body: { ...payload, user_id: this.user.id } });
};

Elder.updateReminder = function (id, fields) {
  return this.api('/api/reminders/update', { method: 'POST', body: { id, ...fields } });
};

Elder.pauseReminder = function (id, enabled) {
  return this.api('/api/reminders/pause', { method: 'POST', body: { id, enabled } });
};

// ==================== 展示helper ====================
Elder.esc = function (s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
};

/**
 * 展示名。账号本身就是手机号，登录时昵称又默认等于账号，直接拿来显示会把 11 位号码
 * 糊在页面顶部。号码形状一律当「没设置称呼」，由页面给出设置入口。
 * 用名字当账号登录的老人（昵称=账号但不是号码）不受影响，照常显示名字。
 */
Elder.displayName = function (user) {
  const raw = String((user && (user.nickname || user.username)) || '').trim();
  return !raw || /^1\d{10}$/.test(raw) ? '' : raw;
};

/** 暂停/已结束优先于七态标签（与服务端 displayState 同语义）。 */
Elder.displayState = function (r) {
  if (r.enabled === false) return 'paused';
  if (r.state === 'scheduled' && r.effective_until && this.todayKey() > r.effective_until) return 'ended';
  return r.state;
};

Elder.stateLabel = function (r) { return this.STATE_LABELS[this.displayState(r)] || r.state; };
Elder.sourceLabel = function (r) { return r.created_by === 'elder' ? '我自己建的' : '家人建的'; };

Elder.repeatText = function (r) {
  const label = this.REPEAT_LABELS[r.repeat || 'always'] || '一直提醒';
  if (!r.effective_until) return label;
  return `${label} · 到 ${r.effective_until.slice(5).replace('-', '月')}日`;
};

Elder.fmtClock = function (ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
};

// ==================== 轻提示 ====================
Elder.toast = function (msg, kind = 'info') {
  const wrap = document.getElementById('elderToast');
  if (!wrap) return;
  const el = document.createElement('div');
  el.className = 'elder-toast ' + kind;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, 2600);
};

// ==================== 公共骨架（导航 / 全屏提醒 / 操作面板 / 编辑器） ====================
Elder.injectChrome = function () {
  if (document.getElementById('elderChrome')) return;
  const host = document.createElement('div');
  host.id = 'elderChrome';
  host.innerHTML = `
  <div class="elder-toast-wrap" id="elderToast" aria-live="polite"></div>

  <div class="reminder-overlay" id="reminderOverlay" role="dialog" aria-modal="true" aria-labelledby="roTitle">
    <div class="ro-inner">
      <div class="ro-badge" id="roBadge">提醒时间到了</div>
      <h2 class="ro-title" id="roTitle">—</h2>
      <div class="ro-meta" id="roMeta"></div>
      <div class="ro-count" id="roCount"></div>
      <div class="ro-actions">
        <button class="ro-btn ro-done" type="button" id="roDone">已完成</button>
        <button class="ro-btn ro-snooze" type="button" id="roSnooze">稍后提醒</button>
        <button class="ro-btn ro-help" type="button" id="roHelp">需要帮助</button>
      </div>
      <div class="ro-snooze-row hidden" id="roSnoozeRow">
        <span>过多久再提醒您？</span>
        <button type="button" data-min="10">10 分钟</button>
        <button type="button" data-min="30">30 分钟</button>
        <button type="button" data-min="60">60 分钟</button>
      </div>
      <p class="ro-note" id="roNote">确认后才会停止提醒；一直不确认，超时会自动通知家人。</p>
    </div>
  </div>

  <div class="elder-sheet-backdrop hidden" id="elderSheet" role="dialog" aria-modal="true">
    <div class="elder-sheet">
      <div class="sheet-head">
        <div>
          <div class="sheet-title" id="sheetTitle">—</div>
          <div class="sheet-meta" id="sheetMeta"></div>
        </div>
        <button class="sheet-close" type="button" onclick="Elder.closeSheet()" aria-label="关闭">×</button>
      </div>
      <div class="sheet-body" id="sheetBody"></div>
    </div>
  </div>

  <div class="modal-backdrop hidden" id="reminderEditor" role="dialog" aria-modal="true" aria-labelledby="edTitle">
    <div class="modal-card editor-card">
      <button class="modal-close" type="button" onclick="Elder.closeEditor()" aria-label="关闭">×</button>
      <h2 id="edTitle">添加提醒</h2>
      <p id="edSub">提醒只能由您或家人设置，胖墩儿不会自己加提醒。</p>
      <div id="edForm"></div>
      <div class="modal-actions">
        <button class="btn btn-outline" type="button" onclick="Elder.closeEditor()">取消</button>
        <button class="btn btn-primary" type="button" id="edSave" onclick="Elder.saveEditor()">保存</button>
      </div>
    </div>
  </div>`;
  document.body.appendChild(host);

  document.getElementById('roDone').addEventListener('click', () => this.triggerAction('completed'));
  document.getElementById('roSnooze').addEventListener('click', () => this.toggleSnoozeRow());
  document.getElementById('roHelp').addEventListener('click', () => this.triggerAction('help_requested'));
  document.getElementById('roSnoozeRow').addEventListener('click', (e) => {
    const min = e.target && e.target.dataset ? e.target.dataset.min : null;
    if (min) this.triggerAction('snoozed', Number(min));
  });
  document.getElementById('elderSheet').addEventListener('click', (e) => {
    if (e.target.id === 'elderSheet') this.closeSheet();
  });
};

Elder.renderNav = function (active) {
  document.body.classList.add('has-elder-nav');
  const items = [
    { key: 'chat', href: '/chat.html', label: '聊天', icon: '<path d="M21 12a8 8 0 0 1-8 8H5l-2 2V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8Z"/>' },
    { key: 'care', href: '/care.html', label: '今日照护', icon: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M8 3v4M16 3v4M3 11h18M9 15l2 2 4-4"/>' },
    { key: 'mine', href: '/mine.html', label: '我的', icon: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/>' },
  ];
  const nav = document.createElement('nav');
  nav.className = 'elder-nav';
  nav.setAttribute('aria-label', '老人端主导航');
  nav.innerHTML = items.map((it) => `
    <a class="elder-nav-item${it.key === active ? ' active' : ''}" href="${it.href}"${it.key === active ? ' aria-current="page"' : ''}>
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${it.icon}</svg><span>${it.label}</span>
    </a>`).join('');
  document.body.appendChild(nav);
};

// ==================== 提醒巡检（替代原生 AlarmManager） ====================
/**
 * 网页没有系统闹钟，只能靠轮询 + 全屏浮层 + 朗读。
 * 这一点在「我的」页如实写明：页面关掉就收不到提醒，原生 App 才有系统级闹钟。
 */
Elder.startWatch = function (intervalMs = 20000) {
  if (this._timer) return;
  this.poll();
  this._timer = setInterval(() => this.poll(), intervalMs);
};

Elder.stopWatch = function () {
  if (this._timer) { clearInterval(this._timer); this._timer = null; }
};

Elder.poll = async function () {
  if (this._polling || !this.user) return;
  this._polling = true;
  try {
    await this.loadReminders();
    this.processTriggerQueue();
  } catch (e) {
    // 巡检失败不打扰老人：下一轮再试，页面上不弹错误。
  } finally { this._polling = false; }
};

Elder.processTriggerQueue = function () {
  const triggered = this.reminders.filter((r) => r.state === 'triggered' && r.enabled !== false);
  const overlay = document.getElementById('reminderOverlay');
  if (!overlay) return;
  if (this._current) {
    const still = triggered.find((r) => r.id === this._current.id);
    if (still) { this._current = still; this.updateCountdown(); return; }
    this.hideTrigger();
  }
  if (triggered.length) this.showTrigger(triggered[0]);
};

Elder.showTrigger = function (r) {
  this._current = r;
  this._snoozeOpen = false;
  const overlay = document.getElementById('reminderOverlay');
  // 上一条提醒处理时按钮被临时禁用过，这里必须恢复，否则老人面对新提醒点不动。
  overlay.querySelectorAll('button').forEach((b) => { b.disabled = false; });
  document.getElementById('roTitle').textContent = r.title;
  document.getElementById('roBadge').textContent = r.important ? '重要事项 · 时间到了' : '提醒时间到了';
  document.getElementById('roBadge').classList.toggle('important', Boolean(r.important));
  document.getElementById('roMeta').textContent =
    `${r.time} · ${this.KIND_LABELS[r.kind] || '提醒'} · ${this.sourceLabel(r)}`;
  const snoozeBtn = document.getElementById('roSnooze');
  const used = r.snooze_count || 0;
  snoozeBtn.disabled = used >= this.MAX_SNOOZE;
  snoozeBtn.textContent = used >= this.MAX_SNOOZE ? '稍后次数已用完' : `稍后提醒（已用 ${used}/${this.MAX_SNOOZE}）`;
  document.getElementById('roSnoozeRow').classList.add('hidden');
  document.getElementById('roNote').textContent = used >= this.MAX_SNOOZE
    ? '稍后最多 3 次。请确认完成，或点「需要帮助」让家人知道。'
    : '确认后才会停止提醒；一直不确认，超时会自动通知家人。';
  overlay.classList.add('active');
  this.updateCountdown();
  if (this._countdown) clearInterval(this._countdown);
  this._countdown = setInterval(() => this.updateCountdown(), 1000);
  this.speak(r);
};

Elder.updateCountdown = function () {
  const r = this._current;
  const el = document.getElementById('roCount');
  if (!r || !el) return;
  const limit = ((r.timeout_minutes || 30) + 5) * 60000;
  const left = (r.state_ts || Date.now()) + limit - Date.now();
  if (left <= 0) { el.textContent = '已超时，正在通知家人…'; el.classList.add('late'); return; }
  el.classList.remove('late');
  const m = Math.floor(left / 60000), s = Math.floor((left % 60000) / 1000);
  el.textContent = `请在 ${m} 分 ${String(s).padStart(2, '0')} 秒内确认`;
};

Elder.hideTrigger = function () {
  const overlay = document.getElementById('reminderOverlay');
  if (overlay) overlay.classList.remove('active');
  if (this._countdown) { clearInterval(this._countdown); this._countdown = null; }
  this._current = null;
  try { window.speechSynthesis && window.speechSynthesis.cancel(); } catch (e) {}
};

Elder.speak = function (r) {
  let on = true;
  try { on = localStorage.getItem(this.TTS_KEY) !== '0'; } catch (e) {}
  if (!on || !window.speechSynthesis) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(`${r.title}，时间到了。${r.important ? '这是重要事项。' : ''}`);
    u.lang = 'zh-CN';
    u.rate = 0.9; // 与原 App TTS 语速一致，老人听得清
    const voice = window.speechSynthesis.getVoices().find((v) => /zh|Chinese/i.test(v.lang));
    if (voice) u.voice = voice;
    window.speechSynthesis.speak(u);
  } catch (e) { /* 浏览器不支持朗读时静默降级为视觉提醒 */ }
};

Elder.toggleSnoozeRow = function () {
  this._snoozeOpen = !this._snoozeOpen;
  document.getElementById('roSnoozeRow').classList.toggle('hidden', !this._snoozeOpen);
};

Elder.triggerAction = async function (state, minutes) {
  const r = this._current;
  if (!r) return;
  if (state === 'help_requested' && !confirm('要通知家人吗？\n\n确认后，家人会在照护看板上看到这条求助。')) return;
  const buttons = document.querySelectorAll('#reminderOverlay button');
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const data = await this.setState(r.id, state, minutes);
    if (state === 'completed') this.toast('已完成，真棒！', 'good');
    else if (state === 'snoozed') this.toast(`好的，${minutes} 分钟后再提醒您`, 'info');
    else if (state === 'help_requested') this.toast(data.incident_created ? '已通知家人，请别一个人待着' : '家人已经收到过这条求助', 'good');
    this.hideTrigger();
    this.processTriggerQueue();
  } catch (e) {
    this.toast(e.message, 'bad');
    buttons.forEach((b) => { b.disabled = false; });
    const used = (this.reminders.find((x) => x.id === r.id) || r).snooze_count || 0;
    document.getElementById('roSnooze').disabled = used >= this.MAX_SNOOZE;
  }
};

// ==================== 单条提醒的操作面板 ====================
Elder.openSheet = function (id) {
  const r = this.reminders.find((x) => x.id === id);
  if (!r) return;
  const state = this.displayState(r);
  document.getElementById('sheetTitle').textContent = `${r.time}　${r.title}`;
  document.getElementById('sheetMeta').textContent =
    `${this.KIND_LABELS[r.kind] || '提醒'} · ${this.stateLabel(r)} · ${this.sourceLabel(r)} · ${this.repeatText(r)}`;

  const btn = (label, cls, fn, disabled = false) =>
    `<button class="sheet-btn ${cls}" type="button" data-fn="${fn}"${disabled ? ' disabled' : ''}>${label}</button>`;
  let html = '';
  if (state === 'triggered') {
    html += btn('已完成', 'good', 'complete');
    html += btn('稍后提醒', '', 'snooze', (r.snooze_count || 0) >= this.MAX_SNOOZE);
    html += btn('需要帮助（通知家人）', 'danger', 'help');
  } else if (state === 'scheduled') {
    html += btn('现在就提醒我', 'primary', 'trigger');
  } else if (state === 'snoozed') {
    html += btn('现在就提醒我', 'primary', 'trigger');
    html += `<p class="sheet-note">${this.fmtClock(r.snooze_until)} 会再提醒您（已稍后 ${r.snooze_count || 0}/${this.MAX_SNOOZE} 次）</p>`;
  } else if (state === 'completed') {
    html += '<p class="sheet-note">今天已经完成啦。重复提醒明天会自动回到「待提醒」。</p>';
  } else if (state === 'missed') {
    html += '<p class="sheet-note">这条提醒超时未确认，已生成警报通知家人。明天会自动重新开始。</p>';
  } else if (state === 'help_requested') {
    html += '<p class="sheet-note">已向家人发出求助，请等家人联系您；需要立刻通话请回到聊天页点「帮我打电话」。</p>';
  } else if (state === 'paused') {
    html += btn('恢复提醒', 'good', 'resume');
  } else if (state === 'ended') {
    html += '<p class="sheet-note">重复周期已结束。想继续提醒，请修改开始日期或新建一条。</p>';
  } else if (state === 'cancelled') {
    html += btn('恢复提醒', 'good', 'resume');
  }

  if (this.ACTIONABLE_STATES.includes(r.state) && r.enabled !== false) {
    html += btn('修改时间 / 重复', '', 'edit');
    html += btn('暂停这条提醒', '', 'pause');
  }
  if (['scheduled', 'snoozed'].includes(r.state)) {
    html += btn('取消提醒', 'danger-outline', 'cancel');
  }
  if (r.state === 'triggered') {
    html += btn('修改时间 / 重复', '', 'edit');
  }

  const body = document.getElementById('sheetBody');
  body.innerHTML = html;
  body.querySelectorAll('button[data-fn]').forEach((b) => {
    b.addEventListener('click', () => this.sheetAction(r.id, b.dataset.fn));
  });
  document.getElementById('elderSheet').classList.remove('hidden');
};

Elder.closeSheet = function () { document.getElementById('elderSheet').classList.add('hidden'); };

Elder.sheetAction = async function (id, fn) {
  const r = this.reminders.find((x) => x.id === id);
  if (!r) return;
  try {
    if (fn === 'edit') {
      this.closeSheet();
      if (typeof this.onEditRequest === 'function') this.onEditRequest(r);
      else this.openEditor({ reminder: r });
      return;
    }
    if (fn === 'pause') {
      if (!confirm(`暂停「${r.title}」？暂停后不再提醒，随时可以恢复。`)) return;
      await this.pauseReminder(id, false);
      this.toast('已暂停', 'info');
    } else if (fn === 'resume') {
      await this.pauseReminder(id, true);
      this.toast('已恢复提醒', 'good');
    } else if (fn === 'cancel') {
      if (!confirm(`取消「${r.title}」？取消后可以在列表里恢复。`)) return;
      await this.setState(id, 'cancelled');
      this.toast('已取消', 'info');
    } else if (fn === 'trigger') {
      await this.setState(id, 'triggered');
      this.closeSheet();
      this.processTriggerQueue();
      return;
    } else if (fn === 'complete') {
      await this.setState(id, 'completed');
      this.toast('已完成，真棒！', 'good');
    } else if (fn === 'snooze') {
      const pick = prompt('过多少分钟再提醒您？可填 10、30 或 60（5～60 分钟，最多 3 次）', '10');
      if (pick == null) return;
      const minutes = Number(pick);
      if (!Number.isFinite(minutes) || minutes < 5 || minutes > 60) { this.toast('稍后时长需在 5～60 分钟', 'bad'); return; }
      await this.setState(id, 'snoozed', minutes);
      this.toast(`好的，${minutes} 分钟后再提醒您`, 'info');
    } else if (fn === 'help') {
      if (!confirm('要通知家人吗？\n\n确认后，家人会在照护看板上看到这条求助。')) return;
      const data = await this.setState(id, 'help_requested');
      this.toast(data.incident_created ? '已通知家人' : '家人已经收到过这条求助', 'good');
    }
    this.closeSheet();
    await this.loadReminders();
  } catch (e) { this.toast(e.message, 'bad'); }
};

// ==================== 提醒编辑器（新建 / 修改） ====================
Elder.openEditor = function ({ important = false, reminder = null } = {}) {
  this._editing = reminder || null;
  this._edImportant = important;
  this._edSlots = 1;
  const modal = document.getElementById('reminderEditor');
  const form = document.getElementById('edForm');
  const today = this.todayKey();
  const tomorrow = this.todayKey(1);

  if (reminder) {
    document.getElementById('edTitle').textContent = '修改提醒';
    document.getElementById('edSub').textContent = '名称和类型创建后不能改（与原版一致）；这里可以改时间、重复方式和开始日期。';
    form.innerHTML = `
      <div class="ed-fixed">${this.esc(reminder.title)}<span>${this.KIND_LABELS[reminder.kind] || '提醒'}${reminder.important ? ' · 重要' : ''}</span></div>
      <label class="field-label" for="edTime">提醒时间</label>
      <input class="setup-input" id="edTime" type="time" value="${this.esc(reminder.time)}">
      <label class="field-label" for="edRepeat">重复方式</label>
      <select class="setup-input" id="edRepeat">${Object.entries(this.REPEAT_LABELS)
        .map(([k, v]) => `<option value="${k}"${(reminder.repeat || 'always') === k ? ' selected' : ''}>${v}</option>`).join('')}</select>
      <label class="field-label" for="edFrom">开始日期</label>
      <input class="setup-input" id="edFrom" type="date" min="${today}" value="${this.esc(reminder.effective_from || today)}">
      <p class="field-help">今天的这个时刻已经过了的话，会自动从明天开始。</p>`;
  } else {
    document.getElementById('edTitle').textContent = important ? '添加重要事项' : '添加一般事项';
    document.getElementById('edSub').textContent = '重要事项每天最多 10 项，全部提醒每天最多 12 项。';
    form.innerHTML = `
      <label class="field-label" for="edName">提醒名称</label>
      <input class="setup-input" id="edName" type="text" maxlength="60" placeholder="例如：吃降压药">
      <label class="field-label" for="edKind">类型</label>
      <select class="setup-input" id="edKind">${Object.entries(this.KIND_LABELS)
        .map(([k, v]) => `<option value="${k}"${k === (important ? 'medication' : 'general') ? ' selected' : ''}>${v}</option>`).join('')}</select>
      <label class="ed-check"><input type="checkbox" id="edImportant"${important ? ' checked' : ''}><span>标为重要事项（到点全屏提醒并朗读）</span></label>
      <span class="field-label">开始日期</span>
      <div class="ed-seg" id="edFromSeg">
        <button type="button" data-from="${today}" class="on">今天</button>
        <button type="button" data-from="${tomorrow}">明天</button>
        <button type="button" data-from="pick">选日期</button>
      </div>
      <input class="setup-input hidden" id="edFromPick" type="date" min="${today}" value="${today}">
      <label class="field-label" for="edRepeat">重复方式</label>
      <select class="setup-input" id="edRepeat">${Object.entries(this.REPEAT_LABELS)
        .map(([k, v]) => `<option value="${k}"${k === 'always' ? ' selected' : ''}>${v}</option>`).join('')}</select>
      <span class="field-label">每天提醒几次</span>
      <div class="ed-seg" id="edCountSeg">
        <button type="button" data-n="1" class="on">1 次</button>
        <button type="button" data-n="2">2 次</button>
        <button type="button" data-n="3">3 次</button>
      </div>
      <div id="edSlots"></div>
      <label class="field-label" for="edTimeout">多久没确认就通知家人</label>
      <select class="setup-input" id="edTimeout">
        <option value="15">15 分钟</option><option value="30" selected>30 分钟</option>
        <option value="60">60 分钟</option><option value="120">120 分钟</option>
      </select>
      <p class="field-help">同一时刻只能有一件事；到点会全屏提醒并朗读，确认后停止。</p>`;
    this.renderSlots();
    document.getElementById('edFromSeg').addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      document.querySelectorAll('#edFromSeg button').forEach((x) => x.classList.toggle('on', x === b));
      document.getElementById('edFromPick').classList.toggle('hidden', b.dataset.from !== 'pick');
    });
    document.getElementById('edCountSeg').addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      this._edSlots = Number(b.dataset.n);
      document.querySelectorAll('#edCountSeg button').forEach((x) => x.classList.toggle('on', x === b));
      this.renderSlots();
    });
  }
  modal.classList.remove('hidden');
  const first = form.querySelector('input,select');
  if (first) setTimeout(() => first.focus(), 60);
};

Elder.renderSlots = function () {
  const defaults = ['08:00', '12:00', '18:00'];
  const wrap = document.getElementById('edSlots');
  if (!wrap) return;
  const prev = [...wrap.querySelectorAll('input')].map((i) => i.value);
  wrap.innerHTML = Array.from({ length: this._edSlots }, (_, i) => `
    <label class="field-label" for="edSlot${i}">第 ${i + 1} 次时间</label>
    <input class="setup-input" id="edSlot${i}" type="time" value="${prev[i] || defaults[i]}">`).join('');
};

Elder.closeEditor = function () {
  document.getElementById('reminderEditor').classList.add('hidden');
  this._editing = null;
};

Elder.editorFrom = function () {
  if (this._editing) return document.getElementById('edFrom').value || this.todayKey();
  const on = document.querySelector('#edFromSeg button.on');
  if (!on) return this.todayKey();
  if (on.dataset.from === 'pick') return document.getElementById('edFromPick').value || this.todayKey();
  return on.dataset.from;
};

Elder.saveEditor = async function () {
  const saveBtn = document.getElementById('edSave');
  const repeat = document.getElementById('edRepeat').value;
  const from = this.editorFrom();
  saveBtn.disabled = true;
  try {
    if (this._editing) {
      const time = document.getElementById('edTime').value;
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('请选择提醒时间');
      if (from < this.todayKey()) throw new Error('开始日期不能早于今天');
      await this.updateReminder(this._editing.id, { time, repeat, effective_from: from });
      this.toast('已修改', 'good');
    } else {
      const title = (document.getElementById('edName').value || '').trim();
      if (!title) throw new Error('请填写提醒名称');
      if (title.length > 60) throw new Error('名称最多 60 字');
      if (from < this.todayKey()) throw new Error('开始日期不能早于今天');
      const kind = document.getElementById('edKind').value;
      const important = document.getElementById('edImportant').checked;
      const timeout = Number(document.getElementById('edTimeout').value);
      const times = [...document.querySelectorAll('#edSlots input')].map((i) => i.value);
      if (times.some((t) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) throw new Error('请为每一次提醒选择时间');
      if (new Set(times).size !== times.length) throw new Error('几次提醒的时间不能相同');
      const errors = [];
      let ok = 0;
      // 一个时段一条提醒（与原 App 一致：同一时刻只能有一件事）
      for (const time of times) {
        try {
          await this.createReminder({ title, time, kind, important, repeat, effective_from: from, timeout_minutes: timeout });
          ok += 1;
        } catch (e) { errors.push(`${time}：${e.message}`); }
      }
      if (!ok) throw new Error(errors[0] || '保存失败');
      this.toast(errors.length ? `已保存 ${ok} 条；${errors[0]}` : `已保存 ${ok} 条提醒`, errors.length ? 'bad' : 'good');
    }
    this.closeEditor();
    await this.loadReminders();
    this.processTriggerQueue();
  } catch (e) {
    this.toast(e.message, 'bad');
  } finally { saveBtn.disabled = false; }
};

// ==================== 退出登录 ====================
Elder.signOut = function () {
  if (!confirm('退出以后需要重新输入手机号登录，已经设好的提醒不受影响。\n\n要退出吗？')) return;
  try {
    const bridge = window.PangdunerNative;
    if (bridge && typeof bridge.signOut === 'function') bridge.signOut();
  } catch (e) {}
  this.stopWatch();
  this.forgetUser();
  window.location.href = '/index.html';
};