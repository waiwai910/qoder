# 胖墩儿 · Qoder Sites 部署规格（BUILD_SPEC）

> 本文档是给 **Qoder 桌面端「站点」面板里的 sites agent** 的施工合同。
> 它描述「要部署什么、保持什么不变、接口长什么样」；平台侧的具体胶水
> （Server Function 声明语法、站点数据库建表/读写 API、对象存储 API）由 sites
> agent 用自带技能与 `qoder sites describe <operation>` 获取，本文不臆造。
>
> 本地已有一份**零依赖、可运行**的同契约参考实现：`server/`（Node）。
> 部署时不要重写业务逻辑——`core/` 与 `server/` 里的判定/聚合代码应**原样复用**，
> 只把「存储、HTTP 入口、密钥读取」三个适配器换成 Sites 的对应能力。

---

## 0. 给 sites agent 的执行指引

1. 加载技能：`sites:sites-build-agent-app`（带数据库的 Agent App）、
   `sites:sites-building`、`sites:sites-hosting`、`sites:sites-management`。
2. 平台 API 的权威参数来源是 `qoder sites describe <operation>`（输入 JSON Schema）。
   涉及写操作（`prepare_site`/`publish_site`/`create_database_migration`/
   `apply_database_migration`/`upload_storage_file`/`update_access_policy` 等）
   必须走技能确认流程，不要手工构造请求绕过确认。
3. 只读操作可直接调用：`get_site`、`get_database_schema`、`query_database_rows`、
   `get_function_logs`、`list_storage_objects`、`get_analytics`、`get_site_access`。
4. 复用本仓库代码时，`core/*.js` 为**纯 ES module、无 Node 内置依赖**，可直接打包进
   Server Functions；`server/*.js` 中除 `index.js`（HTTP 入口）、`store.js`（JSON 存储）、
   `env.js`（.env 读取）外，其余（`llm.js`/`asr.js`/`ocr.js`/`taxi.js`/`data.js`/
   `analytics.js`/`demo-seed.js`/`multipart.js`）均为可复用逻辑，仅把 `fetch`/密钥来源
   适配到 Sites 运行时。
5. 完成后按 §12 验收清单自测，再发布并开启公开访问。

---

## 1. 目标与边界

**比赛硬约束**（2026 Qoder 高校创造力大赛 · Hack4Good）：
- 必须用 Qoder 开发、部署到 **Qoder Sites** 并**公开可访问**；截止 2026-11-30 18:00。
- 评分看：问题真实性 / 核心流程打开就能用 / 体验设计 / Qoder 使用深度。**技术复杂度不计分**。
- 因此目标是「保住胖墩儿的灵魂（人设 + 确定性安全管线 + RAG + 提醒状态机），
  把运行时搬到 Sites」，而不是追求架构复杂。

**Sites 能力边界**（已核实）：
- 不能跑自定义 Python/Node 常驻服务器；自定义服务端逻辑 = **Server Functions**。
- 提供**站点数据库**与**对象存储**；**Free 版仅静态页**，数据库/存储需 **Lite 及以上**。
- **Cloud Agents** 可承担 AI 计算并把结果写回站点数据库/存储（可选路径）。
- 无文档化的 cron；定时提醒用「客户端定时器 + 访问时兜底扫描」演示（见 §13）。
- 站点 AI 生成内容标识**不可去除**（合规要求，保留）。
- 公开访问需显式确认；新站默认仅所有者可见。

**保留 vs 替换**：
| 模块 | 处置 |
|---|---|
| 人设提示词 / 安全管线顺序 / 情绪·紧急·心理硬规则 / 影子模型 / RAG / 风格库 | **原样保留**（`core/`） |
| 提醒状态机语义 | **保留**（`reference/docs/reminder-domain.md`），云端演示 |
| 老人端网页 / 亲属看板网页 | **保留**（`web/`），仅改 API 基址与少量适配 |
| FastAPI 双后端 / PostgreSQL | 替换为 Server Functions + 站点数据库 |
| 本地 faster-whisper / RapidOCR | 替换为 DashScope 云端 ASR / VL-OCR |
| Fonoster 外拨电话 | 降级为 `tel:` 一键拨号 + 事件记录（如实标注） |
| Kotlin/Flutter 原生 App | 不上 Sites；留作路演视频素材 |

---

## 2. 架构总览

```
web/（静态页：index/chat/dashboard + css/js/头像）
   │  同源 fetch /api/*
   ▼
Server Functions（实现 §6 全部路由；注入适配器调用 core/pipeline.js）
   │            │              │
   │            │              └─ 外部 API：DeepSeek/DashScope(LLM)、DashScope(ASR/OCR)、
   │            │                 和风/高德(天气)、高德(逆地理)、滴滴 MCP(打车) —— 密钥走 Secrets
   │            └─ 站点数据库（§4 表；实现 §5 store 接口）
   └─ 对象存储（头像等静态大文件，可选；也可直接随静态包发布）
```

`core/pipeline.js` 通过 `createEngine({store, llm, kb, psych, shadow, weatherCfg})`
注入适配器，**与平台完全解耦**。Sites 版只需提供这六个适配器的 Sites 实现。

---

## 3. 目录与复用清单

- `core/`（**verbatim 复用**，纯 ES module）：
  `persona.js` `emergency.js` `emotion.js` `psych-risk.js` `shadow-risk.js`
  `causes.js` `rag.js` `weather.js` `pipeline.js`
- `data/`（语料，随包或对象存储）：
  `elder_psychological_risk.json`、`psychological_risk_cases.json`、
  `rag/*.json`（7 类，京剧缺失需优雅跳过）、`style/*.json`（6 类）
- `server/`（参考实现，逻辑复用、适配器替换）：
  `llm.js` `asr.js` `ocr.js` `taxi.js` `data.js` `analytics.js` `demo-seed.js` `multipart.js`
  （`index.js`/`store.js`/`env.js` 仅作契约参考，不直接部署）
- `web/`（静态发布）：`index.html` `chat.html` `dashboard.html` `css/` `js/` 头像
- `tests/`（验收）：`run-all.js`（离线 78 项）`live-smoke.js` `dashboard-flow.js`

---

## 4. 站点数据库 schema

用 `create_database_migration` + `apply_database_migration` 建表（字段对齐 `server/store.js`）。
建议表名与列：

- `users`：id(pk)、username(unique)、nickname、age_group、city、font_size、volume、
  emergency_contact_name/relation/phone、emergency_contact_2_name/relation/phone、
  is_demo(bool)、demo_seed_ts(ms)、created_at(ms)
- `sessions`：token(pk)、user_id、device_id、created_at(ms)　※单设备：发新令牌前删该 user 旧会话
- `messages`：id(pk)、user_id、role、content、emotion_level、is_emergency、ts(ms)
- `emergency_logs`：id、user_id、trigger_word、user_input、contact_name、contact_phone、ts
- `emotion_logs`：id、user_id、level、keywords(json)、user_input、ts
- `analytics_events`：id、user_id、kind('emotion'|'incident')、username、nickname、text、
  level、keywords(json)、causes(json)、psychological_risk(json)、shadow_prediction(json)、
  trigger_word、category、contact_name、contact_phone、level_incident、status、notified_whom、ts
  （incident 与 emotion 共用一表，用 kind 区分；多余列可空）
- `reminders`：id(pk)、user_id、title、time('HH:MM')、kind、important(bool)、state、
  state_ts(ms)、created_by、ts(ms)

索引：`messages(user_id, ts)`、`analytics_events(user_id, kind, ts)`、`reminders(user_id)`。
`analytics_events` 保留上限 5000 行（超出删最旧），与 store.js 一致。

---

## 5. store 适配器接口（core/pipeline.js 依赖）

Server Functions 内实现以下方法（语义见 `server/store.js`），读写站点数据库：

```
getUserById(id) / getUserByUsername(name) / listUsers()
createUser(username, nickname) -> id|null   updateUser(id, fields)
issueUserSession(userId, deviceId) -> token   validateSession(token) -> user|null
saveMessage(userId, role, content, emotionLevel, ts=now)
getRecentMessages(userId, limit=20) -> [{role,content}]
getChatHistory / getConversationHistory(userId, limit)
saveEmergencyLog(userId, triggerWord, text, contactName, contactPhone, ts=now)
getEmergencyLogs(userId, limit)
saveEmotionLog(userId, level, keywords, text, ts=now)   getEmotionLogs(userId, limit)
saveAnalyticsEvent(event)   getAnalyticsEvents({userId,kind,since,limit})
saveReminder(r) / listReminders(userId) / allReminders()
resetDemoData(userId)   flush()
```

注意 `saveMessage/saveEmergencyLog/saveEmotionLog` 的 **ts 可选参**（演示种子要写历史时间）。

---

## 6. HTTP API 契约（Server Functions 必须实现）

与 `server/index.js` 完全一致。除 `/api/health`、`/api/login`、`/api/voice-login` 外均需
`Authorization: Bearer <token>`。响应 JSON，UTF-8。

- `GET /api/health` → `{status:'ok',agent:'胖墩儿'}`
- `POST /api/login` `{username,nickname?,device_id(8..128)}` → `{user,is_new,need_emergency_setup,session_token}`
- `POST /api/voice-login` `{text,device_id}` → 同 login 或 `{error,matched:false}`
- `GET /api/users` → `{users}`
- `GET /api/user/:username` → `{user,recent_history,recent_emotions,recent_emergencies}`
- `POST /api/user/emergency-contact` `{username,contact_name,contact_phone}`
- `POST /api/user/emergency-contacts` `{username,contact_1{name,relation,phone},contact_2?}`（contact_1 姓名+电话必填）
- `POST /api/user/profile` `{username,nickname?,age_group?,city?,font_size?18..40}`
- `POST /api/user/settings` `{username,font_size?,volume?0.1..1.5}`
- `POST /api/chat` `{user_id,message(1..1000),location?<=80}` → 管线响应包（见下）
- `GET /api/chat/history?user_id&limit` / `GET /api/history/:id?limit`
- `GET /api/emotion-log/:id?limit` / `GET /api/emergency-log/:id?limit`
- `POST /api/asr` multipart `audio`(WAV) → `{text}` 或 `{text:'',error}`
- `POST /api/voice-chat` multipart `audio,user_id,location?` → 管线响应包 + `asr_text`
- `POST /api/ocr` multipart `image` → `{text}` 或 `{text:'',error}`
- `POST /api/ocr-chat` multipart `image,user_id` → 解释响应包 + `ocr_text`（情绪中性、不报警）
- `POST /api/location/reverse` `{lng,lat}` → `{city,district,address,error?}`
- `POST /api/taxi/estimate` / `POST /api/taxi/order`（滴滴 MCP，沙盒默认）
- `GET /api/analytics/overview` → 亲属看板聚合（§9，**仅演示账号**）
- `GET /api/reminders?user_id` / `POST /api/reminders` / `POST /api/reminders/state`
  （state 仅允许 triggered/completed/snoozed/help_requested/missed/cancelled）

**chat 响应包**：`{reply, emotion{level,keywords,has_emotion,soothe_prompt?}, emergency|null,
is_emergency, psychological_risk?}`；紧急时 `emergency` 含
`{message,alert,contact_name,contact_phone,voice_text,call_status:'one_tap_dial'|'no_contact',sms_status,timestamp}`。

**位置收敛**：`location` 只保留市/区县级文字注入 system 提示（移植 `index.js coarseLocationInstruction`），
不接收经纬度/门牌。

---

## 7. Server Functions 映射与外部调用

建议按域拆分函数（或单入口路由分发，二者皆可，契约不变）：
`auth`（login/voice-login/users/user/*）、`chat`（chat/history/voice-chat）、
`vision`（asr/ocr/ocr-chat）、`geo-taxi`（location/taxi）、`care`（analytics/reminders）。

- **llm 适配器**：复用 `server/llm.js` 逻辑——DeepSeek 主、DashScope qwen-plus 备、
  都失败抛错由管线兜底。密钥从 Secrets 读。`purpose` 区分 chat/ocr。
- **asr**：`server/asr.js`，DashScope `qwen3-asr-flash`（可配 `PANGDUNER_ASR_MODEL`），
  base64 `input_audio` + `asr_options.enable_itn`。
- **ocr**：`server/ocr.js`，DashScope `qwen3-vl-plus`（可配 `PANGDUNER_OCR_MODEL`；
  **不要用已下线的 qwen-vl-max**）。只提取文字；解释走 `explainOcrText`。
- **weather**：`core/weather.js` + 和风/高德配置；失败不影响对话。
- **taxi**：`server/taxi.js`，滴滴 MCP JSON-RPC（沙盒 base URL 默认）+ 高德 geo/regeo。
- **multipart**：复用 `server/multipart.js`（buffer 安全解析）。
- 可选 Cloud Agents 路径：把「趋势计算/异常发现」交给 Cloud Agents 写回站点 DB；
  但**安全判定必须留在确定性管线**，不得交给模型裁决。

---

## 8. Secrets 清单（值只写不可读回）

在 `/sites` 面板或 `sites-management` 配置（名称对齐 `server/env.js`）：
- `PANGDUNER_LLM_API_KEY`、`PANGDUNER_LLM_BASE_URL`、`PANGDUNER_LLM_MODEL`
- `PANGDUNER_DASHSCOPE_API_KEY`（ASR+OCR+备 LLM）
- `PANGDUNER_WEATHER_API_KEY`、`PANGDUNER_WEATHER_API_HOST`、`PANGDUNER_WEATHER_CITY_ID`
- `PANGDUNER_AMAP_KEY`、`PANGDUNER_AMAP_WEATHER_CITY`
- `PANGDUNER_DIDI_MCP_KEY`、`PANGDUNER_DIDI_SANDBOX`
- 可选模型覆盖：`PANGDUNER_ASR_MODEL`、`PANGDUNER_OCR_MODEL`

**严禁**把密钥写进前端代码、静态文件或 git。本地 `.env` 已 gitignore。

---

## 9. 演示数据种子 + 亲属看板聚合（隐私关键）

- 复用 `server/demo-seed.js`：虚构老人「张桂英」（联系人李敏/女儿/演示号 13800000000），
  14 天剧本（平稳→摔倒警报→恢复→心理高危→低落→回暖），每条消息跑**同一核心管线**生成事件。
  幂等：种子新鲜(<20h)跳过，过期仅 `resetDemoData(该账号)` 重种。
- 复用 `server/analytics.js buildOverview(store)`：只聚合 `username==='张桂英'` 的事件。
  **真实访客用自己账号的聊天绝不出现在看板**（已有金丝雀测试验证）。
- 看板页 `web/dashboard.html` 自动以「亲属访客xxxx」登录（每浏览器独立账号，避免单设备互踢），
  拉 `/api/analytics/overview` + 演示老人提醒；另含**提醒状态机互动演示**（操作访客自己的账号）。
- 统计口径（确定性、可复算）见 `analytics.js` 头部注释：单事件分 normal75/轻55/中35/重15/emergency10；
  日分=均值；置信度按样本量；风险等级 48h 紧急→高风险、7d 中度+或连续低落≥2→关注。

---

## 10. 前端适配点（web/ 已就绪，仅需确认）

- `chat.js` 的 `apiBase`：localhost 走 `http://host:port`，公网走同源 `''`。Sites 同源部署无需改。
- `dashboard.html` 已自包含（自动登录 + 单接口聚合），无需 chat.js。
- ASR 主路径为服务端 DashScope；浏览器 Web Speech 仅作兜底（国内不稳定）。
  如需在 `chat.js _finishVoiceRecording` 失败时回退浏览器识别，属可选小改。
- 头像等大文件可随静态包发布或放对象存储；`web/pangdun-avatar-v2.png` 约 2.2MB，
  若超静态单文件限制则改对象存储 + URL 引用。

---

## 11. 发布流程与访问控制

1. 确认账号 tier ≥ **Lite**（否则无数据库/存储，只能静态，方案不成立）。
2. `prepare_site`（打包静态 + functions + migration）→ `publish_site` → `get_publish_status` 轮询至已发布。
3. `update_access_policy` 开**公开访问**（需显式确认；匿名可访问）。
4. 保留站点 AI 内容标识（合规，不可去除）。
5. 记录公网 URL 用于天池作品帖。草稿改动不会自动更新已发布版，需重新 publish。
6. 用量合并计算、超额可能限制公开访问——发布后关注 `get_analytics`/配额。

---

## 12. 验收清单

离线（不需要网络/密钥）：`node tests/run-all.js` → 78 项全过，
含 14 条心理风险评测用例（H01-04 high / A01-05 attention / N01-05 normal）、
紧急/情绪检测、管线优先级（硬规则先于 LLM、只升不降）、重试与兜底、RAG、影子模型旁路。

在线（部署后对公网 URL 跑）：`node tests/live-smoke.js <baseUrl>` → 32 项，
含真实 LLM 对话、紧急/高危 HTTP 链路、**隐私金丝雀**、提醒状态机、语音登录。
`node tests/dashboard-flow.js <baseUrl>` → 10 项看板流程。

人工：打开公网首页→登录→聊天→「我摔倒了」触发一键拨号→「我真的不想活了」触发固定安全回复→
亲属看板见演示数据与趋势凹陷→提醒状态机可点通。全程无需说明书。

---

## 13. 已知限制与降级（如实标注，不夸大）

- 无 cron：提醒用客户端定时器 + 打开页面时兜底扫描演示；原生离线 AlarmManager 不上 Sites。
- 无外拨：紧急联系为 `tel:` 一键拨号 + 事件记录，`call_status` 如实标 `one_tap_dial`。
- 打车默认沙盒；真实下单需滴滴正式权限，演示不声称已真实下单。
- ASR/OCR 依赖云端密钥；未配置时返回友好错误并引导打字/换浏览器，不崩溃。
- 看板仅演示数据；不承诺真实多老人生产隔离（参赛演示定位）。