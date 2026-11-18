/**
 * 把构建产物同步到 Sites 工具认可的「当前会话目录」，让 prepare_site 能找到站点项目。
 *
 * 背景：Desktop 的站点操作绑定在本会话的可信目录（get_context.local.projectRoot），
 * 而源码仓库在别的盘；不匹配时 prepare_site 直接回 sites_current_session_required。
 * 所以这里只复制 sites/build.mjs 的两份输出（静态包 + Functions 包）到会话目录下的
 * 站点项目里，仓库本身仍是唯一真源；改完代码重跑 build + sync 即可。
 *
 *   node sites/dev/sync-session.mjs [会话目录] [--clean]
 *
 * 默认只覆盖不删除（删除任何文件都需要先取得许可）；--clean 才会清掉目标里的多余文件。
 */
import { cpSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const argv = process.argv.slice(2);

function sessionRoot() {
  const given = argv.find((a) => !a.startsWith('--'));
  if (!given) {
    console.error('用法：node sites/dev/sync-session.mjs <会话目录>（会话目录取自 get_context.local.projectRoot，不要自己编）');
    process.exit(1);
  }
  return resolve(given);
}

const SESSION = sessionRoot();
const TARGET = join(SESSION, 'pangduner-site');
const PARTS = [
  ['sites/app/dist', 'dist'],
  ['sites/app/functions', 'functions'],
];

for (const [src, dest] of PARTS) {
  const from = join(REPO, src);
  if (!statSync(from, { throwIfNoEntry: false })) {
    console.error(`缺少构建产物：${from}（先跑 node sites/build.mjs）`);
    process.exit(1);
  }
  const to = join(TARGET, dest);
  mkdirSync(to, { recursive: true });
  cpSync(from, to, { recursive: true });
  console.log(`已同步 ${src} → ${to}`);
}

if (argv.includes('--clean')) {
  const wanted = new Set(PARTS.map(([, dest]) => dest));
  for (const name of readdirSync(TARGET)) {
    if (wanted.has(name) || name.endsWith('.qoder.site')) continue;
    rmSync(join(TARGET, name), { recursive: true, force: true });
    console.log(`清理目标里的多余项：${name}`);
  }
} else {
  console.log('（未删除任何文件；需要清理请显式加 --clean）');
}

console.log(`\n站点项目目录：${TARGET}`);
console.log('prepare_site 参数：projectRoot=该目录，webDirectory="dist"，functionDirectory="functions"');
