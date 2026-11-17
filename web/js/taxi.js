/**
 * 胖墩儿 AI 智能体 — 一键打车模块
 * 对接后端 DiDi MCP 服务，提供老年友好的打车流程。
 */

const Taxi = {
  /** 当前用户的 GPS 位置（浏览器定位获取） */
  location: null,

  /** 打车流程进行中标志 */
  active: false,

  /** 预估结果缓存 */
  estimate: null,

  /**
   * 启动打车流程：
   *   1. 获取 GPS 定位
   *   2. 询问目的地
   *   3. 查价格 → 确认 → 生成链接 → 跳转滴滴
   */
  async start(destination = '') {
    if (this.active) return;
    this.active = true;

    try {
      // 第一步：获取位置（优先用 LocationBar 缓存）
      if (LocationBar.coords) {
        this.location = LocationBar.coords;
        const addr = LocationBar.address;
        if (addr && addr.city) {
          this.from_name = addr.city + (addr.district || '');
        }
      } else {
        appendMessage('assistant', '胖墩儿正在看看你在哪儿...');
        scrollToBottom();
        const pos = await this._getLocation();
        this.location = {
          lng: pos.coords.longitude.toFixed(6),
          lat: pos.coords.latitude.toFixed(6),
        };
      }

      if (destination && destination.trim()) {
        await this.handleDestination(destination.trim(), false);
      } else {
        const locHint = this.from_name || '你这里';
        appendMessage('assistant', '看到了，你在' + locHint + '。你要去哪儿呀？跟我说一声就行，比如"去县医院"。');
        scrollToBottom();

        // 第二步：等待用户输入目的地
        document.getElementById('msgInput').placeholder = '请输入您要去的地方';
        document.getElementById('msgInput').focus();
        window._taxiWaitingForDest = true;
      }
    } catch (e) {
      this.active = false;
      this._showError(e);
    }
  },

  /** 处理用户输入的目的地（由 chat.js 的 sendMessage 调用） */
  async handleDestination(destText, showUserMessage = true) {
    window._taxiWaitingForDest = false;
    document.getElementById('msgInput').placeholder = '在这里输入要说的话';

    if (!destText || destText.trim().length === 0) {
      appendMessage('assistant', '没听清你要去哪儿，再点一次"打车"按钮试试？');
      scrollToBottom();
      this.active = false;
      return;
    }

    destText = destText.trim();
    this._lastDest = destText;

    // 显示用户说的话
    if (showUserMessage) {
      appendMessage('user', '我要去：' + destText);
      scrollToBottom();
    }

    // 显示排队中
    const typingId = showTyping('胖墩儿正在帮你查车...');

    try {
      // 调用后端查价
      const est = await api('/api/taxi/estimate', {
        user_id: Chat.userId,
        from_lng: this.location.lng,
        from_lat: this.location.lat,
        from_name: '我的位置',
        to_lng: '',  // 让后端通过地名反查坐标
        to_lat: '',
        to_name: destText,
      });

      removeTyping(typingId);

      if (est.error || !est.products || est.products.length === 0) {
        appendMessage('assistant',
          '胖墩儿没查到去' + destText + '的车，要不换个地方试试？');
        scrollToBottom();
        this.active = false;
        return;
      }

      this.estimate = est;

      // 展示可选车型（最多4个，给老人看简化列表）
      const top4 = est.products.slice(0, 4);
      let reply = '去「' + destText + '」查到了这几种车：\n\n';
      const choices = [];
      for (let i = 0; i < top4.length; i++) {
        const p = top4[i];
        const label = p.category || '快车';
        const code = p.product_category || '';
        reply += '  ' + (i + 1) + '. ' + label + '\n';
        choices.push({ label, category: code });
      }
      reply += '\n你想叫哪种？说"第一种"或者"快车"就行。';

      this._choices = choices;
      window._taxiChoosingVehicle = true;
      appendMessage('assistant', reply);
      scrollToBottom();
    } catch (e) {
      removeTyping(typingId);
      appendMessage('assistant', '查车没成功，网络可能不太好，再试试吧。');
      scrollToBottom();
      this.active = false;
    }
  },

  /** 处理用户选择车型（由 chat.js 的 sendMessage 调用） */
  async handleChoice(choiceText, showUserMessage = true) {
    window._taxiChoosingVehicle = false;

    let chosen = null;
    if (!this._choices || this._choices.length === 0) {
      chosen = { label: '快车', category: '' };
    } else {
      // 尝试匹配
      const t = choiceText.trim();
      // 数字匹配
      const numMatch = t.match(/(\d+)/);
      if (numMatch) {
        const idx = parseInt(numMatch[1]) - 1;
        if (idx >= 0 && idx < this._choices.length) {
          chosen = this._choices[idx];
        }
      }
      // 名称匹配
      if (!chosen) {
        for (const c of this._choices) {
          if (t.includes(c.label) || c.label.includes(t)) {
            chosen = c;
            break;
          }
        }
      }
      if (!chosen) {
        if (showUserMessage) appendMessage('user', choiceText.trim());
        appendMessage('assistant', '我没听清您选哪种车。请说“第一种”，或者直接说车型名称。');
        window._taxiChoosingVehicle = true;
        scrollToBottom();
        return;
      }
    }

    if (showUserMessage) appendMessage('user', choiceText.trim());
    this._selectedChoice = chosen;
    window._taxiConfirmingOrder = true;
    const prompt = '我再和您确认一次：去“' + (this._lastDest || '目的地') + '”，选择“' + chosen.label
      + '”。确认后才会打开滴滴，您说“确认”或“换车型”。';
    appendMessage('assistant', prompt);
    Voice.speak(prompt);
    scrollToBottom();
  },

  async handleOrderFollowup(text) {
    const value = String(text || '').trim();
    appendMessage('user', value);
    scrollToBottom();

    if (/^(?:换|更换|重选|选错|不对|不是)/.test(value)) {
      window._taxiConfirmingOrder = false;
      window._taxiRideReady = false;
      this._showVehicleChoices('好的，重新选一次车型：');
      return;
    }

    const matchedChoice = this._matchChoice(value);
    if (matchedChoice) {
      window._taxiConfirmingOrder = false;
      window._taxiRideReady = false;
      await this.handleChoice(matchedChoice.label, false);
      return;
    }

    if (/^(?:确认|确定|是|是的|对|对的|没错|好|好的|可以)(?:[，。！! ]|$)/.test(value)) {
      window._taxiConfirmingOrder = false;
      await this._prepareRideLink();
      return;
    }

    appendMessage('assistant', '请说“确认”继续，或者说“换车型”重新选择。');
    Voice.speak('请说确认继续，或者说换车型重新选择。');
  },

  _matchChoice(text) {
    if (!this._choices || this._choices.length === 0) return null;
    const value = String(text || '').trim();
    const numberWords = { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4 };
    const numberMatch = value.match(/(\d+|[一二两三四])/);
    if (numberMatch) {
      const n = Number(numberMatch[1]) || numberWords[numberMatch[1]];
      if (n >= 1 && n <= this._choices.length) return this._choices[n - 1];
    }
    return this._choices.find((choice) => value.includes(choice.label) || choice.label.includes(value)) || null;
  },

  _showVehicleChoices(prefix) {
    let reply = prefix + '\n\n';
    (this._choices || []).forEach((choice, index) => {
      reply += '  ' + (index + 1) + '. ' + choice.label + '\n';
    });
    reply += '\n请说序号或者车型名称。';
    appendMessage('assistant', reply);
    Voice.speak('好的，请重新选择车型。');
    window._taxiChoosingVehicle = true;
    scrollToBottom();
  },

  async _prepareRideLink() {
    const chosen = this._selectedChoice;
    if (!chosen) {
      this._showVehicleChoices('还没有选好车型，请重新选一次：');
      return;
    }

    appendMessage('assistant', '好的，正在准备去滴滴确认叫车...');
    scrollToBottom();

    try {
      const result = await api('/api/taxi/order', {
        user_id: Chat.userId,
        from_lng: this.location.lng,
        from_lat: this.location.lat,
        from_name: '我的位置',
        to_lng: '',
        to_lat: '',
        to_name: this._lastDest || '',
        product_category: chosen.category,
      });

      // 选链接：手机端用 app_link（唤起滴滴App），桌面端用 miniprogram_link（真实网页）
      const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
      const appUrl = result.app_link || '';
      const deepLink = result.deep_link || '';
      const webUrl = result.miniprogram_link || result.browser_link || '';

      if (result.error || (!appUrl && !webUrl)) {
        appendMessage('assistant', '叫车链接没生成成功，可能滴滴那边有点忙，再试试吧。');
        scrollToBottom();
        this.active = false;
        return;
      }

      // 手机端：用 app_link 直接唤起滴滴；桌面端：用 miniprogram_link 打开网页
      const primaryUrl = isMobile ? (appUrl || webUrl) : (webUrl || appUrl);
      const safeUrl = primaryUrl.replace(/'/g, "\\'");
      this._rideUrl = primaryUrl;
      window._taxiRideReady = true;

      // 显示跳转按钮
      const area = document.getElementById('messagesArea');
      const row = document.createElement('div');
      row.className = 'msg-row assistant';
      row.innerHTML =
        '<div class="msg-avatar"><img src="/pangdun-avatar-v2.png" alt="胖墩儿"></div>' +
        '<div class="msg-bubble" style="text-align:center;">' +
        '  好了！去「' + escapeHtml(this._lastDest || '目的地') + '」的' + chosen.label + '准备好了<br><br>' +
        '  <a class="taxi-go-btn" href="' + safeUrl + '" rel="noopener">' +
        '    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 16 1.5-7h11L19 16M4 16h16v3H4Z"/><path d="M8 9 9 6h6l1 3M7 19v2M17 19v2"/></svg>' +
        '    点这里去叫车' +
        '  </a><br>' +
        '  <span style="font-size:18px;color:var(--muted);">' +
        (isMobile ? '会跳转到滴滴App里确认叫车' : '会打开滴滴网页，在里面确认叫车') +
        '</span>' +
        '</div>';
      area.appendChild(row);
      scrollToBottom();

      // 当前页导航会触发 Android WebView 的外链拦截。window.open 在没有启用
      // 多窗口的 WebView 中可能只留下空白页。
      if (isMobile && window.PangdunerNative && typeof window.PangdunerNative.openRide === 'function') {
        window.PangdunerNative.openRide(deepLink || appUrl, webUrl || appUrl);
      } else {
        window.location.href = primaryUrl;
      }

      Voice.speak('点上面的按钮就可以去滴滴叫车了');
      // 链接已经成功交给滴滴，胖墩儿侧工单到此结束。不能继续保留
      // _taxiRideReady，否则老人返回后说的每句话都会被当成“确认/换车型”。
      this.finishFlow();
    } catch (e) {
      appendMessage('assistant', '生成链接失败了，再试一次吧。');
      scrollToBottom();
      this.active = false;
    }
  },

  finishFlow() {
    this.active = false;
    this._selectedChoice = null;
    this._choices = [];
    this._lastDest = '';
    window._taxiWaitingForDest = false;
    window._taxiChoosingVehicle = false;
    window._taxiConfirmingOrder = false;
    window._taxiRideReady = false;
    window._taxiDestinationToConfirm = '';
  },

  /** 打开滴滴叫车链接（保留供外部调用） */
  _openRide(url) {
    if (!url) return;
    window.open(url, '_blank');
  },

  /** 获取浏览器 GPS 定位 */
  _getLocation() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error('no-geolocation'));
        return;
      }

      navigator.geolocation.getCurrentPosition(
        resolve,
        (err) => {
          if (err.code === err.PERMISSION_DENIED) {
            reject(new Error('permission-denied'));
          } else if (err.code === err.TIMEOUT) {
            reject(new Error('timeout'));
          } else {
            reject(new Error('location-failed'));
          }
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
      );
    });
  },

  /** GPS 错误 → 友好提示 */
  _showError(err) {
    let msg;
    if (err.message === 'no-geolocation') {
      msg = '你的手机不支持定位，要不试试在输入框里告诉我你在哪儿？';
    } else if (err.message === 'permission-denied') {
      msg = '胖墩儿看不到你在哪儿——需要允许定位才行。点浏览器地址栏旁边的小锁，打开"位置"权限就可以了。';
    } else if (err.message === 'timeout') {
      msg = '定位超时了，可能是信号不太好。到窗户边或者门口再试一次？';
    } else {
      msg = '定位没成功，再试一次吧。';
    }
    appendMessage('assistant', msg);
    scrollToBottom();
  },
};
