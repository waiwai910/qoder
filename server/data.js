/**
 * 语料加载：私有 data/ 存在时优先使用；公开仓库回退到 sample-data/ 合成样例。
 * 与原版 agent_engine 的文件映射保持一致（京剧知识库原项目缺失，此处同样优雅跳过）。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_ROOT } from './env.js';
import { normalizeCategoryData, normalizeEntry, cleanInput, createKnowledgeBase } from '../core/rag.js';
import { createPsychRiskEngine } from '../core/psych-risk.js';
import { createShadowRiskModel } from '../core/shadow-risk.js';

const PRIVATE_DATA_DIR = join(PROJECT_ROOT, 'data');
const DATA_DIR = existsSync(PRIVATE_DATA_DIR)
  ? PRIVATE_DATA_DIR
  : join(PROJECT_ROOT, 'sample-data');

const CATEGORY_FILES = {
  心血管健康: 'rag/心血管健康.json',
  癌症防治: 'rag/癌症防治.json',
  中医与饮食养生: 'rag/中医与饮食养生.json',
  老年常见病: 'rag/老年常见病.json',
  兴趣爱好: 'rag/兴趣爱好.json',
  养生健康: 'rag/养生健康.json',
  健康之路: 'rag/健康之路.json',
  京剧: 'rag/京剧.json',
};

const STYLE_FILES = [
  'style/陪伴对话.json',
  'style/安全边界.json',
  'style/语言风格.json',
  'style/心理抚慰.json',
  'style/兴趣陪伴.json',
  'style/健康表达.json',
];

function readJson(relPath) {
  const p = join(DATA_DIR, relPath);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf-8'));
}

export function loadKnowledge() {
  const categories = {};
  for (const [category, relPath] of Object.entries(CATEGORY_FILES)) {
    const data = readJson(relPath);
    if (!data) {
      console.log(`[胖墩儿] 知识库文件未找到: ${category}`);
      continue;
    }
    const entries = normalizeCategoryData(data);
    categories[category] = entries;
    console.log(`[胖墩儿] 知识库已加载: ${category}（${entries.length} 条）`);
  }

  const styleEntries = [];
  for (const relPath of STYLE_FILES) {
    const data = readJson(relPath);
    if (!data) {
      console.log(`[胖墩儿] 风格库加载失败: ${relPath}`);
      continue;
    }
    for (const item of data) {
      const entry = normalizeEntry(item);
      if (entry && (entry.user || '').length >= 4) {
        entry.user = cleanInput(entry.user);
        styleEntries.push(entry);
      }
    }
  }
  console.log(`[胖墩儿] 风格库已加载: ${styleEntries.length} 条陪伴示例`);

  return createKnowledgeBase({ categories, styleEntries });
}

export function loadPsychEngine() {
  const knowledge = readJson('elder_psychological_risk.json');
  return createPsychRiskEngine(knowledge);
}

export function loadShadowModel() {
  const cases = readJson('psychological_risk_cases.json');
  return createShadowRiskModel(cases);
}
