/**
 * 胖墩儿 AI 智能体 — 语音输入/播报模块
 * 封装 Web Speech API（SpeechRecognition + SpeechSynthesis）
 */

const Voice = {
  listening: false,
  recognition: null,
  synthReady: false,
  voices: [],
  volume: 1.0,

  // ---- MediaRecorder 录音（服务端 ASR 主路径） ----
  isRecording: false,
  _audioCtx: null,
  _audioStream: null,
  _audioChunks: [],
  _recordSampleRate: 16000,
  _recordTimer: null,
  RECORD_MAX_DURATION: 15000,
  RECORD_SAMPLE_RATE: 16000,

  /** 初始化语音合成（首次用户点击时调用） */
  initSpeech() {
    if (!('speechSynthesis' in window)) return;
    if (this.synthReady) return;

    this.voices = window.speechSynthesis.getVoices();
    if (this.voices.length > 0) {
      this.synthReady = true;
      return;
    }

    window.speechSynthesis.onvoiceschanged = () => {
      this.voices = window.speechSynthesis.getVoices();
      this.synthReady = true;
      window.speechSynthesis.onvoiceschanged = null;
    };

    // 发无声 utterance 触发 iOS 加载 voices
    const d = new SpeechSynthesisUtterance('');
    d.volume = 0;
    window.speechSynthesis.speak(d);
  },

  /** 开始语音识别，返回 Promise<string> */
  startListening() {
    return new Promise((resolve, reject) => {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        reject(new Error('浏览器不支持语音输入'));
        return;
      }

      const rec = new SR();
      rec.lang = 'zh-CN';
      rec.continuous = false;
      rec.interimResults = false;

      let settled = false;

      rec.onresult = (e) => {
        settled = true;
        const text = e.results[0][0].transcript.trim();
        this.listening = false;
        resolve(text);
      };
      rec.onerror = (e) => {
        settled = true;
        this.listening = false;
        reject(new Error(e.error));
      };
      rec.onend = () => {
        this.listening = false;
        // Chrome 桌面端可能因网络不通（Google 服务被墙）只触发 onend，
        // 不触发 onresult/onerror，此时用空字符串兜底，避免 Promise 悬空
        if (!settled) {
          settled = true;
          resolve('');
        }
      };

      this.listening = true;
      this.recognition = rec;
      rec.start();

      setTimeout(() => {
        if (!settled) {
          rec.stop();
          this.listening = false;
          settled = true;
          resolve('');
        }
      }, 8000);
    });
  },

  /** 停止语音识别 */
  stopListening() {
    if (this.recognition) {
      try { this.recognition.stop(); } catch (e) {}
      this.recognition = null;
    }
    this.listening = false;
  },

  /** 语音播报 */
  speak(text, vol) {
    this.volume = vol || this.volume;
    const spokenText = this.toSpokenText(text);
    if (!spokenText) return;

    // Android WebView 对 Web Speech 的合成支持并不稳定。App 内优先交给原生
    // TextToSpeech；普通浏览器继续使用下面的 Web Speech 路径。
    if (window.PangdunerNative &&
        typeof window.PangdunerNative.speakReply === 'function') {
      try {
        window.PangdunerNative.speakReply(spokenText);
        showVoiceBar();
        return;
      } catch (e) {
        // 桥失效时仍尝试浏览器自身能力，不能让朗读按钮直接变成死按钮。
      }
    }

    this._speakWeb(spokenText);
  },

  /** Markdown 是视觉格式，不应把星号、井号和链接地址念给老人。 */
  toSpokenText(text) {
    return String(text || '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, '$1')
      .replace(/\*\*|__|~~|`|\*/g, '')
      .replace(/(^|\n)\s*[-+>]\s+/g, '$1')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  },

  _speakWeb(text) {
    if (!('speechSynthesis' in window)) {
      hideVoiceBar();
      return;
    }

    try { window.speechSynthesis.cancel(); } catch (e) {}

    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'zh-CN';
    u.rate = 0.85;
    u.pitch = 1.0;
    u.volume = this.volume;

    // 优先中文语音
    if (this.voices.length === 0) {
      this.voices = window.speechSynthesis.getVoices();
    }
    const zh = this.voices.find(v => v.lang.startsWith('zh-CN')) ||
               this.voices.find(v => v.lang.startsWith('zh'));
    if (zh) u.voice = zh;

    window.speechSynthesis.speak(u);

    // iOS: speak() 后可能 paused
    if (window.speechSynthesis.paused) {
      try { window.speechSynthesis.resume(); } catch (e) {}
    }

    // 显示语音提示
    showVoiceBar();
    u.onend = () => hideVoiceBar();
    u.onerror = () => hideVoiceBar();
  },

  /** 停止语音播报 */
  stopSpeak() {
    if (window.PangdunerNative &&
        typeof window.PangdunerNative.stopReplySpeech === 'function') {
      try { window.PangdunerNative.stopReplySpeech(); } catch (e) {}
    }
    if (!('speechSynthesis' in window)) return;
    try { window.speechSynthesis.cancel(); } catch (e) {}
    hideVoiceBar();
  },

  onNativeSpeechFinished() {
    hideVoiceBar();
  },

  onNativeSpeechFailed() {
    hideVoiceBar();
  },

  /** 设置音量 */
  setVolume(v) {
    this.volume = Math.max(0.1, Math.min(1.5, v));
  },

  /** 浏览器是否支持录音（MediaRecorder + getUserMedia） */
  supportsRecording() {
    return !!(
      navigator.mediaDevices &&
      navigator.mediaDevices.getUserMedia &&
      (window.MediaRecorder || window.webkitMediaRecorder ||
       window.AudioContext || window.webkitAudioContext)
    );
  },

  /** 开始录音（仅权限+初始化），resolve 后 isRecording=true，用 stopRecording 获取音频 */
  startRecording() {
    return new Promise((resolve, reject) => {
      if (!this.supportsRecording()) {
        reject(new Error('browser-no-recording'));
        return;
      }

      navigator.mediaDevices.getUserMedia({
        audio: {
          sampleRate: this.RECORD_SAMPLE_RATE,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        }
      }).then((stream) => {
        const audioCtx = new (window.AudioContext || window.webkitAudioContext)({
          sampleRate: this.RECORD_SAMPLE_RATE,
        });
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        const source = audioCtx.createMediaStreamSource(stream);
        const processor = audioCtx.createScriptProcessor(4096, 1, 1);

        this._audioChunks = [];
        this._recordSampleRate = audioCtx.sampleRate;
        this.isRecording = true;

        processor.onaudioprocess = (e) => {
          if (!this.isRecording) return;
          const inputData = e.inputBuffer.getChannelData(0);
          this._audioChunks.push(new Float32Array(inputData));
        };

        source.connect(processor);
        processor.connect(audioCtx.destination);

        this._audioCtx = audioCtx;
        this._audioStream = stream;

        this._recordTimer = setTimeout(() => {
          if (this.isRecording) this.stopRecording();
        }, this.RECORD_MAX_DURATION);

        resolve(); // 初始化完成即 resolve，不等到录音结束
      }).catch((err) => {
        if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
          reject(new Error('not-allowed'));
        } else {
          reject(new Error('mic-error'));
        }
      });
    });
  },

  /** 停止录音，返回 Promise<Blob|null>（WAV Blob） */
  stopRecording() {
    return new Promise((resolve) => {
      if (!this.isRecording) {
        resolve(null);
        return;
      }

      this.isRecording = false;
      if (this._recordTimer) {
        clearTimeout(this._recordTimer);
        this._recordTimer = null;
      }

      try {
        if (this._audioStream) {
          this._audioStream.getTracks().forEach(t => t.stop());
        }
        if (this._audioCtx && this._audioCtx.state !== 'closed') {
          this._audioCtx.close();
        }
      } catch (e) {}

      const totalLen = this._audioChunks.reduce((s, c) => s + c.length, 0);
      if (totalLen === 0) {
        resolve(null);
        return;
      }

      const merged = new Float32Array(totalLen);
      let offset = 0;
      for (const chunk of this._audioChunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      this._audioChunks = [];

      const wavBlob = this._encodeWAV(merged, this._recordSampleRate);
      resolve(wavBlob);
    });
  },

  /** 将 Float32Array PCM 编码为 WAV Blob */
  _encodeWAV(samples, sampleRate) {
    const buf = new ArrayBuffer(44 + samples.length * 2);
    const v = new DataView(buf);

    const w = (off, str) => { for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i)); };
    w(0, 'RIFF');
    v.setUint32(4, 36 + samples.length * 2, true);
    w(8, 'WAVE');
    w(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    w(36, 'data');
    v.setUint32(40, samples.length * 2, true);

    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }

    return new Blob([buf], { type: 'audio/wav' });
  },
};

function showVoiceBar() {
  let bar = document.getElementById('voicePlayingBar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'voicePlayingBar';
    bar.className = 'voice-bar';
    bar.innerHTML = '<span>胖墩儿正在朗读</span>'
      + '<button class="btn-stop-voice" type="button" onclick="Voice.stopSpeak()">停止朗读</button>';
    // 插入到消息区之前（顶栏下方第一条）
    const msgArea = document.getElementById('messagesArea');
    if (msgArea) {
      msgArea.parentNode.insertBefore(bar, msgArea);
    } else {
      document.body.appendChild(bar);
    }
  }
  bar.classList.add('show');
}

function hideVoiceBar() {
  const bar = document.getElementById('voicePlayingBar');
  if (bar) bar.classList.remove('show');
}

// 页面首次点击时初始化语音合成
document.addEventListener('click', () => Voice.initSpeech(), { once: true });
