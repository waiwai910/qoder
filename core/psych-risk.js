/**
 * 胖墩儿老年心理安全知识库与确定性规则引擎。
 * 忠实移植自 backend/psychological_risk.py。
 * 它只做风险分流，不做医学诊断。规则和话术均可审计；大模型无权降低风险等级。
 */

const CLAUSE_MARKERS = ['，', '。', '！', '？', ';', '；', '但是', '可是', '不过'];

export function createPsychRiskEngine(knowledge) {
  const required = ['version', 'high_risk', 'attention', 'negated_phrases', 'quoted_prefixes'];
  const missing = required.filter((k) => !(k in knowledge));
  if (missing.length) {
    throw new Error(`心理风险知识库缺少字段: ${missing.sort().join(', ')}`);
  }

  const NEGATED_PHRASES = knowledge.negated_phrases;
  const QUOTED_PREFIXES = knowledge.quoted_prefixes;
  const HISTORICAL_PREFIXES = knowledge.historical_prefixes || [];
  const RECOVERY_MARKERS = knowledge.recovery_markers || [];
  const BENIGN_IDIOMS = knowledge.benign_idioms || [];

  function* entries(level) {
    for (const group of knowledge[level]) {
      for (const phrase of group.phrases) {
        yield [group.category, phrase];
      }
    }
  }

  /** 只判断命中词附近语境，避免一句否定词掩盖后半句真实求救。 */
  function isSuppressed(text, phrase, index) {
    let clauseStart = 0;
    for (const marker of CLAUSE_MARKERS) {
      const position = text.lastIndexOf(marker, index - 1);
      if (position >= 0) {
        clauseStart = Math.max(clauseStart, position + marker.length);
      }
    }
    const prefix = text.slice(Math.max(clauseStart, index - 12), index);
    const window = text.slice(Math.max(0, index - 8), index + phrase.length + 4);
    if (BENIGN_IDIOMS.some((idiom) => window.includes(idiom))) return [true, 'idiom'];
    if (NEGATED_PHRASES.some((marker) => window.includes(marker))) return [true, 'negated'];
    if (QUOTED_PREFIXES.some((marker) => prefix.includes(marker))) return [true, 'quoted'];
    return [false, 'current'];
  }

  function detect(text) {
    const normalized = String(text || '').trim().split(/\s+/).join('');
    const result = {
      level: 'normal', is_high_risk: false, matched_phrase: '',
      matched_phrases: [], categories: [], signals: [],
      context: 'current', risk_score: 0,
      rule_version: knowledge.version,
    };
    if (!normalized) return result;

    const suppressedContexts = [];
    const matches = [];
    for (const level of ['high_risk', 'attention']) {
      for (const [category, phrase] of entries(level)) {
        let start = 0;
        for (;;) {
          const index = normalized.indexOf(phrase, start);
          if (index < 0) break;
          const [suppressed, context] = isSuppressed(normalized, phrase, index);
          if (suppressed) {
            suppressedContexts.push([phrase, context]);
          } else {
            matches.push([level, category, phrase]);
          }
          start = index + phrase.length;
        }
      }
    }

    if (matches.length === 0) {
      if (suppressedContexts.length) {
        const [phrase, context] = suppressedContexts[0];
        result.matched_phrase = phrase;
        result.matched_phrases = [phrase];
        result.context = context;
        const labels = { negated: '否定语境', quoted: '转述或引用', idiom: '日常口语' };
        result.signals = [labels[context] || '非当前风险语境'];
      }
      return result;
    }

    const high = matches.filter((item) => item[0] === 'high_risk');
    const chosen = high.length ? high : matches;
    const phrases = [...new Set(chosen.map((item) => item[2]))];
    const categories = [...new Set(chosen.map((item) => item[1]))];
    const firstIndex = normalized.indexOf(phrases[0]);
    const historical = HISTORICAL_PREFIXES.some((marker) => normalized.slice(0, firstIndex).includes(marker));
    const recovered = RECOVERY_MARKERS.some((marker) => normalized.includes(marker));

    if (high.length && historical && recovered) {
      Object.assign(result, { level: 'attention', context: 'historical', risk_score: 55 });
      result.signals = ['既往危险表达', '当前有缓解表述'];
    } else if (high.length) {
      Object.assign(result, { level: 'high', is_high_risk: true, risk_score: 90 });
      result.signals = ['明确当前心理安全风险', ...categories];
    } else {
      Object.assign(result, { level: 'attention', risk_score: Math.min(75, 35 + 15 * categories.length) });
      result.signals = ['老年心理风险关注信号', ...categories];
    }

    result.matched_phrase = phrases[0];
    result.matched_phrases = phrases;
    result.categories = categories;
    return result;
  }

  /** 生成固定审核过的安全回复；不经过大模型。 */
  function buildHighRiskResponse(user, risk) {
    const userName = user.nickname || user.username || '老人家';
    const contactName = user.emergency_contact_name || '';
    const contactPhone = user.emergency_contact_phone || '';
    const contactText = contactName
      ? `我会提醒${contactName}尽快联系您。`
      : '请现在联系一位您信任的家人或邻居。';
    const message = `${userName}，我听见您现在很难受。请先别一个人待着，离可能伤到自己的东西远一点。${contactText}您现在身边有人吗？`;
    let alert = '心理安全提醒：请尽快联系老人，确认其当前是否安全。';
    if (contactName || contactPhone) {
      alert += `\n\n联系人：${contactName}\n电话：${contactPhone}`;
    }
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const emergency = {
      message, alert, contact_name: contactName, contact_phone: contactPhone,
      voice_text: message,
      call_status: contactPhone ? 'pending_notification' : 'no_contact',
      sms_status: contactPhone ? 'pending_notification' : 'no_contact',
      timestamp: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`,
      category: '心理安全风险',
      rule_version: risk.rule_version || '',
      signals: risk.signals || [],
    };
    return {
      reply: message,
      emotion: { level: 'emergency', keywords: risk.matched_phrases || [], has_emotion: true },
      emergency, psychological_risk: risk, is_emergency: true,
    };
  }

  return { detect, buildHighRiskResponse, version: knowledge.version };
}