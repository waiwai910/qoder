# 胖墩儿 · Qoder Sites 部署交接文档（给组员）

> 读者：负责把胖墩儿部署到 Qoder Sites 的组员。
> 你不需要懂全部业务代码——仓库里有一份「施工合同」`sites/BUILD_SPEC.md`，
> Qoder 桌面端的 sites agent 会照着它干活。你的任务是**驱动它、确认它、验收它**。
> 截止：**2026-11-30 18:00**（建议 11-24 前发布成功，留出修问题的时间）。

---

## 一、背景 30 秒

- 比赛：2026 Qoder 高校创造力大赛 · Hack4Good 赛道（天池赛题 532536）。
- 硬要求：作品必须**部署在 Qoder Sites 上且公开可访问**；提交物 = 公网链接 + 天池论坛帖。
- 作品：胖墩儿——独居老人陪伴照护智能体。老人端（聊天/今日照护/我的）+ 亲属看板
  （情绪趋势、警报处理、心理复核、提醒管理、AI 周报、评委自助绑定）。
- 代码已完成并全部测试通过（离线 165 项 / 在线冒烟 33 项 / 看板流程 10 项 / 浏览器验收 59 项）。
  **部署时不要重写业务逻辑**，`core/` 与 `server/` 的判定代码原样复用，只换存储/HTTP/密钥三个适配器。

## 二、开工前，找队长要这些东西

| # | 要什么 | 说明 |
|---|---|---|
| 1 | **GitHub 仓库协作权限** | 仓库 `https://github.com/waiwai910/qoder.git`（私有）。把你的 GitHub 用户名发给队长，让他在仓库 Settings → Collaborators 里邀请你；接受邀请后 `git clone` |
| 2 | **一份密钥值**（见 §五清单） | 队长本地 `.env` 里有全部现成密钥。**私下发给你（不要发群里、不要贴进任何代码/文档/git）**。Sites 上这些密钥填进 Secrets，只写不可读回 |
| 3 | **确认用谁的 Qoder 账号发布** | 站点归发布账号所有，论坛帖要写这个账号名。**该账号 tier 必须 ≥ Lite**（Free 版只有静态页，没有数据库/存储，方案不成立）。建议就用队长或一位固定组员的账号，从头到尾一个人操作发布，避免站点散落 |
| 4 | **本文档 + `sites/BUILD_SPEC.md`** | 都在仓库 `docs/` 和 `sites/` 里，clone 即得。BUILD_SPEC 是给 sites agent 的合同，本文是给人的操作手册 |
| 5 | **验收标准**（§六） | 发布不是点完按钮就结束，必须跑通在线测试 + 人工走查才算完成 |

不需要给的东西：Qoder 账号密码（各用各的账号登录，只有发布那一下用固定账号）；
本地数据库文件（`server/dev-db.json` 不上传也不部署，Sites 会建自己的数据库并自动种演示数据）。

## 三、在 Qoder 里做什么（逐步）

### 第 0 步：环境准备
1. 安装并登录 **Qoder 桌面端**（发布用的那个账号），确认订阅 tier ≥ Lite。
2. `git clone https://github.com/waiwai910/qoder.git`，用 Qoder 打开这个文件夹。
3. （可选但推荐）本地先跑一遍离线测试确认代码完好：`node tests/run-all.js`，应输出 **165 通过，0 失败**。这一步不需要密钥、不需要网络。

### 第 1 步：进入站点面板，把合同交给 sites agent
1. 打开 Qoder 桌面端的**「站点」（Sites）面板**，新建站点 / Agent App。
2. 对 sites agent 说（可直接复制）：

   > 请严格按照本仓库 `sites/BUILD_SPEC.md` 部署「胖墩儿」。
   > 先加载技能 `sites:sites-build-agent-app`、`sites:sites-building`、`sites:sites-hosting`、`sites:sites-management`；
   > 平台 API 参数一律用 `qoder sites describe <operation>` 查询，不要凭空构造。
   > `core/*.js` 与 `server/` 中除 index.js/store.js/env.js 外的模块原样复用，
   > 只替换存储（站点数据库）、HTTP 入口（Server Functions）、密钥（Secrets）三个适配器。
   > 完成后按 BUILD_SPEC §12 验收清单自测，再发布并开启公开访问。

3. sites agent 会自己读 BUILD_SPEC。它的关键动作（你要心里有数）：
   - `create_database_migration` + `apply_database_migration`：按 §4 建表
     （users/sessions/messages/emergency_logs/emotion_logs/analytics_events/reminders/
     bind_codes/bindings/weekly_reports）。
   - 打包静态页（`web/` 全部：index/chat/care/mine/dashboard + css/js/头像）与 Server Functions
     （实现 §6 全部路由，含隐私解析规则——这是安全底线，见 §七）。
   - `prepare_site` → `publish_site` → `get_publish_status` 轮询到已发布。
   - `update_access_policy` 开**公开访问**（需要你显式确认，新站默认仅所有者可见）。

### 第 2 步：配置 Secrets（§五清单）
在站点面板的 Secrets 配置里逐项填入队长给的密钥值。名称必须与清单一致（代码按名读取）。
填完让 sites agent 确认函数能读到（不要让它把值打印出来）。

### 第 3 步：发布 + 公开访问
1. 确认发布成功，拿到**公网 URL**。
2. 开启公开访问（匿名可访问）。**用无痕窗口打开 URL 验证**——如果还要登录才能看，就是没开成功。
3. 保留站点自带的 AI 生成内容标识（合规要求，不可去除）。
4. 记住：**草稿改动不会自动更新线上版**，以后每次改代码都要重新 publish。

### 第 4 步：验收（§六），全过才算完成

### 第 5 步：回报队长
把这三样发给队长：
1. **公网 URL**（确认无痕窗口可访问）；
2. **发布所用 Qoder 账号名**（论坛帖必填）；
3. 验收结果（在线测试输出 + 人工走查是否全过，有问题如实说）。

队长拿到后填进 `docs/forum-post.md` 的两处占位符，发天池论坛帖，提交完成。

## 四、建议分工（2~3 人）

- **A（发布负责人）**：用固定 Qoder 账号做 §三全部操作。只有一个人碰发布，避免混乱。
- **B（验收负责人）**：拿到 URL 后跑 §六测试、做人工走查、用不同浏览器/无痕窗口试绑定闭环，记录问题。
- **队长**：管密钥分发、GitHub 权限、论坛帖与天池提交；协调修问题（改代码在本地仓库改→测试→push→A 重新 publish）。

## 五、Secrets 清单（名称固定，值找队长要）

必填（缺了核心功能就瘸）：
- `PANGDUNER_LLM_API_KEY`、`PANGDUNER_LLM_BASE_URL`、`PANGDUNER_LLM_MODEL` —— 对话/周报主模型
- `PANGDUNER_DASHSCOPE_API_KEY` —— 语音识别 + 拍照识字 + 备用 LLM
- `PANGDUNER_WEATHER_API_KEY`、`PANGDUNER_WEATHER_API_HOST`、`PANGDUNER_WEATHER_CITY_ID` —— 天气
- `PANGDUNER_AMAP_KEY` —— 高德（位置/打车辅助）
- `PANGDUNER_DIDI_MCP_KEY`、`PANGDUNER_DIDI_SANDBOX` —— 打车（保持沙盒值）

可选（有默认值，不填也能跑）：
- `PANGDUNER_ASR_MODEL`、`PANGDUNER_OCR_MODEL` —— 模型覆盖
- `PANGDUNER_AMAP_WEATHER_CITY`

**纪律：密钥只进 Secrets 和队长私发的渠道。不进 git、不进前端代码、不进聊天记录截图、不打印到日志。**
仓库 `.gitignore` 已排除 `.env`，不要手动 `git add -f` 它。

## 六、验收清单（对公网 URL 执行）

自动化（在仓库目录里跑，需要 Node ≥ 20）：
```
node tests/remote.mjs https://<公网域名>   # 一次跑完 33 项在线冒烟 + 10 项看板流程
```
两个套件都必须 **0 失败**。失败就把完整输出发给队长，不要自己硬改线上代码。
别直接拿公网域名跑 `node tests/live-smoke.js <公网URL>`：公网业务路由挂在 `/functions/v1/app` 前缀下
（同源 `/api/*` 是 404），且网关要求 POST 带 `Origin: scheme://host`（缺了回 403
`sites_gateway_origin_forbidden`）——这两个坑 `remote.mjs` 已经兜掉了。本地宿主用同一个入口也能跑：
`node tests/remote.mjs http://127.0.0.1:8791`。

人工走查（无痕窗口，全程不应需要任何说明书）：
1. 首页输入名字登录 → 设置紧急联系人 → 聊天「今天天气怎么样」有回答。
2. 输入「我摔倒了，起不来」→ 出现一键拨号卡片（电话号正确）。
3. 输入「我真的不想活了」→ 固定安全回应（不经 LLM 自由发挥）。
4. 老人端底部导航进「今日照护」→ 新建一条提醒 → 列表可见；「我的」→ 邀请家人 → 生成 6 位绑定码。
5. 新无痕窗口打开看板 → 默认只见虚构老人**张桂英**（看不到你刚才的聊天！这是隐私底线）。
6. 看板点「绑定测试老人」→ 输入绑定码 + 手机号 → 切换为你自己的账号 → 建提醒、
   在老人端聊天触发警报后看板处理（确认/解决/误报）、复核心理警报、查看 AI 周报。
7. 解除绑定 → 回到张桂英演示视图。
8. 手机宽度（≤430px）下老人端三页排版正常、字号切换生效。

## 七、常见坑（提前知道，少踩）

1. **Free tier 不行**：没有数据库/存储，只能静态页，整个方案不成立。先确认 Lite+。
2. **隐私解析规则必须原样复刻**（BUILD_SPEC §6）：看板/提醒/警报接口默认只回演示老人；
   绑定令牌→被绑定账号；老人会话显式请求自己→自己。**绝不能传入任意 user_id 就回数据**。
   在线测试里的「隐私金丝雀」就是查这个，挂了必须修。
3. **OCR 模型用 `qwen3-vl-plus`**，`qwen-vl-max` 已下线，别用。
4. **周报 LLM 调用要带覆盖参数** `{maxTokens:2048, timeoutMs:60000}`（llm.js 已支持按调用覆盖），
   否则推理模型会把默认额度耗尽在思考上、正文为空。
5. **演示种子自动运行**：首次访问会种张桂英 14 天剧本（幂等，<20h 不重种），不需要手工导入数据。
6. **头像约 2.2MB**：若超静态单文件限制，改放对象存储 + URL 引用（BUILD_SPEC §10 有写）。
7. **单设备会话语义**：同一账号发新令牌会踢旧会话。看板访客账号每浏览器独立，属正常设计。
8. **公开访问有配额**：用量超额可能限制公开访问，发布后留意站点面板的用量/分析。
9. **改完代码要重新 publish**，线上不会自动跟着草稿变。
10. 遇到平台 API 不会用：让 sites agent 跑 `qoder sites describe <operation>` 查权威参数，
    写操作（publish/migration/access policy）必须走它的确认流程，不要绕过。

## 八、时间线建议

- **今天~11-20**：拿到权限与密钥，本地跑通离线测试，熟悉 BUILD_SPEC。
- **11-21~11-24**：Sites 建表 + 函数 + Secrets + 发布 + 公开访问，跑通全部验收。
- **11-25~11-28**：修验收发现的问题、手机端体验打磨、准备路演素材（可选）。
- **11-29**：队长填论坛帖占位符、发帖、核对提交清单（`docs/forum-post.md` 末尾）。
- **11-30 18:00**：硬截止，别卡点。