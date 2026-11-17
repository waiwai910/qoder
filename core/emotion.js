/**
 * 胖墩儿 AI 智能体 — 情绪识别
 * 忠实移植自 backend/emotion_detector.py（关键词库与安抚策略一字未改）。
 */

export const EMOTION_KEYWORDS = {
  轻度: [
    '没劲', '无聊', '闷得慌', '没意思', '没精神',
    '不想动', '不太开心', '有点烦', '没胃口',
    '睡不着', '老忘事', '不中用', '没人说话',
  ],
  中度: [
    '孤独', '难受', '没人管', '心烦', '太累了',
    '伤心', '难过', '害怕', '担心', '想哭',
    '心里堵', '没人理', '不想要了', '活够了',
  ],
  重度: [
    '活着没意思', '不想活了', '死了算了', '活不下去',
    '活着干啥', '没盼头', '太遭罪', '熬不住',
    '撑不下去了', '真的累了',
  ],
};

export const SOOTHE_PROMPTS = {
  轻度: '（用户表达了轻微负面情绪，请在回应中多加入一点共情和关心，语气更温和些）',
  中度: '（用户表达了明显的负面情绪，请以安抚为主，多倾听、少提问，表达理解和陪伴，不要说教）',
  重度: '（用户表达了严重负面情绪，请立刻表达深切关心和陪伴，传递\'我在这里陪着你\'的温暖，不说任何大道理。建议老人跟身边人或儿女聊聊）',
};

const LEVELS = ['重度', '中度', '轻度'];

export function detectEmotion(text) {
  const s = String(text || '');
  const matched = new Set();
  for (const level of LEVELS) {
    for (const kw of EMOTION_KEYWORDS[level]) {
      if (s.includes(kw)) matched.add(kw);
    }
  }

  if (matched.size === 0) {
    return { level: 'normal', keywords: [], soothe_prompt: '', has_emotion: false };
  }

  let detectedLevel = 'normal';
  for (const level of LEVELS) {
    if (EMOTION_KEYWORDS[level].some((kw) => matched.has(kw))) {
      detectedLevel = level;
      break;
    }
  }

  const resultKeywords = [...matched].filter((kw) => EMOTION_KEYWORDS[detectedLevel].includes(kw));
  return {
    level: detectedLevel,
    keywords: resultKeywords,
    soothe_prompt: SOOTHE_PROMPTS[detectedLevel] || '',
    has_emotion: true,
  };
}