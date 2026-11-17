/**
 * 云端语音识别：DashScope qwen3-asr-flash（OpenAI 兼容接口，base64 音频直传）。
 * 替代原版本地 faster-whisper；普通话/粤语均可识别（不指定 language，自动检测）。
 * 失败时返回 {text:'', error}，前端回退浏览器语音识别或提示打字。
 */

export function createAsr(cfg) {
  return async function transcribe(wavBuffer) {
    if (!cfg.dashscopeApiKey) {
      return { text: '', error: '语音识别服务未配置，请打字输入或换个浏览器试试' };
    }
    if (!wavBuffer || wavBuffer.length < 100) {
      return { text: '', error: '没有听清，请再说一遍' };
    }
    const dataUri = `data:audio/wav;base64,${Buffer.from(wavBuffer).toString('base64')}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.dashscopeApiKey}`,
        },
        body: JSON.stringify({
          model: cfg.asrModel || 'qwen3-asr-flash',
          messages: [
            { role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUri } }] },
          ],
          stream: false,
          asr_options: { enable_itn: true },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.warn(`[胖墩儿] ASR HTTP ${res.status}: ${body.slice(0, 200)}`);
        return { text: '', error: '语音识别暂时不可用，请打字输入试试' };
      }
      const data = await res.json();
      const text = String(data.choices?.[0]?.message?.content || '').trim();
      return { text };
    } catch (e) {
      console.warn(`[胖墩儿] ASR 异常: ${e.message}`);
      return { text: '', error: '语音识别暂时不可用，请打字输入试试' };
    } finally {
      clearTimeout(timer);
    }
  };
}