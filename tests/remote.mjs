/**
 * 公网回归入口：对已发布的 Sites 站点跑 tests/live-smoke.js 与 tests/dashboard-flow.js。
 *
 *   node tests/remote.mjs https://<站点域名>            # 两个套件都跑
 *   node tests/remote.mjs https://<站点域名> live-smoke  # 只跑一个（live-smoke / dashboard-flow）
 *
 * 直接把站点根地址喂给老脚本会全灭，两个原因都在这里兜住：
 *   1) 业务路由挂在 /functions/v1/app 前缀下（平台没有路由/rewrite 字段），根地址下同源 /api/* 是 404；
 *   2) 网关要求 POST 带 Origin，且只接受 scheme://host。Node 侧 fetch 默认不发 Origin，
 *      缺了回 403 sites_gateway_origin_forbidden，所以这里给目标站的请求统一补上。
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const API_PREFIX = '/functions/v1/app';
const SUITES = {
  'live-smoke': 'live-smoke.js',
  'dashboard-flow': 'dashboard-flow.js',
};
const SUMMARY = /=+ (\S+)：(\d+) 通过，(\d+) 失败 =+/;

function usage(message) {
  console.error('用法：node tests/remote.mjs https://<站点域名> [live-smoke | dashboard-flow]');
  if (message) console.error(message);
  process.exit(2);
}

/** 站点地址 → { origin, base }：允许传根域名，也允许直接把带前缀的地址贴进来。 */
function resolveTarget(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch (e) {
    usage(`无法解析地址：${raw}`);
  }
  if (!/^https?:$/.test(url.protocol)) usage(`只接受 http/https，收到 ${url.protocol}`);
  const pathname = url.pathname.replace(/\/+$/, '');
  const base = `${url.origin}${pathname.startsWith(API_PREFIX) ? pathname : API_PREFIX}`;
  return { origin: url.origin, base };
}

const suiteFlag = process.argv.indexOf('--suite');
if (suiteFlag >= 0) {
  // 子进程：补上 Origin 头，把带前缀的 base 塞回 argv[2]，原样跑一个套件。
  const { origin, base } = resolveTarget(process.argv[suiteFlag + 2]);
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    let target;
    try {
      target = new URL(typeof input === 'string' ? input : input.url);
    } catch (e) {
      return nativeFetch(input, init);
    }
    if (target.origin !== origin) return nativeFetch(input, init);
    const headers = new Headers((init && init.headers) || undefined);
    if (!headers.has('origin')) headers.set('Origin', origin);
    return nativeFetch(input, { ...init, headers });
  };
  process.argv[2] = base;
  await import(new URL(`./${SUITES[process.argv[suiteFlag + 1]]}`, import.meta.url));
} else {
  // 父进程：先预检公网可达性，再逐个套件起子进程。
  if (!process.argv[2]) usage('缺少站点地址');
  const { origin, base } = resolveTarget(process.argv[2]);
  const wanted = process.argv[3] ? [process.argv[3]] : Object.keys(SUITES);
  for (const name of wanted) if (!SUITES[name]) usage(`未知套件：${name}，可选 ${Object.keys(SUITES).join(' / ')}`);

  console.log(`公网回归目标：${base}`);
  let probe;
  try {
    probe = await fetch(`${base}/api/health`, { headers: { Origin: origin } });
  } catch (e) {
    usage(`${base}/api/health 请求失败：${e.message}`);
  }
  if (probe.status !== 200) usage(`${base}/api/health → HTTP ${probe.status}，先确认站点已发布、地址没写错。`);
  console.log('  预检 /api/health → 200');

  const tally = [];
  for (const name of wanted) {
    console.log(`\n===== ${name} =====`);
    const result = await new Promise((done) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--suite', name, origin], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let buffer = '';
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString();
        process.stdout.write(chunk);
      });
      child.on('close', (exitCode) => {
        const hit = SUMMARY.exec(buffer);
        done({ name, passed: hit ? Number(hit[2]) : 0, failed: hit ? Number(hit[3]) : 0, exitCode });
      });
    });
    tally.push(result);
  }

  const passed = tally.reduce((n, t) => n + t.passed, 0);
  const failed = tally.reduce((n, t) => n + t.failed, 0);
  console.log(`\n========== 公网合计：${passed} 通过，${failed} 失败 ==========`);
  for (const t of tally) {
    console.log(`  - ${t.name}：${t.passed} 通过 / ${t.failed} 失败`
      + (t.exitCode ? `（子进程退出码 ${t.exitCode}，可能有检查项没跑完）` : ''));
  }
  process.exit(passed > 0 && failed === 0 ? 0 : 1);
}
