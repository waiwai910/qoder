/**
 * 实验性字符 n-gram 风险分类器，仅旁路记录，严禁参与告警决策。
 * 忠实移植自 backend/shadow_risk_model.py（char-ngram-nb-v0）。
 */

export const MODEL_NAME = 'char-ngram-nb-v0';

function features(text) {
  const clean = String(text || '').trim().split(/\s+/).join('');
  const out = [];
  for (let i = 0; i < Math.max(0, clean.length - 1); i += 1) {
    out.push(clean.slice(i, i + 2));
  }
  return out;
}

export function createShadowRiskModel(cases) {
  const counts = { normal: new Map(), attention: new Map(), high: new Map() };
  const totals = { normal: 0, attention: 0, high: 0 };
  const documents = { normal: 0, attention: 0, high: 0 };
  const vocabulary = new Set();

  for (const c of cases) {
    const label = c.expected;
    documents[label] += 1;
    for (const f of features(c.text)) {
      counts[label].set(f, (counts[label].get(f) || 0) + 1);
      totals[label] += 1;
      vocabulary.add(f);
    }
  }
  const documentCount = cases.length;
  const vocabSize = Math.max(1, vocabulary.size);

  function predict(text) {
    const feats = features(text);
    const scores = {};
    for (const label of ['normal', 'attention', 'high']) {
      let score = Math.log((documents[label] + 1) / (documentCount + 3));
      const denominator = totals[label] + vocabSize;
      for (const f of feats) {
        score += Math.log(((counts[label].get(f) || 0) + 1) / denominator);
      }
      scores[label] = score;
    }
    const peak = Math.max(...Object.values(scores));
    const probabilities = {};
    let total = 0;
    for (const [key, value] of Object.entries(scores)) {
      probabilities[key] = Math.exp(value - peak);
      total += probabilities[key];
    }
    for (const key of Object.keys(probabilities)) probabilities[key] /= total;
    const predicted = Object.keys(probabilities).reduce((a, b) => (probabilities[a] >= probabilities[b] ? a : b));
    return {
      model: MODEL_NAME,
      predicted_level: predicted,
      confidence: Math.round(probabilities[predicted] * 10000) / 10000,
      authoritative: false,
    };
  }

  return { predict };
}