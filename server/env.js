/**
 * 轻量 .env 加载器（无第三方依赖）。
 * 查找顺序：PANGDUNER_ENV_FILE 指定 → 项目根 .env。不覆盖已存在的环境变量。
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = join(__dirname, '..');

export function loadEnv() {
  const candidates = [
    process.env.PANGDUNER_ENV_FILE,
    join(PROJECT_ROOT, '.env'),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      const text = readFileSync(candidate, 'utf-8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let value = trimmed.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        if (!(key in process.env)) process.env[key] = value;
      }
      break;
    }
  }
}

export function cfg() {
  return {
    llmBaseUrl: process.env.PANGDUNER_LLM_BASE_URL || 'https://api.deepseek.com',
    llmApiKey: process.env.PANGDUNER_LLM_API_KEY || '',
    llmModel: process.env.PANGDUNER_LLM_MODEL || 'deepseek-chat',
    llmMaxTokens: parseInt(process.env.PANGDUNER_LLM_MAX_TOKENS || '768', 10),
    llmTemperature: parseFloat(process.env.PANGDUNER_LLM_TEMPERATURE || '0.4'),
    llmTimeoutSeconds: parseFloat(process.env.PANGDUNER_LLM_TIMEOUT_SECONDS || '18'),
    dashscopeApiKey: process.env.PANGDUNER_DASHSCOPE_API_KEY || '',
    asrModel: process.env.PANGDUNER_ASR_MODEL || 'qwen3-asr-flash',
    ocrModel: process.env.PANGDUNER_OCR_MODEL || 'qwen3-vl-plus',
    didiMcpKey: process.env.PANGDUNER_DIDI_MCP_KEY || '',
    didiSandbox: (process.env.PANGDUNER_DIDI_SANDBOX || 'true').toLowerCase() !== 'false',
    amapKey: process.env.PANGDUNER_AMAP_KEY || '',
    port: parseInt(process.env.PANGDUNER_PORT || '8765', 10),
    weather: {
      cityId: process.env.PANGDUNER_WEATHER_CITY_ID || '101050101',
      apiKey: process.env.PANGDUNER_WEATHER_API_KEY || '',
      apiHost: process.env.PANGDUNER_WEATHER_API_HOST || '',
      amapCity: process.env.PANGDUNER_AMAP_WEATHER_CITY || '230100',
      amapKey: process.env.PANGDUNER_AMAP_KEY || '',
    },
  };
}