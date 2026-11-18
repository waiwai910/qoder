/**
 * 胖墩儿 · Qoder Sites 密钥/配置适配器（替代 server/env.js 的 .env 读取）。
 * 字段名、默认值与 server/env.js 的 cfg() 完全一致，唯一区别是取值来源：
 * 站点 Functions 用 Secrets，由入口注入 getter（Deno 侧为 Deno.env.get）。
 * 密钥不进前端、不进静态文件、不进 git。
 */

let read = (name) => globalThis.process?.env?.[name];

/** 入口在启动时绑定运行时的环境变量读取方式。 */
export function bindEnvGetter(getter) {
  read = getter;
}

export function cfg() {
  return {
    llmBaseUrl: read('PANGDUNER_LLM_BASE_URL') || 'https://api.deepseek.com',
    llmApiKey: read('PANGDUNER_LLM_API_KEY') || '',
    llmModel: read('PANGDUNER_LLM_MODEL') || 'deepseek-chat',
    llmMaxTokens: parseInt(read('PANGDUNER_LLM_MAX_TOKENS') || '768', 10),
    llmTemperature: parseFloat(read('PANGDUNER_LLM_TEMPERATURE') || '0.4'),
    llmTimeoutSeconds: parseFloat(read('PANGDUNER_LLM_TIMEOUT_SECONDS') || '18'),
    dashscopeApiKey: read('PANGDUNER_DASHSCOPE_API_KEY') || '',
    asrModel: read('PANGDUNER_ASR_MODEL') || 'qwen3-asr-flash',
    ocrModel: read('PANGDUNER_OCR_MODEL') || 'qwen3-vl-plus',
    didiMcpKey: read('PANGDUNER_DIDI_MCP_KEY') || '',
    didiSandbox: (read('PANGDUNER_DIDI_SANDBOX') || 'true').toLowerCase() !== 'false',
    amapKey: read('PANGDUNER_AMAP_KEY') || '',
    weather: {
      cityId: read('PANGDUNER_WEATHER_CITY_ID') || '101050101',
      apiKey: read('PANGDUNER_WEATHER_API_KEY') || '',
      apiHost: read('PANGDUNER_WEATHER_API_HOST') || '',
      amapCity: read('PANGDUNER_AMAP_WEATHER_CITY') || '230100',
      amapKey: read('PANGDUNER_AMAP_KEY') || '',
    },
  };
}

export { read as readEnv };
