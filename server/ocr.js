/**
 * 拍照识字：DashScope qwen-vl-max 提取图片文字（替代原版本地 RapidOCR）。
 * 只做文字提取；解释由对话管线的 explainOcrText 完成（与原版两段式一致，
 * OCR 文本不进入情绪判断）。
 */

export function createOcr(cfg) {
  return async function recognize(imageBuffer, mimeType = 'image/jpeg') {
    if (!cfg.dashscopeApiKey) {
      return { text: '', error: '识字服务未配置' };
    }
    const dataUri = `data:${mimeType};base64,${Buffer.from(imageBuffer).toString('base64')}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 40000);
    try {
      const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.dashscopeApiKey}`,
        },
        body: JSON.stringify({
          model: cfg.ocrModel || 'qwen3-vl-plus',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: dataUri } },
                {
                  type: 'text',
                  text: '请逐字读出这张图片里的所有文字，按原来的顺序输出，不要解释、不要翻译、不要添加任何图片里没有的内容。如果图片里没有清楚的文字，只输出：无文字。',
                },
              ],
            },
          ],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.warn(`[胖墩儿] OCR HTTP ${res.status}: ${body.slice(0, 200)}`);
        return { text: '', error: '识字服务暂时不可用' };
      }
      const data = await res.json();
      let text = String(data.choices?.[0]?.message?.content || '').trim();
      if (text === '无文字') text = '';
      return { text };
    } catch (e) {
      console.warn(`[胖墩儿] OCR 异常: ${e.message}`);
      return { text: '', error: '识字服务暂时不可用' };
    } finally {
      clearTimeout(timer);
    }
  };
}