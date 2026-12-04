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
   `analytics.js`/`demo-seed.js`/`multipart.js`/`reminders.js`/`incidents.js`/`weekly.js`）
   均为可复用逻辑，仅把 `fetch`/密钥来源适配到 Sites 运行时。
   其中 `reminders.js`（七态状态机+云端巡检）、`incidents.js`（工单流转+心理复核）、
   `weekly.js`（确定性事实→LLM 周报→模板兜底）为**纯函数、now 可注入**，务必原样复用。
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
web/（静态页：index/chat/care/mine/dashboard + css/js/头像）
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
- 私有 `data/`（不入库，生产环境单独提供）或公开 `sample-data/`（合成小样）：
  `elder_psychological_risk.json`、`psychological_risk_cases.json`、
  `rag/*.json`（7 类，京剧缺失需优雅跳过）、`style/*.json`（6 类）
- `server/`（参考实现，逻辑复用、适配器替换）：
  `llm.js` `asr.js` `ocr.js` `taxi.js` `data.js` `analytics.js` `demo-seed.js` `multipart.js`
  `reminders.js` `incidents.js` `weekly.js`
  （`index.js`/`store.js`/`env.js` 仅作契约参考，不直接部署）
- `web/`（静态发布）：`index.html` `chat.html` `care.html` `mine.html` `dashboard.html`
  `css/`（含 `elder.css`）`js/`（含 `elder.js`）头像
- `tests/`（验收）：`run-all.js`（离线 165 项，含 `care-domain.js` 照护域 87 项）
  `live-smoke.js`（33 项）`dashboard-flow.js`（18 项）

---

## 4. 站点数据库 schema

用 `create_database_migration` + `apply_database_migration` 建表（字段对齐 `server/store.js`）。
建议表名与列（下列 10 张业务表，加上 `sites/src/store.js` 领取互斥锁用的 `locks`(id/taken_at/reason)，
共 **11 张**；`sites/migration.sql` 已按此落地）：

- `users`：id(pk)、username(unique)、nickname、age_group、city、font_size、volume、
  emergency_contact_name/relation/phone、emergency_contact_2_name/relation/phone、
  is_demo(bool)、demo_seed_ts(ms)、created_at(ms)
- `sessions`：token(pk)、user_id、device_id、created_at(ms)　※单设备：发新令牌前删该 user 旧会话
- `messages`：id(pk)、user_id、role、content、emotion_level、is_emergency、ts(ms)
- `emergency_logs`：id、user_id、trigger_word、user_input、contact_name、contact_phone、ts
- `emotion_logs`：id、user_id、level、keywords(json)、user_input、ts
- `analytics_events`：id、user_id、kind('emotion'|'incident')、username、nickname、text、
  level、keywords(json)、causes(json)、psychological_risk(json)、shadow_prediction(json)、
  trigger_word、category、contact_name、contact_phone、level_incident、status、notified_whom、
  resolution_note、acknowledged_by、resolved_at(ms)、updated_at(ms)、
  risk_review(json)、risk_reviews(json)、source_reminder_id、ts
  （incident 与 emotion 共用一表，用 kind 区分；多余列可空。status 缺省按「待处理」对待；
  risk_review={label,note,by,at}，risk_reviews 为历史数组）
- `reminders`：id(pk)、user_id、title、time('HH:MM')、kind、important(bool)、state、
  state_ts(ms)、created_by('elder'|'family')、repeat('once'|'3d'|'7d'|'14d'|'always')、
  effective_from('YYYY-MM-DD')、effective_until(可空)、enabled(bool)、
  snooze_count(int)、snooze_until(ms 可空)、timeout_minutes(int)、version(int)、ts(ms)
- `bind_codes`：code(pk,6位数字)、elder_id、created_at(ms)、expires_at(ms,+10分钟)、
  used_at(ms 可空)、used_by_phone　※同一老人最多 3 个活码，超出挤掉最旧
- `bindings`：token(pk)、elder_id、phone、nickname、relation、created_at(ms)
  ※同一老人+手机号重绑换发新 token，旧绑定删除；listBindings 绝不返回 token
- `weekly_reports`：elder_id+week_start(联合 pk)、report_text、ai_generated(bool)、
  facts(json)、generated_at(ms)　※同一老人同一周（周一 CST 为界）12 小时内复用缓存

索引：`messages(user_id, ts)`、`analytics_events(user_id, kind, ts)`、`reminders(user_id)`、
`bindings(elder_id)`、`weekly_reports(elder_id, week_start)`。
`analytics_events` 保留上限 5000 行（超出删最旧），与 store.js 一致。
`resetDemoData` 需连带清理该账号的 bind_codes/bindings/weekly_reports。

实测平台迁移校验器（全部以 `unsupported_ddl` 拒绝，无更细诊断）：DDL 里不能带注释；不能用双引号
标识符（`"time"` 同样被拒）；`time`、`repeat` 是保留字，不能作列名。故 `reminders` 的这两列在站点
数据库里存为 `time_text`、`repeat_rule`，由 `sites/src/store.js` 的 `COLUMN_ALIAS` 读写成对转换，
`fake-db.mjs` 同步用列名；§6 的对外 JSON 契约仍是 `time`/`repeat`，复用模块不感知。
`sites/dev/check-migration.mjs` 已把这几条固化成检查，改 schema 时会先红。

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
listIncidents(userId) / getIncident(id) / updateIncident(id, fields)
saveReminder(r) / listReminders(userId) / allReminders()
issueBindCode(elderId) -> {code,expires_at,ttl_minutes}
redeemBindCode(code, phone, nickname, relation) -> {token,elder,relative} | {error}
validateBinding(token) -> {binding,elder}|null   revokeBinding(token) -> bool
listBindings(elderId) -> [{phone,nickname,relation,created_at}]（不含 token）
getWeeklyReport(elderId, weekStart) / saveWeeklyReport(record)
resetDemoData(userId)   flush()
```

注意 `saveMessage/saveEmergencyLog/saveEmotionLog` 的 **ts 可选参**（演示种子要写历史时间）。

---

## 6. HTTP API 契约（Server Functions 必须实现）

与 `server/index.js` 完全一致。除 `/api/health`、`/api/login`、`/api/voice-login`、
`/api/bind/redeem` 外均需 `Authorization: Bearer <token>`（老人会话令牌**或**家属绑定令牌）。
响应 JSON，UTF-8。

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
- `POST /api/bind/redeem`（无需令牌）`{code(6位数字),phone(^1\d{10}$),nickname?,relation?}`
  → `{token,elder{id,username,nickname},relative}`；错误 400：绑定码不存在/已过期/已被使用
- `GET /api/bind/me`（绑定令牌）→ `{elder,relative}`；失效 401
- `POST /api/bind/revoke`（绑定令牌）→ `{success:true}`
- `POST /api/bind/codes`（**仅老人会话**）→ `{code,expires_at,ttl_minutes:10}`
- `GET /api/bind/list`（**仅老人会话**）→ `{bindings}`（不含 token）
- `GET /api/analytics/overview` → 看板聚合（§9），目标老人按下方隐私规则解析
- `GET /api/analytics/weekly-report?force=1` → `{elder_id,week_start,report_text,ai_generated,facts,generated_at}`
  （`server/weekly.js`：确定性事实→LLM→模板兜底；同周 12h 缓存，force=1 重生成）
- `GET /api/incidents` → `{incidents:[{id,level,type,created_at,notified_whom,status,
  resolution_note,acknowledged_by,resolved_at,updated_at,risk_review,source_reminder_id}]}`
- `POST /api/incidents/status` `{id,status,note?}` → `{incident}`；
  流转矩阵 待处理→{已确认,已解决,误报}、已确认→{已解决,误报}；终态不可变、同态幂等、备注≤500字
- `POST /api/incidents/risk-review` `{id,label,note?}` → `{incident}`；
  仅「心理安全风险」类可复核，label ∈ 准确/误报/继续观察，追加 risk_reviews 历史
- `GET /api/reminders?user_id` → `{reminders}`；**先跑 sweepReminders(store, now)**（到点触发/
  稍后到期/超时判 missed+工单防重/重复跨天重置），再按隐私规则返回目标老人的提醒
- `POST /api/reminders` `{user_id?,title,time,kind?,important?,repeat?,effective_from?,timeout_minutes?}`
  → `{reminder}`；normalizeCreate 校验（每天≤12 项、重要≤10 项、同时刻同名去重、
  过去日期钳到今天、今天已过时刻顺延明天、超时钳 5～240）；created_by 本人=elder 否则=family
- `POST /api/reminders/state` `{id,state,snooze_minutes?}` → `{reminder,incident_created}`；
  七态状态机（TRANSITIONS 见 reminders.js）；稍后 5～60 分钟最多 3 次；
  help_requested/missed 生成工单（source_reminder_id+category 当日防重）
- `POST /api/reminders/update` `{id,time?,repeat?,effective_from?}` → `{reminder}`；
  仅 ACTIONABLE_STATES（scheduled/snoozed/completed/triggered）可改；改时间后 triggered/snoozed 回 scheduled
- `POST /api/reminders/pause` `{id,enabled}` → `{reminder}`；恢复时 cancelled 回 scheduled

**隐私规则（路由层必须原样复刻，见 index.js resolveTargetElder/canManageElder）**：
- 目标老人解析：绑定令牌→被绑定账号；老人会话显式请求自己（?user_id/elder_id=本人 id）→自己；
  **其余一律→演示老人张桂英**。绝不因传入他人 id 就泄露数据。
- 写操作权限：演示老人=公开演练场（任何登录访客可操作）；真实账号仅限本人或已绑定家属。
- 老人端页面（chat/care/mine）请求提醒必须显式带 `?user_id=<本人 id>`。

**chat 响应包**：`{reply, emotion{level,keywords,has_emotion,soothe_prompt?}, emergency|null,
is_emergency, psychological_risk?}`；紧急时 `emergency` 含
`{message,alert,contact_name,contact_phone,voice_text,call_status:'one_tap_dial'|'no_contact',sms_status,timestamp}`。

**位置收敛**：`location` 只保留市/区县级文字注入 system 提示（移植 `index.js coarseLocationInstruction`），
不接收经纬度/门牌。

---

## 7. Server Functions 映射与外部调用

建议按域拆分函数（或单入口路由分发，二者皆可，契约不变）：
`auth`（login/voice-login/users/user/*）、`chat`（chat/history/voice-chat）、
`vision`（asr/ocr/ocr-chat）、`geo-taxi`（location/taxi）、
`care`（bind/*、analytics/*、incidents/*、reminders/*）。

- **llm 适配器**：复用 `server/llm.js` 逻辑——DeepSeek 主、DashScope qwen-plus 备、
  都失败抛错由管线兜底。密钥从 Secrets 读。`purpose` 区分 chat/ocr/weekly-report；
  支持按调用覆盖 `{maxTokens,timeoutMs}`（周报用 2048/60s，防止推理模型耗尽默认额度）。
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

实测：真正需要填值的只有 **6 个**——`PANGDUNER_LLM_API_KEY`、`PANGDUNER_DASHSCOPE_API_KEY`、
`PANGDUNER_AMAP_KEY`、`PANGDUNER_WEATHER_API_KEY`、`PANGDUNER_WEATHER_API_HOST`、`PANGDUNER_DIDI_MCP_KEY`，
站点侧均已配置且 `sync_state: synced`；上面其余名称是可选覆盖项，不填即走默认，未配置也不算缺失。

---

## 9. 演示数据种子 + 亲属看板聚合（隐私关键）

- 复用 `server/demo-seed.js`：虚构老人「张桂英」（联系人李敏/女儿/演示号 13800000000），
  14 天剧本（平稳→摔倒警报→恢复→心理高危→低落→回暖），每条消息跑**同一核心管线**生成事件。
  幂等：种子新鲜(<20h)跳过，过期仅 `resetDemoData(该账号)` 重种。
- 复用 `server/analytics.js buildOverview(store, elderId)`：默认（elderId=null）只聚合
  演示老人张桂英；传入 elderId 时聚合该账号（**仅限路由层解析出的本人/已绑定账号**）。
  **未绑定真实访客的聊天绝不出现在默认视图**（已有金丝雀测试验证）。
- 看板页 `web/dashboard.html` 双身份：默认以「亲属访客xxxx」自动登录（每浏览器独立账号，
  避免单设备互踢），看演示老人张桂英的数据并可操作其提醒（公开演练场）；
  也可用老人端「我的」页生成的 **6 位绑定码**绑定自己的测试账号（`/api/bind/redeem`），
  绑定后看板只显示该账号数据，可创建/修改/暂停提醒、处理警报（已确认/已解决/误报）、
  复核心理警报（准确/误报/继续观察）、查看 **AI 周报**（LLM 撰写、模板兜底、12h 缓存）；
  解除绑定即回演示视图。绑定令牌失效（401）时前端自动清除并回退访客身份。
- 统计口径（确定性、可复算）见 `analytics.js` 头部注释：单事件分 normal75/轻55/中35/重15/emergency10；
  日分=均值；置信度按样本量；风险等级 48h 紧急→高风险、7d 中度+或连续低落≥2→关注。

---

## 10. 前端适配点（web/ 已就绪，仅需确认）

- `chat.js` 的 `apiBase`：localhost 走 `http://host:port`，公网走同源 `''`。Sites 同源部署无需改。
- 老人端三页 `chat.html`/`care.html`/`mine.html` 共享 `js/elder.js`（导航/提醒浮层/编辑抽屉/
  20s 轮询）与 `css/elder.css`；提醒到点靠**页面打开时轮询 + GET 兜底巡检**，浮层 z-index 9000
  （紧急浮层 9999 优先）；字号 24/28/32 映射 `--font-scale`，TTS 用浏览器 speechSynthesis。
  「我的」页含紧急联系人、邀请家人（绑定码）、已绑定列表、退出登录。
- `dashboard.html` 已自包含（访客自动登录 + 绑定令牌优先 + 单接口聚合），无需 chat.js。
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
7. 实测状态（2026-11-23）：第 2、3 步已完成，站点**已发布成功**且公开访问开启，
   公网地址 `https://pangduner-z1e9073vu98.qoder.zone`；数据库 11 张表、Secrets 6 个均在位。
   线上复验统一走 §12 的 `node tests/remote.mjs https://<公网域名>`，本地同契约宿主也能用同一入口。

---

## 12. 验收清单

离线（不需要网络/密钥）：`node tests/run-all.js` → **165 项**全过，
含 14 条心理风险评测用例（H01-04 high / A01-05 attention / N01-05 normal）、
紧急/情绪检测、管线优先级（硬规则先于 LLM、只升不降）、重试与兜底、RAG、影子模型旁路，
以及照护域 87 项（`tests/care-domain.js`：提醒新建校验/七态状态机/云端巡检注入 now/
警报流转与心理复核/周报事实·模板·LLM·缓存·兜底）。

在线（部署后对公网 URL 跑）：`node tests/remote.mjs https://<站点域名>` → 一次跑完 `live-smoke` **33 项**
（真实 LLM 对话、紧急/高危 HTTP 链路、**隐私金丝雀**、提醒状态机、语音登录）与 `dashboard-flow` **18 项**
看板流程（亲属端照护入口、V2 情绪影子与数据质量、家属复核可持久化、警报对话证据、提醒状态流转），
两者都必须 **0 失败**；末尾加套件名可只跑一个。
别直接拿公网 URL 跑 `node tests/live-smoke.js <baseUrl>` / `node tests/dashboard-flow.js <baseUrl>` 这两条老命令：
公网业务路由挂在 `/functions/v1/app` 前缀下（根域同源 `/api/*` 是 404），且网关要求 POST 带
`Origin: scheme://host`，缺了回 403 `sites_gateway_origin_forbidden`。`remote.mjs` 兜的就是这两个坑：拼 base、
给目标站的请求补 Origin，再把原脚本喂进去；本地宿主同样能跑（`node tests/remote.mjs http://127.0.0.1:8791`）。

人工：打开公网首页→登录→聊天→「我摔倒了」触发一键拨号→「我真的不想活了」触发固定安全回复→
老人端「今日照护」建提醒/处理到点浮层、「我的」生成绑定码→
亲属看板默认见张桂英演示数据与趋势凹陷→用绑定码绑定自己的测试账号→
看板创建提醒、处理警报、复核心理警报、查看 AI 周报→解除绑定回演示视图。全程无需说明书。

---

## 13. 已知限制与降级（如实标注，不夸大）

- 无 cron：提醒巡检在 GET /api/reminders 时服务端兜底执行 + 老人端页面打开时 20s 轮询；
  页面关闭期间不会响铃（网页版如实标注），原生离线 AlarmManager 不上 Sites。
- 无外拨：紧急联系为 `tel:` 一键拨号 + 事件记录，`call_status` 如实标 `one_tap_dial`。
- 打车默认沙盒；真实下单需滴滴正式权限，演示不声称已真实下单。
- ASR/OCR 依赖云端密钥；未配置时返回友好错误并引导打字/换浏览器，不崩溃。
- 看板默认演示数据 + 评委/家属可自助绑定测试账号体验完整闭环；
  不承诺真实多老人生产隔离（参赛演示定位）。
