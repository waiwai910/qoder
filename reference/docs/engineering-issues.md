# 胖墩儿 · 工程问题与风险清单

> 通读范围：`api_service/`、`elder_app/`（74 个源文件全读，`gradlew testDebugUnitTest` 实测 90 个单测全过）、`caregiver_app/lib/`、`frontend/`、`backend/`、`database/migrations/`、`deploy/`、`deploy.sh`、根目录配置与证书文件。
> 每条都给出代码证据（`文件:行号`）、会造成的故障、建议改法。严重度：**P0 必须在本轮修**、**P1 答辩前修**、**P2 可排后但要记账**。

## P0 一览（这 14 条决定"数据会不会泄漏""提醒会不会响"）

| 编号 | 问题 | 一句话后果 |
|---|---|---|
| A1 | PostgreSQL 5432 暴露公网 + 口令硬编码 | 整库可被拖走 |
| A1b | `/api/login` 无服务端校验，验证码在浏览器里验 | 知道手机号即可进入他人档案 |
| A1c | Nginx 漏代理 `/bind/`、`/device/` | 设备注册与健康上报在生产域名下 404，且静默 |
| A2 | 读接口全部无鉴权、`elder_id` 可枚举 | 任意人可读任意老人的情绪与警报 |
| A2b | 实例 ID 是可预测 `uuid3` + 事件接口默认放行无凭据 | 陌生人可远程**取消**他人提醒 |
| A2c | `/ingest/*` 无凭据 | 可污染任意老人的情绪与警报数据 |
| A3 | 未认领的 `elder_id` 允许任何人登记设备并领取长期凭据 | 可为他人档案签发设备身份 |
| A4 | 私钥/`.env`/构建产物与仓库同目录、无 git | 分发即泄漏 |
| B1 | 身份靠昵称字符串对齐，无唯一约束 | 同名老人串档，互为对方的"家人" |
| C1b | 改"重复天数/结束日期"后该段提醒被自己取消的行挡掉 | **该段时间一条都不响**，界面还提示成功 |
| C1c | 只在创建时物化 31 天，无滚动补种 | 离线/长期不开 App 超 31 天后**静默零提醒** |
| C1 | PendingIntent requestCode 用 `hashCode()` | 哈希相撞时一条提醒静默不响 |
| D0-1 | `serverTimeOffsetMs` 只写不读 | 服务器时间校准实际未生效，放大 C2 |
| D0-2 | 401/400/422 一律标 conflict 且永不重试 | token 失效后老人的完成/求助永久丢在手机里 |


---

## 一、安全与凭据（最高优先）

### A1【P0】PostgreSQL 直接暴露公网，口令硬编码在仓库里

- 证据：`api_service/docker-compose.yml:14-15` 把 `5432:5432` 映射到宿主机；`api_service/config.py:10-16` 的口令默认值 `pangduner_dev_password` 与 `docker-compose.yml:11` 一致，且写死在源码里。
- 故障：整库（老人档案、情绪事件、亲属手机号、`token_hash`）对公网开放，弱口令字典一击即中。一旦被拖库，家属手机号与老人情绪/健康数据全部泄漏，属于不可挽回的事故。
- 建议：删除 `ports` 映射（只在 compose 网络内互通）；口令改为 `ANALYTICS_PG_PASSWORD` 必填、缺失即启动失败；轮换现有口令。

### A1b【P0】老人端登录没有任何服务端校验：知道手机号即可接管他人账号

- 证据：`backend/main.py:149-155` 的 `POST /api/login` 只调用 `login_or_register(req.username, req.nickname)`——**没有密码、没有验证码**（`backend/user_manager.py` 按用户名自动注册，无凭据概念）；网页侧的"原型验证码"是**在浏览器里校验的**（`frontend/js/chat.js:142-146` 生成并存在 `sessionStorage`，`:184-186` 用 `code !== expected` 判断），服务端从不参与；`backend/main.py:158-170` 的 `GET /api/users`、`GET /api/user/{username}` 更是直接列出所有用户与档案。
- 故障：只要知道老人手机号（11 位、可枚举前缀+段号），`curl -X POST .../api/login -d '{"username":"138…"}'` 就拿到该老人的 `user_id` 与全部档案（紧急联系人、位置缓存、对话历史）。再配合 **A3**（`/bind/codes` 接受 `elder_id` 且无认证），攻击者能在受害者手机上都不需要动手的情况下登记自己的设备、生成绑定码、拿到长期设备凭据。整条链无需任何凭据。
- 说明：`CLAUDE.md:164` 写着"**No auth**: login is name-only. Never add passwords or OAuth"——这条约束是在"本机运行"的前提下写的；一旦通过 `api.mypangduner.cn` 上公网，它就从"设计取舍"变成"P0 漏洞"。
- 建议：① 把验证码校验移到服务端（短信或至少服务端下发的短时码）；② `login_or_register` 只接受"已建档 + 已验证"的账号，去掉自动建档；③ `/api/users`、`/api/user/{username}` 明确为仅供本地调试，公网部署时加开关或直接删除；④ 更新 `CLAUDE.md` 的这条约束，避免后续开发继续照抄。

### A1c【P0】Nginx 未代理 `/bind/` 与 `/device/`，生产域名下绑定与设备上报 404

- 证据：`deploy/nginx-api.mypangduner.cn.conf:38-61` 只配置了 `/health`、`/elders`、`/elder/`、`/ingest/`、`/care/` 与 `/family/`，其余全部落到 `location / → 127.0.0.1:8765`（主服务）；而老人端 `CareApiClient.kt:49` 调的是 `$baseUrl/bind/codes`、`:52` 调 `$baseUrl/device/health`，`baseUrl = https://api.mypangduner.cn`（`build.gradle.kts:23-27`）。
- 故障：**设备注册与"提醒会不会响"的健康上报在正式域名下全部 404**——这两个正是阶段 1 与亲属端可见性的地基。端侧表现是同步静默失败（`DeviceReporter` 的失败只记日志，`MainActivity.kt:114-115` 注释确认"失败只记日志，绝不影响老人"），因此极难被发现。设备永远没有凭据 → `/care/occurrences/.../events` 永远走 `optional_device` 的无凭据路径 → A2b 的篡改风险一直敞开。
- 建议：加 `location ^~ /bind/`、`location ^~ /device/` 两条 `proxy_pass http://127.0.0.1:8888`；加一条部署后自检（对 `/device/health` 与 `/bind/codes` 各打一次，断言不是 404）。

### A2【P0】`api_service` 的读接口完全没有鉴权，可被 `elder_id` 枚举

- 证据：`api_service/main.py:427-481` 的 `/elder/{id}`、`/dashboard` 无 `Depends`；`main.py:498-601` 的 `/daily`、`/emotions`、`/keywords`、`/incidents` 同样无鉴权；`caregiver_app/lib/services/api_client.dart:269-272` 自己写着"服务端这几个读接口还没上鉴权（是已知的待办）"。
- 故障：任何能访问 `https://api.mypangduner.cn` 的人，从 `elder_id=1` 开始遍历，就能拿到每位老人的情绪统计、关键词、聊天活跃度、警报（含"需要帮助"）流水。这是产品定位（独居老人照护）下最不能接受的一类泄漏。
- 建议：这 6 个接口全部加 `Depends(require_caregiver)` + `_assert_bound()`（`main.py:329-340` 已有现成实现），并在亲属端 `api_client.dart` 带 token。

### A2b【P0】提醒实例 ID 是可预测的 `uuid3`，"读接口无鉴权"直接升级为"可篡改任意提醒"

- 证据：`api_service/reminder_service.py:424-427` 用 `uuid3(NAMESPACE_URL, f"pangduner:{task_id}:{毫秒时间戳}")` 生成 `reminder_occurrences.id`——**确定性**，输入全部可得（`task_id` 由 `GET /elder/{id}/care/tasks` 返回，时间戳由计划时间决定）；而 `POST /care/occurrences/{id}/events` 在 `ANALYTICS_REQUIRE_DEVICE_AUTH=false`（默认，`api_service/config.py:26`）时对**无凭据请求放行**（`main.py:800-824` 的 `optional_device`）。
- 故障：陌生人 `GET /elders` → `GET /elder/1/care/tasks` → 本地算出未来所有实例 UUID → `POST .../events` 把老人的吃药提醒改成 `cancelled` 或伪造 `completed`。链条上每一环都不需要任何凭据。这比"只读泄漏"严重一个量级：**可以远程静默取消他人的照护提醒**。
- 建议（按收益排序）：① `post_occurrence_event` 改为**强制** `require_device` 并校验 `device.elder_id`——归属校验代码 `main.py:814-823` 已经写好，只是被"可选凭据"绕过了，这一条就足以堵死整条链；② 把 `ANALYTICS_REQUIRE_DEVICE_AUTH` 默认翻成 `true`；③ 实例 ID 若仍要换 `uuid4()`，**必须端云同时改**（端侧 `LocalTaskCreator.kt:205-212` 与云端 `reminder_service.py:424-427` 是刻意对齐的），牵动物化、对账与 `ON CONFLICT` 三处逻辑——收益远小于风险，**不建议本轮做**（详见任务清单决策点 5）。

### A2c【P0】`/ingest/*` 无凭据即可写入任意老人的情绪与警报数据

- 证据：`main.py:603-671` 的 `ingest_emotion_event` / `ingest_incident` 按请求体里的 `username` 自动建档（`_resolve_elder_id`，`main.py:193`）后直接写库；`backend/analytics_client.py:44-46` 的调用侧**也不带任何凭据**。
- 故障：任何人都能把"阴性情绪""紧急警报"写进任意老人的档案，污染家属看到的判断依据（也让"数据是真的"这一答辩前提失效）。
- 建议：`/ingest/*` 加共享密钥（服务间）或设备凭据；`backend/analytics_client.py` 带上。

### A3【P0】未认领的 `elder_id` 允许任何人登记设备并领取长期凭据

- 证据：`database/migrations/004_devices_and_bind.sql:34-38` 与 `api_service/main.py:831-841` 都承认"任何能访问 API 的人都能为一个尚未被占用的 elder_id 登记设备并生成绑定码"；`main.py:875-958` 的 `/bind/codes` 无任何认证却返回 `api_token`。
- 故障：`elder_id` 是小整数；即使走 `external_user_id`，用户名（"王奶奶"）本身也是可猜的低熵标识（`main.py:895-901`）。攻击者可为他人档案签发设备，从此合法读写该老人的提醒状态。
- 建议：设备登记必须凭一次性邀请码（由已认证的亲属端生成）或老人端账号令牌换取；把 `LEGACY_ELDER_ID` 兜底路径（`IdentityStore.kt:205`）设成开关并在演示版关闭。

### A4【P0】证书私钥、`.env`、APK、构建产物都在同一个物理目录，即将随包分发

- 证据：仓库根目录同时存在 `api.mypangduner.cn.key`、`api.mypangduner.cn.pem`、`.env`、`.env.example`、`api_service_sync_candidate.tar.gz`；`Get-ChildItem D:\pangduner -Force` 显示目录下**没有 `.gitignore`**，`git log` 报 `fatal: not a git repository`。
- 故障：对外提交/打包/拷贝 `D:\pangduner` 时，TLS 私钥 + LLM API Key 一起出去；因为没有版本控制，"哪个包是哪个版本"也无从追溯。任务书阶段 24 明确禁止把私钥放进 App / Git / 公开项目包。
- 建议：立刻轮换证书与 API Key；把密钥移到 `D:\pangduner-secrets\`（仓库外）；初始化 git 并写 `.gitignore`（`*.key`、`*.pem`、`.env`、`build/`、`.gradle*/`、`.scratch/`、`models/`、`dataset/`、`*.tar.gz`、`*.db`）。

### A5【P1】`deploy.sh` 明文 HTTP 且硬编码服务器 IP

- 证据：`deploy.sh` 内 `SERVER_IP="39.97.248.75"`、`REMOTE_PROJECT_DIR="/home/pangduner"`、结尾提示 `访问: http://${SERVER_IP}:8765`；脚本注释还记录了"nohup 与 systemd 抢 8765 端口、重启计数 46521"的历史事故。
- 故障：老人端聊天与登录走明文 HTTP（含用户名与位置信息），与"HTTPS 全链路"直接冲突；脚本只同步 `backend/ frontend/`，**不部署 `api_service/`、不跑迁移、不 reload nginx**，靠手工步骤补，部署可重复性差。
- 建议：保留 nginx `80 → 443` 跳转并关闭公网 8765；把 systemd unit（`pangduner-elder.service`、`pangduner-api.service`）纳入仓库；部署脚本增加 `psql -f database/migrations/*.sql` 与 `nginx -t && systemctl reload nginx`。

### A6【P1】发布包没有版本号，也没有 release 签名与混淆

- 证据：`elder_app/app/build.gradle.kts:15-16` `versionCode = 1`、`versionName = "0.1.0"`；`build.gradle.kts:44-52` 只有 `isMinifyEnabled = false`，没有 `signingConfig`。
- 故障：服务端 `device_health.app_version`（`main.py:872`）无法用于判断真机上装的是哪版，出问题时"是不是旧包"永远说不清；明文 debug 签名包无法用于正式分发。
- 建议：每次改动升 `versionCode`；加 release keystore（钥匙库放仓库外）与 `minifyEnabled = true` + proguard 规则（Room/WorkManager 保留规则）。

### A7【P2】公开写接口没有限流

- 证据：`main.py:603-671` 的 `/ingest/emotion_event`、`/ingest/incident` 与 `main.py:875` 的 `/bind/codes` 均无速率限制；`binding.py:16-20` 的 6 位码虽有 10 分钟 TTL 与同时存活上限 3，但没有"验证码尝试次数"限制。
- 建议：对 `/bind/redeem` 按 IP + 手机号做失败计数与退避；`/ingest/*` 加基础限流，避免垃圾数据污染分析库。

### A8【P1】主服务的 LLM / ASR / OCR 接口完全敞开，等于把 API Key 借给公网

- 证据：`backend/main.py:233-261` 的 `/api/chat`、`/api/asr`、`/api/ocr` 无任何鉴权与限流；`/api/asr` 的上传只判"长度 > 100"（`:257-259`），而 nginx 把 `client_max_body_size` 放宽到 `25m`（`deploy/nginx-api.mypangduner.cn.conf:20`）；`CLAUDE.md:165` 自述"`config.py` 第 8 行的 LLM API Key 已提交，开发方便但生产不安全"。
- 故障：任何人都能拿这套接口当免费的 LLM / 语音识别 / OCR 网关刷，账单是真实的；大文件上传还能耗内存/磁盘。
- 建议：这三个接口加设备凭据（复用 `require_device` 思路）或独立共享密钥 + 按设备限流；上传加 MIME 白名单、体积上限（如 2 MB）与时长校验；LLM Key 移出仓库（与 **A4** 同批处理）。

### A9【P2】CORS 配置过宽，且主服务同时开了通配源与 `allow_credentials`

- 证据：`api_service/main.py:54-60` `allow_origins=["*"]`；`backend/main.py:38-44` 更甚——`allow_origins=["*"]` **叠加** `allow_credentials=True`。
- 故障：`*` 与 `allow_credentials=True` 组合本身违反浏览器规范（凭据请求会被拒或行为随实现而异），且把接口暴露给任意站点发起跨域请求；对已上公网的老人端与亲属端是多余的敞口。
- 建议：改成显式来源白名单（`https://api.mypangduner.cn`、本地调试地址），凭据模式下不使用通配。

### A10【P2】`reload=True`、无应用日志

- 证据：`api_service/main.py:1176` `uvicorn.run(..., reload=True)`；通读 `api_service` 未发现 `logging` 配置（对比 `backend/main.py:33` 至少建了 logger）。
- 故障：生产环境上开着热重载——文件一变动进程即重启，活跃事务被中断；同时没有结构化访问日志，"谁在什么时候改了谁的提醒"事后无法追溯，这与"全链路审计"的定位不符。
- 建议：`reload` 由环境变量控制、生产关闭；接入 `uvicorn` 的 `--access-log` + 关键写操作显式 `logger.info`。

---

## 二、数据与身份一致性

### B1【P0】两套身份来源靠"用户名字符串"对齐，没有唯一约束

- 证据：主服务用 SQLite 的 `users` 表按用户名自动注册（`backend/user_manager.py`，`CLAUDE.md:51` 明确"username is the only identifier"）；`api_service` 用 PostgreSQL 的 `elders.external_user_id`，并由 `main.py:193` 的 `_resolve_elder_id()` **查不到就自动建档**；老人端把网页登录名经 JS 桥写进原生（`MainActivity.kt:448-483`、`IdentityStore.kt:62`）。
- 故障：两位同名老人（"王奶奶"在农村社区极易重名）会被合并进同一份档案：A 家的亲属看到 B 家老人的情绪与提醒；一人点"已完成"会让另一人的提醒消失。`IdentityStore.kt:244-253` 的注释已经承认过"把上一任使用者的提醒显示给下一个人"这类串档，但根因（名字即身份）没解决。
- 建议：引入 `elder_account`（或直接复用 `users.id`）作为唯一锚点，`elders.external_user_id` 存**不可猜测的账号 ID 而非昵称**；昵称只作显示。`_resolve_elder_id` 去掉"自动建档"分支，改为显式注册接口。

### B1b【P0】`incidents.status` 无 `CHECK` 约束，工单状态可被任意字符串污染

- 证据：`database/migrations/001_analytics_schema.sql:83` `status TEXT DEFAULT '待处理'`（注释列了 4 个取值，但没有约束）；反观 `002_care_reminders.sql` 的 `care_tasks`/`reminder_occurrences` 都写了 `CHECK`，说明团队知道该怎么做，只是这一列漏了。
- 故障：工单状态机（G1）要新增"处理中"等状态时，没有约束意味着拼错一个字符串就会产生一条谁也认不出的工单——而家属端是靠状态字符串过滤"待处理"的。
- 建议：迁移里 `ALTER TABLE incidents ADD CONSTRAINT ... CHECK (status IN (...))`，并在 G1 定义状态机时一次性写全。

### B1c【P1】限额与文档漂移，且"超限"被当成永久冲突

- 证据：`api_service/reminder_domain.py:10-18` 现在是 **每日 12 项 / 重要 10 项**（注释说明是"老人端闹钟预算倒推"），而 `docs/reminder-domain.md:7` 仍写"每日不超过 10 个，其中重要不超过 5 个"；`reminder_service.py:276-277` 的注释称端侧把 409 视为"终态、永不重试"。
- 故障：① 文档与代码不一致，答辩时两个数字都会被问到；② 一旦端侧限额与云端不一致（12 vs 10），超出的那条会变成 `status=conflict` 的 outbox 行**永不重试**——表现是"老人手机上照常响，家人那边永远看不到"（正是注释里描述的事故）；③ 把"超限""生效日期非法"这类**可修复**错误也用 409 表达（`main.py:694-695, 757-758, 781-782`），端侧无法区分"版本冲突该重拉"与"参数不合法该提示人改"。
- 建议：文档同步为 12/10 并写清推导过程；规则非法改 422、版本冲突保留 409；端侧把 409 处理为"重新拉取后再试一次"，把 422 处理为"提示用户修改"。

### B2【P1】迁移靠 `docker-entrypoint-initdb.d`，已有库上无人执行

- 证据：`docker-compose.yml:18-19` 挂载 `../database/migrations`；`004_devices_and_bind.sql:5-6` 自己写明"那个目录**只在空数据目录首次初始化时执行**。对已有库必须手工跑本文件"。
- 故障：线上库一旦不是空目录新建，`003`/`004` 就永远没执行，接口报错时才被发现（`devices` 表不存在 → 500）。这与"可靠执行层"的定位不符。
- 建议：引入最小迁移 runner（`schema_migrations(version, applied_at)` 表 + 按文件名顺序执行并记录），或 `alembic`；部署脚本执行 runner 而不是靠挂载。

### B3【P2】双数据库本质上是刻意的，但边界没有文档化

- 证据：`api_service/README.md:3` 声明"与主服务相互独立"；主服务 SQLite 负责对话/应急/情绪，`api_service` PostgreSQL 负责分析 + 照护提醒；`backend/analytics_client.py` 是两者之间的事后推送通道。
- 问题：跨库无事务、无重放，`/ingest/*` 失败时主链路数据与看板数据会长期不一致；`api_service/README.md:73` 还写了"App 自动回退到 mock 数据"——真机看到假数据却以为是真数据，是演示期最容易出丑的地方。
- 建议：明确"看板数据可最终一致、照护提醒必须强一致"；`/ingest/*` 加本地 outbox + 重试；mock 回退必须带不可关闭的醒目提示。

### B4【P2】`api_service/main.py` 单文件 1176 行，混了鉴权、SQL、领域规则与 HTTP

- 证据：`main.py` 内同时有 `_lookup_device/_live device`（268-299）、`require_caregiver/_assert_bound`（319-360）、设备登记事务（875-958）、情绪聚合 SQL（432-496）、照护提醒接口（673-826）。
- 故障：改一处鉴权要通读全文件；SQL 与 HTTP 混写导致无法在无库环境下测试（团队已经把纯规则抽到 `binding.py` / `reminder_domain.py`，说明知道该怎么做，但只做了一半）。
- 建议：按领域拆 `routers/{analytics,care,binding,device}.py` + `repositories/`；HTTP 层只做参数校验与依赖注入。

---

## 三、可靠性机制上的隐患

### C1【P0｜已修复】**PendingIntent requestCode 用 `hashCode()`，理论上会串闹钟并静默丢提醒**

- 证据：`elder_app/.../reminder/ReminderAlarmScheduler.kt:66` `private fun stableRequestCode(id: String): Int = id.hashCode() and Int.MAX_VALUE`；同样的做法出现在 `ReminderNotifications.kt:120,125`。
- 故障：`AlarmManager` 的同一性判据是 `(requestCode, Intent 的 filterEquals)`，而 `Intent` 里带了 `EXTRA_OCCURRENCE_ID`，两家不同实例只有在 **requestCode 也相同**时才会互相覆盖。UUID 取 `hashCode()` 是 32 位空间，几百条实例下碰撞概率不高但非零；一旦碰撞，第二条提醒会顶掉第一条的 PendingIntent，且 `cancel()` 也会一起取消——表现是"某条提醒永远不响"，且没有任何日志。
- 建议：改为**确定性限内序号**（如 occurrence 表自增 `alarm_slot`，或 `takenDate+index` 映射到 0..65535），或把 requestCode 与 occurrenceId 一起落到 Room 并在冲突时换槽位；同时给"requestCode 复用检测"加一条单测。

### C1b【P0｜已修复】改"重复天数/结束日期"后，这段日期内的提醒全部静默消失

- 证据：`elder_app/.../reminder/LocalTaskCreator.kt:205-212` 的 `occurrenceId()` 用**确定性** `nameUUIDFromBytes`（注释 `:200-204` 明确说"必须与云端 `uuid3(...)` 算出来的完全一致"）；而 `ReminderDao.replaceTaskSchedule` 的改排事务是**先取消、再插入**，同一 `(taskId, 触发时刻)` 算出的 id 与刚被取消的行**完全相同**，`insertOccurrences` 走 `OnConflictStrategy.IGNORE`，于是新行被静默丢弃、旧行停在 `cancelled`。`SyncMerge` 还会判"本地版本更高"从而 `KeepLocal`，云端也修不回来。
- 故障：老人把"每天提醒"改成"连着 7 天"，这 7 天内一条都不响，界面还提示"提醒时间已更新"。
- **修复**（2026-09-30）：在插入新实例前先调 `ReminderDao.reviveCancelledOccurrences()`，把**被取消掉的**同 id 行恢复为待提醒（`state_version` 复位 1、`snooze_count` 归零）；只动 `cancelled`，终态一律不碰。验证分两层：
  - **离线单测**：`ReminderDaoScheduleRevisionTest`（Robolectric + 真 Room），含反向用例「改计划时已经完成的实例不能被重新打开」。
  - **真机端到端**（小米 M2102J2SC / Android 14，2026-09-30）：在「今日照护」里把「吃药提醒（第 1 次）」从 `连着 7 天（09-29~10-05）` 改成 `连着 14 天（10-01~10-14）`，然后导出 `/data/data/.../databases/pangduner-care.db` 逐行比对：
    - 新旧重叠的 `10-01 ~ 10-05` 五条：改前 `scheduled` → 改后**仍是 `scheduled`**（修复前它们会变成 `cancelled`，一条都不响）；
    - 新范围多出的 `10-06 ~ 10-14` 九条：正常新建；
    - 超出新范围的 `10-15 ~ 10-31` 十七条：`cancelled` 且有 `rescheduled` 审计事件；
    - `09-30` 那条**已完成**的：改前 `completed` → 改后**仍是 `completed`**，「终态不可重开」没有被破坏。
- **修复过程中踩到的两个坑（都留了注释）**：
  1. 不能用 `@Upsert` / `REPLACE` 代替——`INSERT OR REPLACE` 是先删后插，会被 `reminder_events.occurrence_id` 的 `RESTRICT` 外键直接拒掉（`ReminderDao.kt` 拉取同步那段第 1 条硬规则本来就写着这件事）；而且 REPLACE 会把 `completed` 一起覆盖回 `scheduled`，等于让老人已经确认吃过的药再响一遍。
  2. `@Upsert` 还会让 Robolectric 抛 `Cannot execute for last inserted row ID`（主键是 TEXT），使这条最需要回归保护的路径在离线测试里跑不起来。

### C1c【P0｜已修复】端侧只在创建时物化 31 天，之后没有任何滚动补种

- 证据：`elder_app/.../reminder/ReminderWindow.kt:33` 定义 `HORIZON_DAYS = 31`，只在创建/编辑任务时算一次（`LocalTaskCreator`/`LocalTaskEditor`）；全仓没有"每日滚动物化未来第 31 天"的实现（grep `materialize` 仅命中注释）。云端有 `materialize_occurrences`（`reminder_service.py:392-434`），但端侧要**拉取**才会拿到新实例（`CarePullWorker.kt:63` 的 `plusDays(30)` 窗口）。
- 故障：老人端只要连续 31 天以上不联网/不打开 App（农村场景完全可能），提醒窗口就会耗尽——**本地一条待提醒都没有，闹钟自然一个都不响**，而老人和家属都不会收到任何提示。
- **修复**（2026-09-30）：新增 `ReminderReplenish`（纯日期规则，可单测）+ `ReminderReplenishWorker`（`CareSyncScheduler.ensurePeriodicReplenish` 注册，每 24 小时一次，**不设网络约束**——断网正是它唯一要应对的场景），补完立刻调 `PendingAlarmRestorer.scheduleUpcoming()` 重排闹钟（否则"补了但还是不响"，故障只是换个地方藏）。验证：
  - **离线单测**：`ReminderReplenishTest` 13 个用例。
  - **真机端到端**（同上设备，2026-09-30 18:48）：真机上有一个**启用中**的任务（`测试吃药提醒`，计划 09-27 起、每天 00:00）在库里只有 4 条实例、最晚只到 09-30，未来是空的。用 `adb shell cmd jobscheduler run -f cn.mypangduner.elder 3405` 强制跑一次补种任务，日志与库同时印证：
    ```
    18:48:59  PangdunerReminder: Replenished 30 occurrences across 1 tasks
    ```
    该任务实例数 `4 → 34`，新写的行正好是 `2026-10-01 … 2026-10-30`（与 `daysToMaterialize` 的预测完全一致），并且全部是 `scheduled`；补种后还重新武装了闹钟。
- **仍未做**：真机上把系统日期往后拨 40 天的端到端确认；「我的 → 后台运行状态」里还看不到"本地已排到 X 月 X 日"（老人和家属都无法自查窗口是否告急）。

### C2【P0｜已修复】时区/时间语义在两端不一致，且没有任何偏差校验或云端兜底超时

- 证据：云端 `reminder_service.py:77-82` 用 `ZoneInfo(timezone)` + 计划时间物化 `scheduled_for`（TIMESTAMPTZ）；端侧 `CarePullWorker.kt:60-63` 用 `ZoneId.systemDefault()` 推窗口；`ReminderTimeoutReceiver.kt:49-52`、`ReminderActionApplier.kt:48-51` 上报的 `occurred_at` 用**设备本地时区的偏移**；服务端 `plan_event_transition()`（`reminder_service.py:42-74`）对 `occurred_at` **不做任何范围校验**。
- 故障：
  1. 老人改了手机时间（`Manifest` 监听 `TIME_SET` 只触发重建闹钟，不能阻止偏差）或跨时区旅行后，上报的 `occurred_at` 与实际相差数小时，`snooze_until` 与工单时间线随之偏移；`plan_event_transition` 用 `occurred_at + minutes` 算贪睡截止（`:66`），偏差会直接变成"提醒晚了几小时"。
  2. **手机被卸载/进程永远不跑时，云端没有任何兜底**：`triggered` 状态的实例停在原地，永远不会变成 `missed`、不会产生工单，家属端一切正常——这正是产品最该防的"静默零照护"。
- **修复**（2026-09-30）：
  - 端侧新增 `ServerClock`（`reminder/Clock.kt`）：`occurred_at` 一律走"设备时间 + 偏差"，偏差超过 ±24 小时丢弃；**闹钟与超时判定仍走设备钟**（老人看到的 8 点必须按他自己手机响）。三处产生事件的地方都改了。
  - 偏差来源补到三处：设备登记响应（原有）、`/device/health` 响应（以前拿到却丢掉）、**每次事件上传的响应**（新增 `server_time`）——最后一条最关键，手机时间被改过之后几分钟内就能自愈。
  - 服务端新增 `assert_event_clock_skew`（10 分钟上限，回 422），校验放在**幂等判断之后**，避免把断网攒下来的重传事件判成非法。
  - 服务端新增 `sweep_timed_out_occurrences` + FastAPI 启动时的 60 秒后台循环：把过期的 `triggered` 转 `missed` 并开工单，**不依赖设备存活**；走的是与端侧上报完全相同的 `ingest_occurrence_event`，所以流水/版本/工单只有一份实现。
  - 端侧 `OutboxUploadWorker` 按语义分开处置：401/403 清凭据后**重试**（此前会永久丢事件）、422 停止重试但记错误列、409/404 重新对账、5xx 重试。
- **验收**：`elder_app` 116 个单测（新增 `ServerClockTest` 10 个）；`api_service/test_event_clock_skew.py` 10 个；`api_service/test_server_timeout_sweep.py` 连真库 5 个场景 11 项检查全过。


### C3【P1｜已修复】后台保活组合有前台服务泄漏与兜底覆盖风险

- 证据：`ReminderSpeechService`（`ReminderSpeechService.kt:18`，`foregroundServiceType="mediaPlayback"`）在播报期间是前台服务；其停止依赖调用方显式 `context.stopService(...)`（`ReminderActionApplier.kt:109`、`ReminderTimeoutReceiver.kt:106`）与 `onDone` 回调（`ReminderSpeechService.kt:79`）。
- 故障：任何一条没走到上述路径的分支（`onError` 之外的 TTS 引擎卡死、进程被冻结后 `onDone` 不回调）都会留下长期前台服务，被系统计入耗电与"应用无响应"；此外 `ReminderAlarmBackstopWorker.enqueue()` 用 `REPLACE`（`ReminderAlarmBackstopWorker.kt:111-115`），而它只是**兜底**，与真正的闹钟不是同一个调度器，若某次 `enqueue` 被 `runCatching` 吞掉（`ReminderAlarmScheduler.kt:39-41`），没有任何迹象。
- 修复：`ReminderSpeechService` 增加 60 秒硬看门狗；初始化失败、中文数据缺失、提交或播放失败时改用 8 秒系统闹铃音 + 振动，之后保留可操作通知并停止服务。每次初始化带代次校验，旧 TTS 的迟到回调不会误停新提醒。

### C4【P1｜已修复】响应体上限用 `take()` 静默截断，同类问题只修了一半

- 证据：`CareApiClient.kt:99` `ApiResponse(status, body.take(maxBodyLength))`；`:118-123` 的注释记录了上一次事故——上限太小把 JSON 截断，对账把"截断掉的"判成"云端没有"进而取消提醒。
- 故障：`MAX_LIST_BODY_LENGTH = 512 KB` 同样会被 `take()` 截断而不报错。任务数增长或 occurrence 字段增加后，会**再次**出现"少了一半提醒而不报错"。
- 修复：端侧改为分块、有上限读取；超过上限抛 `ResponseBodyTooLargeException`（IOException），同步 Worker 重试且不会进入对账，因此绝不会把 JSON 前半段当成完整云端状态。

### C5【P2】`/care/tasks` 读接口与写接口的鉴权强度不对称

- 证据：`main.py:698-699` 的 `GET /elder/{id}/care/tasks` **无 `Depends`**（任何人知道 `elder_id` 就能读到任务与完整计划版本）；而写接口通过 `resolve_actor_id()`（`main.py:372-394`）做了家属绑定校验。
- 故障：泄漏的是"这家人几点吃什么药"级别的信息，比情绪统计更敏感；同时 `GET /elder/{id}/care/occurrences`（`main.py:785-790`）同样无鉴权。
- 建议：与 A2 一并加 `require_caregiver`/`require_device` 双通道（老人端带设备凭据、亲属端带家属凭据）。

### C6【P2】老人端时间语义与云端 `timeout_minutes` 的两处独立真相

- 证据：端侧超时判断用本地 Room 里的 `timeoutAtEpochMs`（`ReminderTimeoutReceiver.kt:35`），云端用 `reminder_schedules.timeout_minutes`（`002_care_reminders.sql:32-33`，5~240 分钟）。端侧创建任务时也传了 `timeout_minutes`（`LocalTaskCreator.kt:148` 附近的 upload JSON）。
- 故障：亲人改超时时间后，端侧要等下一次拉取才生效；期间老人端仍在按旧超时判 `missed` 并上传，云端按新规则可能判成"不该超时"，产生互相矛盾的审计流水。
- 建议：超时判定以**云端规则**为唯一真相，端侧只在本地做"到点未确认"的本地提示，正式 `missed` 由云端下发；或明确文档化"以端侧上报为准"并在云端接受该事件类型。

---

## 四、客户端工程细节

### D0【P0/P1】老人端另有若干"写了但没接上"的断头路

逐条核对源码后确认以下断裂点（每条都已定位到具体行）：

| # | 问题 | 证据 | 会出什么事 | 严重度 |
|---|---|---|---|---|
| D0-1 | `serverTimeOffsetMs` **只写不读** | 写入 `sync/DeviceReporter.kt:192-197`，读取点为零（`IdentityStore.kt:201` 只有 key 定义）；事件时间仍用 `DeviceClock`（`ReminderActionApplier.kt:48-51`） | 端侧"服务器时间校准"实际未生效：手机时间被改动后，所有上报时间戳跟着错，直接放大 **C2** | P0 |
| D0-2 | 401/400/422 **一律标 conflict 且永不重试** | `sync/OutboxUploadWorker.kt:89-101` 的 `else` 分支 → `ReminderDao.kt:185-189` 置 `status='conflict'`；`getPendingOutbox` 只取 `pending`（`ReminderDao.kt:172-177`） | 设备 token 一旦被吊销/过期，老人此后所有"已完成""需要帮助"**永久停留在手机里**，家属端永远看不到，且无任何提示 | P0 |
| D0-3 | 409 **不触发重新拉取** | 冲突只标状态（同上），`CareSyncScheduler.enqueuePull` 的唯一调用点是 `MainActivity.kt:124` 的 onResume 节流 | 端云状态分歧最长要等 15 分钟周期任务或下次开 App 才对齐，期间界面显示的是错的 | P1 |
| D0-4 | 时区变化后**不按 `local_time + zone` 重新物化** | `ReminderPendingAlarmRestorer` 按绝对 `next_trigger_at_epoch_ms` 重排（`reminder/PendingAlarmRestorer.kt:22-33`） | 老人改时区（或系统按网络自动更正）后，"早上 8 点吃药"会变成别的钟点，界面上的文字却还是 8:00 | P1 |
| D0-5 | TTS 中文数据缺失时**只 log 后停**，无兜底提示音 | `reminder/ReminderSpeechService.kt:59-65` | 老人只看到通知、没有任何声音（"到点没听见"正是要解决的核心问题）；另外 `:47` 每次重建 TTS 实例，`onInit` 可能操作已 `shutdown` 的对象 | P1 |
| D0-6 | 兜底 Worker 数量爆炸 | `reminder/ReminderAlarmScheduler.kt:39-41` 为**每条闹钟**挂一个 unique work（12 任务 × 31 天 ≈ 372 条），且 `onResume`（`MainActivity.kt:757`）与每次 Pull（`CarePullWorker.kt:125`）都全量重排。**真机实测（2026-09-30）**：`ReminderAlarmBackstopWorker` 积到 **301 条**，而 Android 的每应用作业配额是 **75 个**——**`OutboxUploadWorker` 因此连一条系统作业都拿不到**，老人点过的「需要帮助」永远传不出去（手机和云端都没报错） | **已升级为 P0 并于 2026-09-30 修复**：换成单个 15 分钟周期扫描 `ReminderMissedScanWorker` + 启动时清理旧版遗留。真机验证系统作业数 约20 → 5，积压事件全部上传成功。详见下方 D0-6 小节 |
| D0-7 | 暂停→恢复后**不重新物化** | 恢复走 `SyncMerge.kt:151` / `CarePullWorker.kt:177` 的 `setTaskActive(true)`，而暂停时已把未来 occurrence 全部置 `cancelled`（`ReminderDao.kt:379-386`） | "暂停"再"恢复"之后，任务在列表里是启用的，但**一条提醒都不会响** | P1 |
| D0-8 | 未确认 `elder_id` 就能新建提醒，且会用兜底值 1 上行 | `MainActivity.kt:220` 只判 `identity.signedIn`；`IdentityStore.kt:205 LEGACY_ELDER_ID = 1`；上行在 `LocalTaskCreator.kt:146` 附近。而 Pull 明确在未确认时 `return`（`CarePullWorker.kt:57`） | 未登录/身份未确认时新建的提醒可能落进**别人家的档案**——正是 `B1` 串档的另一条入口 | P1 |
| D0-9 | 主线程上武装数百个闹钟 | `MainActivity.kt:757` 在 `Dispatchers.Main.immediate` 的 `activityScope` 里调 `scheduleUpcomingReminders()`，内部循环数百次（`PendingAlarmRestorer.kt:69-79`） | `onResume` 卡顿，弱机型可能 ANR | P2 |
| D0-10 | 残留与错配 | `res/layout/view_care.xml:12` 的按钮文案仍是"检查基础状态"；`MainActivity.kt:1216` 建提醒失败时回落 `chat_load_failed`（"聊天页面暂时无法连接"） | 老人看到与当前操作完全无关的提示 | P2 |
| D0-11 | 死代码/未实现引用 | `reminder/Clock.kt:10` 提到的 `ServerCorrectedClock` 不存在；`reminder/SafeReceiver.kt:27` 引用的 `ReminderHealthWorker` 未实现；`MainActivity.kt:175-210` 的 WebView 切 tab 只 `removeAllViews` 不销毁（`:166`），聊天页 JS 常驻后台 | 阅读成本高、误导后续改动；后台常驻消耗 | P2 |
| D0-12 | 硬编码漂移 | 拉取窗口 `CarePullWorker.kt:63` 用 `plusDays(30)`，本地地平线 `ReminderWindow.kt:33` 是 `HORIZON_DAYS = 31`；上限 12/10 端云各写一份、靠注释同步（见 **B1c**） | 差一天的表现是"某天的提醒只在一边存在" | P2 |

### D0-2b【P0｜已修复】换个人登时，把还没上传的求助一起删了（**真机现场丢过一次求助**）

- 证据：`ReminderDao.clearOutbox` 原本是 `DELETE FROM outbox`（整表清空），由 `wipeElder` 调用；而 `wipeElder` 会被身份切换路径触发。
- **真机现场**（小米 M2102J2SC，2026-09-30）：
  - 18:57 老人新建了一条「自定义」提醒，19:01 点了「需要帮助」，两条都落进 outbox（`pending`）；
  - 随后身份从 `elder_id=1` 切到 `elder_id=5`；
  - 结果：那 3 条 `pending`（1 条 `task_create` + 2 条 `occurrence_event`）**被整体删除**，本地事件流水里 19:01 的记录也一并消失，云端 `GET /elder/5/incidents` 返回 **0 条**。
  - 结论：**老人求过助这件事，手机里和云端都没有了**，家属永远不会知道。这是本产品最不能出的一类故障。
- **修复**：`clearSettledOutbox()` = `DELETE FROM outbox WHERE status <> 'pending'`。未发送的一律留住（它们记着**发生时的身份**，发上去只会把云端缺的补上；"换个人登"要清的是**这台手机上给下一位用户看的本地副本**，不等于要抹掉前一位老人在云端的历史）。终态行（`sent` / `conflict`）清掉只是回收空间。
- **验收**：新增 `ReminderDaoWipeOutboxTest`，锁住"pending 必须留住、sent/conflict 可以清"。全套 117 个用例通过。

### D0-2c【P0｜已修复】WorkManager 里的一次性同步任务**永远不执行**，且此后所有入队都变成空操作

- 证据：`CareSyncScheduler.enqueueOutbox` / `enqueuePull` 用 `ExistingWorkPolicy.KEEP`。
- **真机现场**：手机连着 WiFi、电池优化白名单已加、网络约束是 `CONNECTED`，但 `workdb` 里 `OutboxUploadWorker` 与 `CarePullWorker` 的状态一直是"排队中（ENQUEUED）"、`run_attempt_count = 0`，`SystemIdInfo` 里**没有对应的 system job**——系统从没给它们排过期。18:54 入队的那条上传任务到 19:27 仍未执行，于是**每一次后续 `enqueueOutbox` 都被 `KEEP` 静默丢掉**，老人点的求助永远发不出去，而日志里一条错误都没有。
- **修复**：一次性任务改 `REPLACE`——"现在就要传一次"这个意图必须落到一条新任务上。`OutboxUploadWorker` 靠 `event_uuid` 幂等，被打断重跑的代价远小于事件永远发不出去。
- **仍未解决（留给下一轮）**：**MIUI 上 WorkManager 的后台执行本身不可靠**。进程被清掉后，JobScheduler 的任务不会被拉起。所以"App 被划掉仍能同步"这条设计假设在这台设备上不成立，需要前台服务或引导用户加自启动白名单。这是**产品级可靠性问题**，不是一行代码能修的。
- **另一个实测结论**：`PeriodicWorkRequest` 的最小周期是 **15 分钟**（`WorkSpec.MIN_PERIODIC_INTERVAL_MILLIS`），写 2 分钟会被**静默夹回 15 分钟**。所以"缩短周期让求助更快到家属"这条路走不通；分钟级到达必须靠"一有动作就立刻上传"。

### D1【P0】WebView 缺文件选择、麦克风与错误兜底（详见任务清单 F2 / H1）

- 证据：全工程 `grep onShowFileChooser|onPermissionRequest|onReceivedError|shouldInterceptRequest` **零命中**，而 `MainActivity.kt:177-210` 已开启 `javaScriptEnabled`/`domStorageEnabled` 并注入了 JS 桥。
- 故障：老人点"拍照识字"没有任何反应；网页里的语音输入（`frontend/js/voice.js` 用 `getUserMedia`）在 App 里必然失败；断网时老人看到 WebView 默认错误页（"网页无法打开"），不会知道"提醒仍会正常执行"——任务书阶段四特意强调的那句话，目前无处可显示。
- 建议：实现 `WebChromeClient.onShowFileChooser`、`onPermissionRequest`（麦克风）、`onReceivedError/onReceivedHttpError`（自绘离线页 + 重试 + 那句关键提示）。

### D2【P1】`MainActivity.kt` 单文件 1304 行，一个类同时负责外壳、WebView、照护页、我的页、绑定邀请、权限引导

- 证据：`MainActivity.kt` 方法列表（`grep "private fun"`）包含 `getOrCreateWebView`、`showCareView`、`loadTodayReminders`、`showMineView`、`inviteFamily`、`refreshReminderSafeguards`、`showReminderEditor`、`createReminders`、`bindTimeRows`……
- 故障：任何一处 UI 改动都要在这个文件里找位置；`activityScope` + `content.post` + WebView 线程的交错（`:452`）让并发问题难以推理；无法对"页面"做 UI 测试。
- 建议：按 tab 拆 `ui/chat`、`ui/care`、`ui/mine` 三个 Fragment/Compose 页面；reminder 相关对话框抽成独立类；补齐 `viewModel` 层的状态持有。

### D3【P1】两套字体状态没有同步

- 证据：网页侧 `frontend/js/chat.js:658-681` 维护 24/28/32 三档并写 `/api/user/settings`；原生侧 `view_mine.xml` 有自己的字号设置（`MainActivity.kt:310` 起的 `showMineView()`）；两端之间没有任何桥方法（`MainActivity.kt:447-467` 的 `NativeBridge` 只有 `setUsername`/`signOut`）。
- 故障：老人在聊天页把字调到超大字，切到"我的"或重进 App 后两边不一致；任务书阶段 15 要求"原生向网页传递字体模式"，目前未实现。
- 建议：`NativeBridge.setFontMode(mode)` + 原生注入 `window.__PANGO_FONT__`，网页启动时读取；"我的"页改字号时通过 `evaluateJavascript` 同步。

### D4【P2】调试入口暴露在验收用包上

- 证据：`view_care.xml:13` 有 `debugReminderAction`；`MainActivity.kt:233-236` 仅按 `BuildConfig.DEBUG` 控制可见性；`DebugReminderFactory.kt` 会造 `taskType="medication"` 的假数据。
- 故障：验收/演示用的真机装的就是 debug 包（`build.gradle.kts:21-22` 的注释明确说"真机上装的就是 debug 包"），老人/评委可能点到"创建调试提醒"，在真实数据里插入假任务。
- 建议：改成隐藏入口（长按标题 5 次）或加确认对话框写明"仅用于演示，会写入真实数据"。

### D5【P2】静态资源体积

- 证据：`frontend/pangdun-avatar-v2.png` 2.23 MB，`frontend/pangduner.jpg` + `frontend_versions/.../pangdun-avatar-v2.png` 同尺寸副本。
- 故障：WebView 冷启动首屏要下载 2 MB 图片，弱网老人端会白屏数秒，与"陪伴聊天"的第一印象直接相关。
- 建议：转 WebP 并压到 200 KB 内，加 `Cache-Control`。

---

## 五、测试与可验证性

### E1【P1】"绝不零提醒"的核心路径没有自动化验收

- 证据：`elder_app/app/src/test/` 共 11 个文件、**90 个 `@Test` 全部通过**（实测 `gradlew testDebugUnitTest` BUILD SUCCESSFUL）：`ReminderWindow` 13、`SyncMerge` 22、`ReminderAlarmLadder` 9、`SafeguardProbe` 8、`HealthSnapshot` 8、`CloudSnapshot` 8、`IdentityAdoption` 6、`CloudTaskVersion` 6、`BindInvite` 4、`ReminderTransitionPlanner` 4、`ReminderSpeechTemplate` 2——**质量不错，但全是纯函数决策表**。以下关键逻辑**零覆盖**：`ReminderDao.persistTransition` 的事务与 `LOST_RACE` 竞态、`insertOccurrences` 的 `IGNORE` 冲突（**C1b 就发生在这一段**）、动作落库与 outbox 的原子性、AlarmManager 注册/撤销与开机恢复、WorkManager 重试与 `event_uuid` 去重、Room 迁移 1→5（`app/schemas/` 已有 5 个 json，却没有 `MigrationTestHelper` 测试）、超时 receiver 的竞态与早到容忍、`CarePullWorker` 的对账顺序与失效闹钟撤销、TTS 生命周期、WebView `isSameOrigin` 与 JS 桥信任校验。
- 另外：没有 `androidTest` 目录；`CareDatabase.getInstance` 是静态单例、Worker 直接 `new CareApiClient()`（`OutboxUploadWorker.kt:22`、`CarePullWorker.kt:51`），**无法注入假服务器**做端到端验证。
- 故障：任务书阶段 7/8/23 的验收标准（重启恢复、划掉进程仍同步、重复上传幂等、409 重拉、超时转换）**只能靠手工点**，每次改动都要人肉回归；这类回归在答辩前最容易漏。
- 建议：引入 Robolectric + `WorkManagerTestInitHelper` + `Room.inMemoryDatabaseBuilder` + `MigrationTestHelper`，把阶段 23 的 13 个场景做成参数化测试；Worker 改构造注入以便替换 HTTP。`api_service` 侧基础更好（`test_binding.py`/`test_reminder_service.py`/`smoke_reminder_api.py`/`smoke_binding_api.py`/`smoke_caregiver_write.py` 已覆盖 401/403/409、幂等重放、归属推导），缺的是 `test_main.py`（路由鉴权没有回归网）、并发重放、非默认时区、非空库重复迁移；`backend/test_*.py` 是打印式脚本，CI 无法判失败。

### E2【P2】一次性验收脚本留在主干，没有回归入口

- 证据：`.scratch/verify_pull.py`、`revise_check.py`、`rematerialize_check.py`、`toggle_check.js` 与几十张截图混放；`.scratch/` 未纳入 `.gitignore`（因为根本没有 `.gitignore`）。
- 建议：把有价值的脚本提升为 `api_service/tests/` 或 `tools/`，其余清理；截图移出仓库。

---

## 六、建议的修复顺序（与任务清单一致）

1. **第一批（本周，先堵漏与止血）**：
   - **A1b**（登录无服务端校验）、**A2**（读接口无鉴权）、**A2b/A2c**（可预测实例 ID + 无凭据写事件）、**A1c**（nginx 漏代理 `/bind/`、`/device/`）、**A1**（关 5432）、**A4**（搬密钥并轮换）——这六条决定了"别人能不能动到你家老人的数据"。
   - **C1b**（改重复天数后提醒全灭）、**C1c**（31 天后静默零提醒）、**D0-1**（服务器时间校准没接上）——这三条决定了"提醒到底会不会响"。
   - **D1**（WebView 文件选择/麦克风/错误页）。
2. **第二批**：C2（云端兜底超时 + 时间偏差校验）、C1（requestCode）、C4（截断显式失败）、D0-2/D0-3/D0-4/D0-5/D0-7（4xx 分类、409 触发重拉、时区重物化、TTS 兜底、恢复后重物化）、B1b/B1c（约束与 409 语义）、B2（迁移 runner）、E1（自动化验收）。
3. **第三批（业务闭环，答辩主线）**：G1 工单状态机 → G2 亲属端提醒管理 → G3 绑定管理 → G4 电话与关怀语音 → G5 推送（轮询底线）。
4. **第四批**：H1 网页 App 化、H2 通信边界（含字体模式同步，修 D3）。
   - 同批：**B1**（身份锚点）、**I2**（main.py 拆分）、**I3**（跨库一致性）。
5. **第五批（答辩前）**：A3、A5、A6、A7、A8、A9、A10、D2、D4、D4-13（token 移出备份）、E1 收尾。
6. **可排后**：B3、B4、D5、E2、D0-6/D0-9/D0-11/D0-12 里的性能与整洁项。
