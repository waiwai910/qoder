#!/usr/bin/env node
/**
 * 胖墩儿 · Qoder Sites 打包脚本。
 *
 *   node sites/build.mjs
 *
 * 产出（只写这两个目录，sites/app 下的 .qoder.site 等一律不动）：
 *   sites/app/dist/       静态站 = web/ 原样副本 + 4 处接口基址改写
 *   sites/app/functions/  Deno 入口 + 原样复用的 core/server + 构建期生成的语料与三个适配器
 *
 * 设计约束见 sites/BUILD_SPEC.md：core/*.js 与 server/ 里除 index.js/store.js/env.js 外的模块
 * 必须逐字节复用，只有「存储 / HTTP 入口 / 密钥」三个适配器是 Sites 版实现。
 * 因此本脚本对复用文件只做两类改动，且每处都要求「在源文件里恰好出现一次」，否则直接失败：
 *   1) asr.js / ocr.js 的 Buffer → base64（站点函数运行时没有 Node Buffer）；
 *   2) 前端 4 处 apiBase（站点接口挂在 /functions/v1/app 下，不是站点根路径）。
 *
 * 打包不删文件：上一轮留下、本轮不再产出的文件会被移到 sites/app/.stale/<时间戳>/ 下，
 * 需要回收空间时由人工确认后再删。
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, copyFileSync, renameSync, rmdirSync, existsSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeCategoryData, normalizeEntry, cleanInput } from '../core/rag.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const APP = join(ROOT, 'sites', 'app');
const DIST = join(APP, 'dist');
const FN = join(APP, 'functions');
const SRC = join(ROOT, 'sites', 'src');
const PRIVATE_DATA_DIR = join(ROOT, 'data');
const DATA_DIR = existsSync(PRIVATE_DATA_DIR) ? PRIVATE_DATA_DIR : join(ROOT, 'sample-data');
const STAMP = new Date().toISOString().replace(/[-:TZ]/g, '').slice(0, 14);

/** Functions 里接口前缀（平台把 /functions/v1/<函数名>/* 路由到站点函数）。 */
const API_PREFIX = '/functions/v1/app';

const SERVER_REUSE = [
  'llm.js', 'asr.js', 'ocr.js', 'taxi.js', 'analytics.js',
  'demo-seed.js', 'reminders.js', 'incidents.js', 'weekly.js',
];
const SRC_ADAPTERS = ['app.js', 'store.js', 'columns.js', 'logsafe.js', 'env.js', 'form.js', 'index.ts'];
const CORPUS_MODULES = ['rag.js', 'style.js', 'psych-knowledge.js', 'psych-cases.js'];

/** 与 server/data.js 的 CATEGORY_FILES / STYLE_FILES 一一对应（京剧原项目缺失 → 空数组，运行期同样打日志跳过）。 */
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

/** 前端接口基址改写：[相对 web/ 的路径, 原文, 替换文]。 */
const DIST_PATCHES = [
  [
    'js/chat.js',
    `    Chat.apiBase = '';`,
    `    Chat.apiBase = '${API_PREFIX}';`,
  ],
  [
    'js/elder.js',
    `    ? \`http://\${host}:\${window.location.port || 8765}\` : '';`,
    `    ? \`http://\${host}:\${window.location.port || 8765}\` : '${API_PREFIX}';`,
  ],
  [
    // 看板基址原在 dashboard.html 内联，现挪到 js/dashboard-v2.js 顶层 const。
    'js/dashboard-v2.js',
    ` ? \`http://\${host}:\${location.port || 8765}\` : '';`,
    ` ? \`http://\${host}:\${location.port || 8765}\` : '${API_PREFIX}';`,
  ],
  [
    'js/emergency.js',
    "(window.Chat?.apiBase || '') + '/api/user/'",
    `(window.Chat?.apiBase || window.Elder?.apiBase || '${API_PREFIX}') + '/api/user/'`,
  ],
];

/** 复用文件的运行期改写：[server/ 下的文件名, 原文, 替换文]。 */
const RUNTIME_BASE64_HELPER = `/** 站点函数运行时（Deno）没有全局 Buffer：字节 → base64 用 Web API 完成。 */
function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < view.length; i += 8192) {
    binary += String.fromCharCode.apply(null, view.subarray(i, i + 8192));
  }
  return btoa(binary);
}

`;
const SERVER_PATCHES = [
  [
    'asr.js',
    "const dataUri = `data:audio/wav;base64,${Buffer.from(wavBuffer).toString('base64')}`;",
    'const dataUri = `data:audio/wav;base64,${bytesToBase64(wavBuffer)}`;',
  ],
  [
    'ocr.js',
    "const dataUri = `data:${mimeType};base64,${Buffer.from(imageBuffer).toString('base64')}`;",
    'const dataUri = `data:${mimeType};base64,${bytesToBase64(imageBuffer)}`;',
  ],
];

function fail(message) {
  console.error(`[build] ${message}`);
  process.exit(1);
}

function exists(p) {
  return Boolean(statSync(p, { throwIfNoEntry: false }));
}

/** 要求 anchor 恰好出现一次，避免源文件改动后静默漏打补丁。 */
function replaceOnce(text, anchor, replacement, label) {
  const first = text.indexOf(anchor);
  if (first < 0) fail(`${label}：未找到锚点\n  ${anchor}`);
  if (text.indexOf(anchor, first + anchor.length) >= 0) fail(`${label}：锚点出现多次\n  ${anchor}`);
  return `${text.slice(0, first)}${replacement}${text.slice(first + anchor.length)}`;
}

function walk(dir, base = dir) {
  const out = [];
  if (!exists(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, base));
    else out.push({ full, rel: relative(base, full).replace(/\\/g, '/') });
  }
  return out;
}

/** 本轮不产出的旧文件移到 .stale/ 下（只移不删），并回收移空的目录。 */
function parkStale(dir, label, planned) {
  mkdirSync(dir, { recursive: true });
  const keep = new Set(planned);
  const staleRoot = join(APP, '.stale', STAMP, label);
  let moved = 0;
  for (const { full, rel } of walk(dir)) {
    if (keep.has(rel)) continue;
    const target = join(staleRoot, rel);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(full, target);
    moved += 1;
  }
  pruneEmpty(dir);
  return moved;
}

function pruneEmpty(dir) {
  if (!exists(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) pruneEmpty(full);
  }
  if (dir !== APP && statSync(dir).isDirectory() && readdirSync(dir).length === 0) rmdirSync(dir);
}

function writeOut(dir, rel, text) {
  const target = join(dir, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, 'utf-8');
}

// ---------- 0. 前置检查 ----------
const webDir = join(ROOT, 'web');
if (!exists(webDir) || !statSync(webDir).isDirectory()) fail('缺少 web/ 目录');
for (const f of SRC_ADAPTERS) {
  if (!exists(join(SRC, f))) fail(`缺少适配器 sites/src/${f}`);
}
if (!exists(join(SRC, 'server', 'data.js'))) fail('缺少适配器 sites/src/server/data.js');
for (const name of SERVER_REUSE) {
  if (!exists(join(ROOT, 'server', name))) fail(`缺少复用模块 server/${name}`);
}

// ---------- 1. 静态站 ----------
const webFiles = walk(webDir);
const distMoved = parkStale(DIST, 'dist', webFiles.map((f) => f.rel));
let distBytes = 0;
for (const { full, rel } of webFiles) {
  const target = join(DIST, rel);
  mkdirSync(dirname(target), { recursive: true });
  if (/\.(js|html|css|json|svg|txt)$/.test(rel)) writeFileSync(target, readFileSync(full, 'utf-8'), 'utf-8');
  else copyFileSync(full, target);
  distBytes += statSync(target).size;
}
for (const [rel, anchor, replacement] of DIST_PATCHES) {
  const target = join(DIST, rel);
  writeFileSync(target, replaceOnce(readFileSync(target, 'utf-8'), anchor, replacement, `dist/${rel} 接口基址`), 'utf-8');
}
console.log(`[build] dist：${webFiles.length} 个文件，${(distBytes / 1024 / 1024).toFixed(2)} MB（接口基址改写 ${DIST_PATCHES.length} 处${distMoved ? `，${distMoved} 个旧文件移到 .stale` : ''}）`);

// ---------- 2. 语料：构建期归一化成 JS 字面量 ----------
function readJson(relPath) {
  const p = join(DATA_DIR, relPath);
  if (!exists(p)) return null;
  return JSON.parse(readFileSync(p, 'utf-8'));
}

const ragCategories = {};
let ragCount = 0;
for (const [category, relPath] of Object.entries(CATEGORY_FILES)) {
  const data = readJson(relPath);
  const entries = data ? normalizeCategoryData(data) : [];
  ragCategories[category] = entries;
  ragCount += entries.length;
}

const styleEntries = [];
for (const relPath of STYLE_FILES) {
  const data = readJson(relPath);
  if (!data) {
    console.warn(`[build] 风格库缺失: ${relPath}`);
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

const psychKnowledge = readJson('elder_psychological_risk.json');
const psychCases = readJson('psychological_risk_cases.json');
if (!psychKnowledge || !psychCases) fail('私有 data/ 或公开 sample-data/ 缺少心理风险规则与评测样例');

const GENERATED = '/** 构建期由 sites/build.mjs 生成，请勿手改（归一化规则与 server/data.js 相同）。 */\n';
const corpusModules = {
  'server/corpus/rag.js': `${GENERATED}export const RAG_CATEGORIES = ${JSON.stringify(ragCategories)};\n`,
  'server/corpus/style.js': `${GENERATED}export const STYLE_ENTRIES = ${JSON.stringify(styleEntries)};\n`,
  'server/corpus/psych-knowledge.js': `${GENERATED}export default ${JSON.stringify(psychKnowledge)};\n`,
  'server/corpus/psych-cases.js': `${GENERATED}export default ${JSON.stringify(psychCases)};\n`,
};

// ---------- 3. 函数：原样复用 core/ 与 server/，加三个适配器 ----------
const coreFiles = readdirSync(join(ROOT, 'core')).filter((n) => n.endsWith('.js'));
const fnPlan = [
  ...SRC_ADAPTERS,
  ...coreFiles.map((n) => `core/${n}`),
  ...SERVER_REUSE.map((n) => `server/${n}`),
  'server/data.js',
  ...Object.keys(corpusModules),
];
const fnMoved = parkStale(FN, 'functions', fnPlan);

// parkStale 会回收移空的目录；全新克隆或清空产物后需要按计划重建父目录。
for (const rel of fnPlan) mkdirSync(dirname(join(FN, rel)), { recursive: true });

for (const name of SRC_ADAPTERS) copyFileSync(join(SRC, name), join(FN, name));
copyFileSync(join(SRC, 'server', 'data.js'), join(FN, 'server', 'data.js'));
for (const name of coreFiles) copyFileSync(join(ROOT, 'core', name), join(FN, 'core', name));

for (const [name, anchor, replacement] of SERVER_PATCHES) {
  const text = readFileSync(join(ROOT, 'server', name), 'utf-8');
  const patched = replaceOnce(text, anchor, replacement, `server/${name} base64`);
  // 帮助函数插在最后一个块注释之后（这两个文件都是「头注释 + export」的形状）
  const at = patched.indexOf('export function');
  if (at < 0) fail(`server/${name}：找不到 export function，无法插入 bytesToBase64`);
  writeOut(FN, `server/${name}`, `${patched.slice(0, at)}${RUNTIME_BASE64_HELPER}${patched.slice(at)}`);
}
for (const name of SERVER_REUSE) {
  if (SERVER_PATCHES.some((p) => p[0] === name)) continue;
  copyFileSync(join(ROOT, 'server', name), join(FN, 'server', name));
}

let corpusBytes = 0;
for (const [rel, literal] of Object.entries(corpusModules)) {
  writeOut(FN, rel, literal);
  corpusBytes += Buffer.byteLength(literal, 'utf-8');
}

// ---------- 4. 汇总 ----------
const fnFiles = walk(FN);
const fnBytes = fnFiles.reduce((sum, f) => sum + statSync(f.full).size, 0);
if (fnFiles.length !== fnPlan.length) {
  fail(`functions 文件数 ${fnFiles.length} 与计划 ${fnPlan.length} 不一致：\n  ${fnFiles.map((f) => f.rel).join('\n  ')}`);
}
console.log(`[build] 语料：RAG ${ragCount} 条（${Object.values(ragCategories).filter((v) => v.length).length} 类）`
  + ` + 风格 ${styleEntries.length} 条 → ${(corpusBytes / 1024 / 1024).toFixed(2)} MB`);
console.log(`[build] core ${coreFiles.length} 个、server 复用 ${SERVER_REUSE.length} 个、适配器 ${SRC_ADAPTERS.length + 1} 个`
  + `、生成 ${CORPUS_MODULES.length} 个语料模块${fnMoved ? `，${fnMoved} 个旧文件移到 .stale` : ''}`);
console.log(`[build] functions：${fnFiles.length} 个文件，${(fnBytes / 1024 / 1024).toFixed(2)} MB`);
console.log(`[build] 完成 → ${relative(ROOT, DIST)} / ${relative(ROOT, FN)}`);
