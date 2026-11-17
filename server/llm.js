/**
 * LLM 调用适配器：DeepSeek（主，与原版一致）→ 通义千问（备）→ 抛错交由管线本地兜底。
 * 返回 {reply, finishReason}，由 core/pipeline.js 做完整性校验与重试。
 */

async function postChat(baseUrl, apiKey, model, messages, { maxTokens, temperature, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`LLM HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    const choice = data.choices?.[0];
    return {
      reply: choice?.message?.content || '',
      finishReason: choice?.finish_reason || 'unknown',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createLLM(cfg) {
  const timeoutMs = cfg.llmTimeoutSeconds * 1000;
  return async function llm(messages, purpose = 'chat', overrides = {}) {
    const opts = {
      maxTokens: overrides.maxTokens || cfg.llmMaxTokens,
      temperature: overrides.temperature ?? cfg.llmTemperature,
      timeoutMs: overrides.timeoutMs || timeoutMs,
    };
    if (cfg.llmApiKey) {
      try {
        return await postChat(cfg.llmBaseUrl, cfg.llmApiKey, cfg.llmModel, messages, opts);
      } catch (e) {
        console.warn(`[胖墩儿] 主 LLM 失败（${purpose}）: ${e.message}`);
      }
    }
    if (cfg.dashscopeApiKey) {
      try {
        return await postChat(
          'https://dashscope.aliyuncs.com/compatible-mode/v1',
          cfg.dashscopeApiKey,
          'qwen-plus',
          messages,
          opts,
        );
      } catch (e) {
        console.warn(`[胖墩儿] 备用 LLM 失败（${purpose}）: ${e.message}`);
      }
    }
    throw new Error('所有 LLM 均不可用');
  };
}