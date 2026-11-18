/**
 * 胖墩儿 · Qoder Sites 语料适配器（替代 server/data.js 的 node:fs 读取）。
 *
 * 语料在构建期（sites/build.mjs）就用 core/rag.js 的同一套归一化规则预处理成
 * server/corpus/*.js 里的 JS 字面量，随 Functions 包发布；运行期不再读文件、不再归一化。
 * 对外接口与 server/data.js 完全一致，因此 server/demo-seed.js 的
 * `import { loadPsychEngine, loadShadowModel } from './data.js'` 原样可用。
 */
import { createKnowledgeBase } from '../core/rag.js';
import { createPsychRiskEngine } from '../core/psych-risk.js';
import { createShadowRiskModel } from '../core/shadow-risk.js';
import psychKnowledge from './corpus/psych-knowledge.js';
import psychCases from './corpus/psych-cases.js';
import { RAG_CATEGORIES } from './corpus/rag.js';
import { STYLE_ENTRIES } from './corpus/style.js';

let cachedKnowledge = null;

export function loadKnowledge() {
  if (cachedKnowledge) return cachedKnowledge;
  const categories = {};
  for (const [category, entries] of Object.entries(RAG_CATEGORIES)) {
    if (!entries.length) {
      console.log(`[胖墩儿] 知识库文件未找到: ${category}`);
      continue;
    }
    categories[category] = entries;
    console.log(`[胖墩儿] 知识库已加载: ${category}（${entries.length} 条）`);
  }

  const styleEntries = STYLE_ENTRIES.map((entry) => ({ ...entry }));
  console.log(`[胖墩儿] 风格库已加载: ${styleEntries.length} 条陪伴示例`);

  cachedKnowledge = createKnowledgeBase({ categories, styleEntries });
  return cachedKnowledge;
}

export function loadPsychEngine() {
  return createPsychRiskEngine(psychKnowledge);
}

export function loadShadowModel() {
  return createShadowRiskModel(psychCases);
}
