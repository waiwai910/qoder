/**
 * 一条命令跑完 Sites 版自检：打包 → 起本地函数宿主 → 依次跑三套在线用例 + 补充用例 → 收尾。
 *
 *   node sites/dev/verify.mjs [--port 8791] [--keep]
 *
 * --keep 跑完不关服务器，方便继续手工点页面（http://127.0.0.1:<port>/）。
 * 在线用例里的真实 LLM/ASR/OCR 断言在没配 PANGDUNER_* 密钥时靠确定性兜底通过：
 * 判定链路（紧急/心理/情绪/状态机/隐私）不受密钥影响，模型措辞才受影响。
 */
import { spawn, execFileSync } from 'node:child_process';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const argv = process.argv.slice(2);
const portAt = argv.indexOf('--port');
const PORT = portAt >= 0 ? Number(argv[portAt + 1]) : 8791;
const BASE = `http://127.0.0.1:${PORT}/functions/v1/app`;

function run(label, args) {
  console.log(`\n===== ${label} =====`);
  try {
    execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
    return true;
  } catch (error) {
    console.log(`（${label} 退出码 ${error.status ?? '异常'}）`);
    return false;
  }
}

if (!run('校验迁移 SQL sites/dev/check-migration.mjs', ['sites/dev/check-migration.mjs'])) process.exit(1);
if (!run('range 翻页定点自检 sites/dev/test-paging.mjs（页宽 1000）', ['sites/dev/test-paging.mjs', '1000'])) process.exit(1);
if (!run('range 翻页定点自检 sites/dev/test-paging.mjs（页宽 100）', ['sites/dev/test-paging.mjs', '100'])) process.exit(1);
if (!run('打包 sites/build.mjs', ['sites/build.mjs'])) process.exit(1);

const child = spawn(process.execPath, ['sites/dev/local-node.mjs', '--reset', '--port', String(PORT)], {
  cwd: ROOT,
  stdio: ['ignore', 'inherit', 'inherit'],
});
child.on('error', (error) => {
  console.error('本地函数宿主启动失败:', error.message);
  process.exit(1);
});

async function waitReady(seconds = 25) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch (e) { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

const ready = await waitReady();
let ok = ready;
if (!ready) console.error(`本地函数宿主在 ${PORT} 上没起来`);
else {
  ok = run('离线全套 tests/run-all.js（165 项）', ['tests/run-all.js']) && ok;
  ok = run('在线冒烟 tests/live-smoke.js（33 项）', ['tests/live-smoke.js', BASE]) && ok;
  ok = run('看板流程 tests/dashboard-flow.js（10 项）', ['tests/dashboard-flow.js', BASE]) && ok;
  ok = run('Sites 补充自检 sites/dev/extra-flows.mjs', ['sites/dev/extra-flows.mjs', BASE]) && ok;
}

if (argv.includes('--keep') && ok) {
  console.log(`\n[verify] 保持运行：http://127.0.0.1:${PORT}/ （Ctrl+C 结束）`);
} else {
  child.kill('SIGTERM');
  console.log(`\n[verify] ${ok ? '全部通过' : '有失败项'}，本地宿主已关闭`);
}
process.exit(ok ? 0 : 1);
