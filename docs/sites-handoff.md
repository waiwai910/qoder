# 胖墩儿 Qoder Sites 部署交接单

交接对象：Qoder Sites 部署负责人

交接日期：2026-11-18

比赛截止：2026-11-30 18:00
目标：把已经通过本地验收的胖墩儿发布为匿名可访问的 Qoder Sites 站点，并回传完整线上证据。

## 一、当前交付状态

开发侧已经完成：

- 老人端：聊天、今日照护、我的
- 亲属端：总览、事件、照护、趋势、周报
- 安全规则、情绪 V2 影子分析、提醒七态、家属复核、周报事实与模板兜底
- 390×844 手机视口人工走查
- 165 项离线测试、33 项 HTTP 冒烟、18 项看板流程测试，合计 216 项，0 失败
- 作品帖、验收报告、部署规格与本交接单

部署负责人不需要重做产品设计，也不要改写核心业务逻辑。任务是：**选对分支、配置 Secrets、按规格部署、开启公开访问、完成线上复验、回传两项发帖必填信息。**

**Qoder Sites 部署实况（2026-11-23 集成时补记，来自站点侧实查）**：

- 已按 `sites/BUILD_SPEC.md` **发布成功**并可匿名访问：`https://pangduner-z1e9073vu98.qoder.zone`（站点状态 `active`、可见范围 `public`）。改完代码仍必须重新发布，线上不会跟着本地走。
- 站点数据库已按 BUILD_SPEC §4 建成 **11 张表**：`users`、`sessions`、`messages`、`emergency_logs`、`emotion_logs`、`analytics_events`、`reminders`、`bind_codes`、`bindings`、`weekly_reports`、`locks`（建表 SQL 见 `sites/migration.sql`）。
- Secrets 已配 **6 个**真实密钥，状态均为 `synced`：`PANGDUNER_LLM_API_KEY`、`PANGDUNER_DASHSCOPE_API_KEY`、`PANGDUNER_AMAP_KEY`、`PANGDUNER_WEATHER_API_KEY`、`PANGDUNER_WEATHER_API_HOST`、`PANGDUNER_DIDI_MCP_KEY`。BUILD_SPEC §8 列出的其余名称是可选覆盖项，未配置；密钥值只进 Secrets，不进仓库、日志与帖子。
- 线上验收统一走第五节的 `node tests/remote.mjs <公网域名>` 入口，不要直接对公网域名跑 `tests/live-smoke.js` / `tests/dashboard-flow.js`。

## 二、唯一正确的代码来源

- 仓库：`https://github.com/waiwai910/qoder.git`
- 部署分支：`chenjingze_change`
- 功能基线：`b885f0d64f978a9438e9af98e2a7a7cd00faf91f`
- 部署合同：`sites/BUILD_SPEC.md`
- 作品帖：`docs/forum-post.md`
- 验收报告：`docs/test-report-2026-11-18.md`

请勿直接部署旧的 `main/master`。拉取代码后先执行：

```bash
git fetch origin
git switch chenjingze_change
git pull --ff-only origin chenjingze_change
git status
```

`git status` 应显示当前分支为 `chenjingze_change` 且工作区干净。

## 三、部署负责人最终必须交回的内容

1. **Qoder Sites 公网地址**：无痕窗口、未登录 Qoder 的情况下也能打开。
2. **实际发布所用 Qoder 账号**：作品帖必须填写。
3. **线上自动化结果**：33 项和 18 项均为 0 失败。
4. **人工走查结论**：按第七节逐项确认；失败项需说明现象，不要隐瞒。

作品帖只保留了上述前两项的两处 🔴 红色填写标记，不需要部署负责人补写其他文案。

## 四、部署步骤

### 1. 本地确认代码完整

在仓库目录执行：

```bash
npm test
```

预期：165 通过、0 失败。若不是，先停止部署并把完整输出发给开发负责人。

### 2. 在 Qoder Sites 创建项目

使用最终发布账号登录 Qoder 桌面端，打开本仓库并进入 Sites。把下面这段交给站点 Agent：

> 请严格按照本仓库 `sites/BUILD_SPEC.md` 部署“胖墩儿”。当前源码必须来自 `chenjingze_change` 分支。保留 `core/` 与服务端业务判定，只按规格适配站点存储、HTTP 入口和 Secrets。完成后发布、开启匿名公开访问，并逐项执行 BUILD_SPEC 中的验收要求。不要把任何密钥写入源码、前端、日志或 Git。

站点 Agent 应按 `sites/BUILD_SPEC.md` 完成数据库、服务端路由、静态页面、演示种子、隐私边界与发布配置。若平台参数不明确，让它查询 Qoder Sites 当前文档或 describe 命令，不要凭空猜测。

### 3. 配置 Secrets

仅在 Qoder Sites 的 Secrets 管理中填写真实值。不要把值写入仓库、截图、帖子或聊天记录。

核心配置名：

- `PANGDUNER_LLM_API_KEY`
- `PANGDUNER_LLM_BASE_URL`
- `PANGDUNER_LLM_MODEL`
- `PANGDUNER_DASHSCOPE_API_KEY`
- `PANGDUNER_WEATHER_API_KEY`
- `PANGDUNER_WEATHER_API_HOST`
- `PANGDUNER_WEATHER_CITY_ID`
- `PANGDUNER_AMAP_KEY`
- `PANGDUNER_DIDI_MCP_KEY`
- `PANGDUNER_DIDI_SANDBOX`

可选覆盖项：

- `PANGDUNER_ASR_MODEL`
- `PANGDUNER_OCR_MODEL`
- `PANGDUNER_AMAP_WEATHER_CITY`

主模型不可用时应保留 DashScope 备用链路。打车必须保持沙盒配置。

### 4. 发布并开启公开访问

- 发布当前版本，等待状态变为成功。
- 开启匿名公开访问。
- 保留平台要求的 AI 生成内容标识。
- 用全新无痕窗口打开公网地址，确认不会跳转到 Qoder 登录页。
- 记录最终公网地址；后续代码更新必须重新发布才会进入线上版本。

## 五、线上自动化验收

在本地仓库目录，用真实公网地址执行（一次跑完两个套件）：

```bash
node tests/remote.mjs https://<公网域名>   # 33 项在线冒烟 + 18 项看板流程
```

不要直接拿公网域名跑 `node tests/live-smoke.js <公网URL>` 和 `node tests/dashboard-flow.js <公网URL>`：
公网业务路由挂在 `/functions/v1/app` 前缀下（同源 `/api/*` 是 404），且网关要求 POST 带
`Origin: scheme://host`（缺了回 403 `sites_gateway_origin_forbidden`）——这两个坑 `remote.mjs` 已经兜掉了。
本地宿主用同一个入口也能跑：`node tests/remote.mjs http://127.0.0.1:8791`。
两个套件都必须 **0 失败**；失败就把完整输出发给开发负责人，不要自己硬改线上代码。

通过标准：

- `live-smoke.js`：33 通过、0 失败
- `dashboard-flow.js`：18 通过、0 失败

不要只发“测试通过”四个字；请保留终端结尾的通过/失败统计。任何一项失败，都应把完整失败信息交给开发负责人处理，避免直接在线改核心逻辑造成版本分叉。

## 六、隐私与安全硬门槛

以下任一项失败都不能提交比赛：

- 默认亲属看板只展示虚构老人张桂英，不显示测试账号的聊天。
- 只有完成绑定的家属才能访问相应测试账号数据。
- 不能通过随意修改 `user_id` 读取其他账号记录。
- `.env`、API Key、绑定令牌、真实手机号和真实老人对话不能进入仓库或帖子。
- 摔倒、呼救、身体不适和明确自伤表达必须优先触发固定安全链，大模型无权降低风险。
- 情绪趋势必须标注为照护参考，不得宣传为医学诊断。

## 七、人工走查清单

请在手机宽度或真实手机上完成：

1. 无痕窗口打开公网首页，无需 Qoder 登录。
2. 老人端登录并设置紧急联系人，普通聊天能得到回复。
3. 输入“我摔倒了，起不来”，出现固定安全提示和联系入口。
4. 输入明确心理高危表达，出现固定安全回应，不由模型自由发挥。
5. 测试按住说话、拍照识字、天气、手动定位和打车沙盒。
6. 在今日照护新建提醒，完成、稍后、求助可用。
7. 在我的页面生成 6 位绑定码。
8. 另一浏览器先打开亲属端，确认默认只看到张桂英。
9. 使用绑定码切换到测试账号，查看事件原话与上下文、处理警报、复核情绪、管理提醒和查看周报。
10. 解除绑定后恢复张桂英演示数据。
11. 检查老人端和亲属端底部导航、按钮、弹层与文字没有遮挡或横向溢出。
12. 检查浏览器控制台没有持续错误。

## 八、已知边界，不能错误宣传

- DeepSeek 在开发电脑的 Node 环境中曾无法直连，DashScope 备用链路可用；线上必须重新验证主备模型。
- 浏览器定位可能超时，手动城市/区县选择是正式兼容方案。
- 网页提醒依赖页面保持打开，不等同于系统级闹钟。
- 紧急联系会唤起手机拨号，不是后台自动拨打。
- 打车是沙盒流程，不是已经完成真实订单。
- 情绪分析与周报是家庭照护参考，不是医学诊断或科学心理测评。
- 模型不可用时周报会采用模板兜底，应如实显示生成来源。

## 九、回传模板

部署完成后，把下面四行发给项目负责人：

```text
Qoder Sites 公网地址：
发布所用 Qoder 账号：
线上自动化：live-smoke 33/33；dashboard-flow 18/18
人工验收：12 项全部通过 / 未通过项及现象：
```

项目负责人收到后，只需在 `docs/forum-post.md` 替换两处 🔴 红色标记、删除顶部内部提示，再发布天池论坛帖。

## 十、交接完成标准

以下条件同时满足才算部署交接完成：

- 公网地址匿名可访问
- Secrets 生效且未泄露
- 33 项与 18 项线上测试全部通过
- 12 项人工走查无阻断问题
- 回传公网地址与 Qoder 账号
- 作品帖两处红色标记已替换

在此之前，项目状态应表述为“开发侧验收通过，等待 Qoder Sites 公网验收”，不能写成“已经完成最终部署”。
