/**
 * 胖墩儿 AI 智能体 — 前端紧急呼救展示模块
 */

/**
 * 读取已登录用户。顺序与 chat.js 的 readLoggedInUser 一致：localStorage 优先，
 * 回退 sessionStorage（升级前的老会话还留在那里）。
 *
 * 故意不调用 chat.js 的同名函数：紧急呼叫是这个产品里唯一不能因为"另一个脚本
 * 没加载成功"就失灵的功能，重复六行换取不依赖别的文件，是划算的。
 */
function readStoredUser() {
  for (const store of [localStorage, sessionStorage]) {
    try {
      const raw = store.getItem('pangduner_user');
      if (raw) return JSON.parse(raw);
    } catch (e) { /* 隐私模式下访问 storage 可能抛异常，继续试下一个 */ }
  }
  return null;
}

const Emergency = {
  overlay: null,

  /** 初始化应急覆盖层 DOM */
  init() {
    if (document.getElementById('emergencyOverlay')) return;

    const el = document.createElement('div');
    el.id = 'emergencyOverlay';
    el.className = 'emergency-overlay';
    el.innerHTML = `
      <div class="e-title">请立即联系家人</div>
      <p class="e-lead">紧急联系人</p>
      <div class="e-contact" id="eContactName">—</div>
      <div class="e-phone" id="eContactPhone">—</div>
      <p class="e-hint" id="eHint"></p>
      <div class="emergency-actions">
        <a class="emergency-call hidden" id="eCallButton" href="#">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3 4 5c0 8 7 15 15 15l2-3-5-3-2 2c-3-1-5-3-6-6l2-2-3-5Z"/></svg>
          拨打联系人
        </a>
        <button class="btn-close-emergency" type="button" onclick="Emergency.dismiss()">关闭提醒</button>
      </div>
    `;
    document.body.appendChild(el);
    this.overlay = el;
  },

  /** 触发应急展示 */
  show(data) {
    this.init();
    // Android 端另有原生全屏兜底。新版 App 会在页面加载时包装本方法并设置此标志；
    // 普通浏览器没有原生桥，仍只显示下面的网页覆盖层。
    if (!this.__nativeBridgeInstalled && window.PangdunerNative &&
        typeof window.PangdunerNative.showEmergency === 'function') {
      try { window.PangdunerNative.showEmergency(JSON.stringify(data || {})); } catch (e) {}
    }
    document.getElementById('eContactName').textContent = data.contact_name || '请查看紧急联系人信息';
    document.getElementById('eContactPhone').textContent = data.contact_phone || '请查看';
    document.getElementById('eHint').textContent = data.message || '';
    const callButton = document.getElementById('eCallButton');
    const safePhone = String(data.contact_phone || '').replace(/[^\d+]/g, '');
    if (safePhone) {
      callButton.href = 'tel:' + safePhone;
      callButton.classList.remove('hidden');
    } else {
      callButton.classList.add('hidden');
    }
    this.overlay.classList.add('active');

    // 用最大音量播报
    if (data.voice_text) {
      Voice.speak(data.voice_text, 1.5);
    }
  },

  async quickCall() {
    const user = readStoredUser();
    if (!user) return alert('请先登录并设置紧急联系人');
    try {
      const response = await fetch(
        (window.Chat?.apiBase || '') + '/api/user/' + encodeURIComponent(user.username),
        { headers: { 'Authorization': 'Bearer ' + (user._sessionToken || '') } },
      );
      if (!response.ok) throw new Error('读取联系人失败');
      const profile = await response.json();
      const contact = profile.user || {};
      const phone = String(contact.emergency_contact_phone || '').replace(/[^\d+]/g, '');
      if (!phone) return alert('还没有设置紧急联系人，请在“我的”中完成设置');
      const name = contact.emergency_contact_name || '家人';
      if (confirm(`确定现在拨打${name}（${phone}）吗？`)) window.location.href = 'tel:' + phone;
    } catch (error) {
      alert('暂时无法读取联系人，请稍后重试');
    }
  },

  /** 关闭应急覆盖层 */
  dismiss() {
    if (this.overlay) {
      this.overlay.classList.remove('active');
    }
    try { window.speechSynthesis.cancel(); } catch (e) {}
  },
};

// 页面加载时初始化应急覆盖层 DOM
document.addEventListener('DOMContentLoaded', () => Emergency.init());
