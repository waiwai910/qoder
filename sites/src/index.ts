// deno-lint-ignore-file no-explicit-any
/**
 * 胖墩儿 · Qoder Sites 函数入口（Deno edge 运行时）。
 *
 * `_qoder/backend.mjs` 由平台在部署前注入，本地不存在，因此本地自检走 sites/dev/local-node.mjs。
 * 密钥通过 Secrets 注入为环境变量，这里读一次并绑给 env.js 的取值器（见 BUILD_SPEC §8）。
 */
import { createDatabaseClient, createSiteContext, errorResponse } from './_qoder/backend.mjs';
import { bindEnvGetter } from './env.js';
import { application } from './app.js';

bindEnvGetter((name: string) => {
  try {
    return Deno.env.get(name) ?? '';
  } catch {
    return ''; // 没有 --allow-env 时不致命：相关能力自行降级
  }
});

const handle = application({ db: createDatabaseClient() });

Deno.serve(async (request: Request) => {
  let context: any;
  try {
    // 默认会抹掉 Cookie / Authorization；胖墩儿的会话令牌走应用自己的 Bearer，必须显式保留。
    context = createSiteContext(request, { forwardApplicationCredentials: true });
    return await handle(context);
  } catch (error) {
    return errorResponse(error, context?.requestId);
  }
});
