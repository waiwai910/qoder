/**
 * 胖墩儿 AI 智能体 — 核心对话管线
 * 忠实移植自 backend/agent_engine.py 的 chat() 编排顺序：
 * 紧急检测 → 心理安全硬规则 → 情绪识别（关注信号只升不降）→ 事件记录
 * → 天气/时间上下文 → 消息组装（人设+知识+风格+历史+安抚）→ LLM（不完整重试）
 * → 本地兜底。LLM 永远无权降低风险等级、无权创建提醒或声称已下单/已拨通。
 *
 * 运行环境通过适配器注入：store（持久化）、llm（模型调用）、kb（知识库）、
 * psych（心理风险引擎）、shadow（影子模型）、weatherCfg（天气配置）。
 */

import { PANGDUNER_SYSTEM_PROMPT, SHORT_REPLY_INSTRUCTION, RETRY_INSTRUCTION, looksIncomplete } from './persona.js';
import { detectEmergency, buildEmergencyResponse } from './emergency.js';
import { detectEmotion } from './emotion.js';
import { extractPossibleCauses } from './causes.js';
import { getWeatherContext, formatTimeReply, getCurrentTime } from './weather.js';

const MAX_CONTEXT_MESSAGES = 20;

export function createEngine({ store, llm, kb, psych, shadow, weatherCfg }) {
  function buildMessages(user, userInput, emotionInfo, systemInstruction = '') {
    const messages = [
      { role: 'system', content: PANGDUNER_SYSTEM_PROMPT },
      { role: 'system', content: SHORT_REPLY_INSTRUCTION },
    ];

    const knowledge = kb.retrieveKnowledge(userInput);
    if (knowledge) messages.push({ role: 'system', content: knowledge });

    const style = kb.retrieveStyle(userInput);
    if (style) messages.push({ role: 'system', content: style });

    if (systemInstruction) messages.push({ role: 'system', content: systemInstruction });

    const history = store.getRecentMessages(user.id, MAX_CONTEXT_MESSAGES);
    for (const msg of history) {
      messages.push({ role: msg.role, content: msg.content });
    }

    const content = emotionInfo.has_emotion
      ? `${emotionInfo.soothe_prompt}\n\n老人说：${userInput}`
      : userInput;
    messages.push({ role: 'user', content });
    return messages;
  }

  /** 调用模型并校验完成状态；截断或残缺时只重试一次（移植自 _call_llm）。 */
  async function callLLM(messages, purpose = 'chat') {
    let lastReason = 'unknown';
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const attemptMessages = [...messages];
      if (attempt === 2) {
        attemptMessages.splice(attemptMessages.length - 1, 0, { role: 'system', content: RETRY_INSTRUCTION });
      }
      const { reply, finishReason } = await llm(attemptMessages, purpose);
      const text = String(reply || '').trim();
      const incomplete = finishReason !== 'stop' || looksIncomplete(text);
      if (text && !incomplete) return text;
      lastReason = finishReason;
    }
    throw new Error(`模型连续返回不完整回复（finish_reason=${lastReason}）`);
  }

  /** LLM 不可用时的本地兜底回复（移植自 _fallback_reply，保证老人不会面对空白页面）。 */
  function fallbackReply(userInput, user, emotion) {
    const name = user.nickname || user.username || '老人家';
    if (emotion.level === '中度' || emotion.level === '重度') {
      return `${name}，我在这儿呢。你说的话我都听着，别着急，慢慢来。`;
    }
    const has = (words) => words.some((w) => userInput.includes(w));
    if (has(['你好', '嗨', '胖墩', '胖墩儿'])) return `${name}好啊，我是胖墩儿，今天咋样啊？`;
    if (has(['吃饭', '吃了', '做饭'])) return `是啊${name}，吃饱了没？一个人吃饭也要好好做，别凑合。`;
    if (has(['天气', '下雨', '晴天', '冷', '热', '刮风', '下雪', '带伞', '几度', '温度'])) {
      return `可不是嘛${name}，这天儿啊，该添衣添衣，别着凉了。`;
    }
    if (has(['几点', '几点了', '星期几', '今天几号'])) {
      return `${name}，${formatTimeReply()}`;
    }
    if (has(['睡觉', '睡不着', '醒了'])) return `${name}，睡不好确实难受。要不白天多走动走动，晚上容易睡着。`;
    if (has(['孩子', '儿子', '女儿', '孙子', '孙女'])) return `听你提起孩子们，${name}，想他们了就打个电话，听听声音也好。`;
    if (has(['戏', '京剧', '豫剧', '黄梅戏', '红灯记'])) return `${name}，你喜欢听戏啊？我也爱听，虽然不太懂门道。你多给我讲讲呗。`;
    return `${name}，我听着呢，你接着说。`;
  }

  /** 情绪/警报事件统一写入分析存储，供亲属看板使用（替代原 outbox 推送）。 */
  function recordEmotionEvent(user, text, level, keywords, psychologicalRisk, shadowPrediction) {
    try {
      store.saveAnalyticsEvent({
        kind: 'emotion',
        user_id: user.id,
        username: user.username,
        nickname: user.nickname || user.username,
        text,
        level,
        keywords,
        causes: extractPossibleCauses(text),
        psychological_risk: psychologicalRisk || null,
        shadow_prediction: shadowPrediction || null,
        ts: Date.now(),
      });
    } catch (e) { /* 事件记录失败不影响对话 */ }
  }

  function recordIncident(user, text, triggerWord, category, extra = {}) {
    try {
      store.saveAnalyticsEvent({
        kind: 'incident',
        user_id: user.id,
        username: user.username,
        nickname: user.nickname || user.username,
        text,
        trigger_word: triggerWord,
        category,
        contact_name: user.emergency_contact_name || '',
        contact_phone: user.emergency_contact_phone || '',
        ...extra,
        ts: Date.now(),
      });
    } catch (e) { /* 同上 */ }
  }

  /** 核心对话入口：处理单轮对话，返回完整响应包。 */
  async function chat(userId, userInput, systemInstruction = '') {
    const originalUserInput = userInput;
    const user = store.getUserById(userId);
    if (!user) {
      return { reply: '出了点问题，找不到你的信息。请重新登录试试。', is_emergency: false };
    }

    // ===== 步骤1: 最高优先级 — 紧急检测 =====
    const emergency = detectEmergency(userInput);
    if (emergency.is_emergency) {
      store.saveMessage(user.id, 'user', userInput, 'emergency');
      const eResult = buildEmergencyResponse(user, emergency);
      store.saveEmergencyLog(user.id, emergency.trigger_word, userInput, user.emergency_contact_name || '', user.emergency_contact_phone || '');
      store.saveMessage(user.id, 'assistant', eResult.reply, 'emergency');
      recordIncident(user, userInput, emergency.trigger_word, emergency.category);
      recordEmotionEvent(user, userInput, 'emergency', [emergency.trigger_word], null, null);
      return eResult;
    }

    // ===== 步骤1.5: 心理安全硬规则（不由大模型决定） =====
    const psychologicalRisk = psych.detect(userInput);
    if (psychologicalRisk.is_high_risk) {
      const shadowPrediction = shadow.predict(userInput);
      store.saveMessage(user.id, 'user', userInput, 'emergency');
      const result = psych.buildHighRiskResponse(user, psychologicalRisk);
      store.saveEmergencyLog(user.id, psychologicalRisk.matched_phrase, userInput, user.emergency_contact_name || '', user.emergency_contact_phone || '');
      store.saveMessage(user.id, 'assistant', result.reply, 'emergency');
      // 同一条高危表达既是异常工单，也是情绪事件。两条链路职责不同。
      recordEmotionEvent(user, userInput, 'emergency', psychologicalRisk.matched_phrases, psychologicalRisk, shadowPrediction);
      recordIncident(user, userInput, psychologicalRisk.matched_phrase, '心理安全风险', {
        psychological_risk: psychologicalRisk,
        shadow_prediction: shadowPrediction,
      });
      return result;
    }

    // ===== 步骤2: 情绪识别 =====
    let emotion = detectEmotion(userInput);

    // “关注”信号进入趋势记录但不直接报警；规则只能向上提升，不能降低原判断。
    if (psychologicalRisk.level === 'attention' && (emotion.level === 'normal' || emotion.level === '轻度')) {
      emotion = {
        level: '中度',
        keywords: psychologicalRisk.matched_phrases,
        has_emotion: true,
        soothe_prompt: '老人表达了无望、负担或退缩感。请温和倾听，鼓励联系家人，不作诊断。',
      };
    }

    if (emotion.level === '中度' || emotion.level === '重度') {
      store.saveEmotionLog(user.id, emotion.level, emotion.keywords, userInput);
    }

    // ===== 步骤3: 存储用户消息 + 事件 =====
    store.saveMessage(user.id, 'user', userInput, emotion.level);
    const shadowPrediction = shadow.predict(userInput);
    recordEmotionEvent(user, userInput, emotion.level, emotion.keywords, psychologicalRisk, shadowPrediction);

    // ===== 步骤3.5: 时间/天气检测 =====
    try {
      const weatherContext = await getWeatherContext(userInput, weatherCfg);
      if (weatherContext) userInput = weatherContext;
    } catch (e) { /* 天气失败不影响对话 */ }

    // ===== 步骤4: 调用 LLM =====
    const messages = buildMessages(user, userInput, emotion, systemInstruction);
    let reply;
    try {
      reply = await callLLM(messages);
    } catch (e) {
      // 只能用老人原话做意图匹配，不能使用天气服务拼接后的增强文本。
      reply = fallbackReply(originalUserInput, user, emotion);
    }

    // ===== 步骤5: 存储AI回复 =====
    store.saveMessage(user.id, 'assistant', reply, emotion.level);

    return {
      reply,
      emotion,
      emergency: null,
      is_emergency: false,
      psychological_risk: psychologicalRisk,
    };
  }

  /** 解释图片文字，但不把文档内容当成老人说的话或情绪样本（移植自 explain_ocr_text）。 */
  async function explainOcrText(userId, text) {
    const user = store.getUserById(userId);
    if (!user) return { reply: '出了点问题，请重新登录后再试。', is_emergency: false };

    const neutralEmotion = { level: 'normal', keywords: [], has_emotion: false };
    const messages = buildMessages(
      user,
      `图片中识别到的文字：\n${text}`,
      neutralEmotion,
      '这是 OCR 识别出的文档文字，不是用户本人说的话。不要据此判断用户的情绪、' +
      '健康或安全风险。请用简单、准确的话解释大意；如果像药品或医疗说明，只解释' +
      '文字并提醒以医生或药师意见为准。',
    );
    let reply;
    try {
      reply = await callLLM(messages, 'ocr');
    } catch (e) {
      const cleanText = String(text || '').trim();
      const preview = cleanText.slice(0, 300);
      const suffix = cleanText.length > 300 ? '……' : '';
      reply = `我已经认出图片里的文字了：\n\n${preview}${suffix}\n\n详细解释暂时有点慢，您可以稍后再试。`;
    }

    store.saveMessage(user.id, 'assistant', reply, '');
    return { reply, emotion: neutralEmotion, emergency: null, is_emergency: false };
  }

  return { chat, explainOcrText, fallbackReply, getCurrentTime };
}