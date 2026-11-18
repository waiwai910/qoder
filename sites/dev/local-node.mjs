/**
 * 本地自检服务器：用 Node 跑「Sites 版」代码（app.js + store.js + 假数据库）。
 *
 *   node sites/build.mjs && node sites/dev/local-node.mjs [--port 8765] [--reset]
 *
 * 默认端口 8765：dist/ 里的前端在 localhost 上会把接口基址算成 `http://<host>:8765`，
 * 换端口只会影响页面自身的探测，测试用 baseUrl 指过去即可。
 *
 * 路由：<anything>/api/*  → sites/app/functions/app.js（业务路径与站点函数一致）
 *       其余              → sites/app/dist/ 静态文件
 *
 * 在线验收（BUILD_SPEC §12）：
 *   node tests/live-smoke.js     http://127.0.0.1:8765/functions/v1/app
 *   node tests/dashboard-flow.js http://127.0.0.1:8765
 */
import { createServer } from 'node:http';
import { readFile, stat as fsStat } from 'node:fs/promises';
import { join, dirname, resolve, extname, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFakeDb, removeFakeDbFile } from './fake-db.mjs';
import { loadEnv } from '../../server/env.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const APP = join(ROOT, 'sites', 'app');
const DIST = join(APP, 'dist');
const ENTRY = join(APP, 'functions', 'app.js');
const DB_FILE = join(HERE, '.data', 'db.json');

const argv = process.argv.slice(2);
const argValue = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
};
const PORT = Number(argValue('port', process.env.PANGDUNER_SITES_PORT || 8765));
if (argv.includes('--reset')) removeFakeDbFile(DB_FILE);

const { application } = await import(pathToFileURL(ENTRY).href);
const db = createFakeDb({ file: DB_FILE });
const handle = application({ db });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

async function serveStatic(pathname, response) {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  const target = join(DIST, rel || 'index.html');
  if (!target.startsWith(DIST)) {
    response.writeHead(403).end('forbidden');
    return;
  }
  const info = await fsStat(target).catch(() => null);
  const file = info?.isDirectory() ? join(target, 'index.html') : target;
  const body = await readFile(file).catch(() => null);
  if (!body) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
    return;
  }
  response.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream' });
  response.end(body);
}

const env = loadEnv() || process.env;
const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || '127.0.0.1'}`);
  if (!(url.pathname.startsWith('/api/') || url.pathname.includes('/functions/v1/'))) {
    await serveStatic(url.pathname, response);
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const headers = new Headers();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const key = request.rawHeaders[i];
    if (!/^(host|connection|keep-alive|transfer-encoding|upgrade)$/i.test(key)) headers.append(key, request.rawHeaders[i + 1]);
  }
  try {
    const webRequest = new Request(url.href, {
      method: request.method,
      headers,
      body: hasBody ? Buffer.concat(chunks) : undefined,
    });
    const webResponse = await handle({ request: webRequest, requestId: `local-${Date.now()}` });
    const buf = Buffer.from(await webResponse.arrayBuffer());
    response.writeHead(webResponse.status, Object.fromEntries(webResponse.headers));
    response.end(buf);
  } catch (error) {
    console.error('[dev] 处理失败:', error);
    response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ detail: '服务内部错误' }));
  }
});

server.listen(PORT, () => {
  const keys = ['PANGDUNER_LLM_API_KEY', 'PANGDUNER_DASHSCOPE_API_KEY']
    .map((name) => `${name}=${env[name] ? '已配置' : '未配置'}`)
    .join('  ');
  console.log(`[dev] Sites 版胖墩儿本地自检：http://127.0.0.1:${PORT}/`);
  console.log(`[dev] 接口前缀：http://127.0.0.1:${PORT}/functions/v1/app/api/health`);
  console.log(`[dev] 数据文件：${DB_FILE}`);
  console.log(`[dev] 密钥：${keys}（未配置时 LLM/ASR/OCR 走确定性兜底，管线判定不受影响）`);
});
