# 胖墩儿 · 重构后的待办任务清单

> 依据：任务书《胖墩儿 Android 可靠执行层 + 复用聊天网页 + 云端家庭闭环》八阶段要求，逐条与现有代码比对后重排。
> 配套风险文档：[engineering-issues.md](engineering-issues.md)。凡标注 `A1`/`C2` 等编号处，细则见该文档。

---

## 0. 现状核查结论（任务书"已完成"部分的核对）

任务书列的"已完成"基本属实，**但工程实际进度比任务书描述超前不少**，重新开工前必须先认清这一点，否则会把已经做完的事再做一遍：

| 任务书认为的状态 | 代码实际情况 | 结论 |
|---|---|---|
| "Android Kotlin 基础工程" | 已有单 Activity + 底部三 Tab 外壳（`elder_app/.../MainActivity.kt:98-106`、`res/layout/activity_main.xml`）、`view_care.xml`、`view_mine.xml` | **已超出**：阶段 9、11、13 的主体已在 |
| "Room 五张核心表" | `CareTaskEntity`/`ScheduleVersionEntity`/`ReminderOccurrenceEntity`/`ReminderEventEntity`/`OutboxEntity` 五表，**Room 版本已到 5**（`CareDatabase.kt:18`，`app/schemas/.../1..5.json`，含 `MIGRATION_1_2`…`MIGRATION_4_5`），`ReminderDao.kt` 578 行 | 属实，且已演进 |
| "AlarmManager 基础调度链" | 已是**完整阶梯**：精确 → 非精确 → WorkManager 兜底（`ReminderAlarmLadder.kt`、`AlarmArmer.kt`、`ReminderAlarmBackstopWorker.kt`） | **已超出**：阶段 3 基本完成 |
| "到点写入 triggered 和 outbox" | 已含 TTS 前台服务 + 高优先级通知 + 三动作按钮（`ReminderTrigger.kt`、`ReminderSpeechService.kt`、`ReminderNotifications.kt:59-84`） | **已超出**：阶段 4、5 主体已在 |
| 未提及 | **身份与同步已实现**：`IdentityStore.kt`（device_uid/install_id/api_token/服务器时间偏移）、`IdentityAdoption.kt`、`DeviceReporter.kt`、`CarePullWorker.kt`（21 KB，含 pending 护栏与对账）、`OutboxUploadWorker.kt`、`SyncMerge.kt` | **阶段 1 大体完成**，但缺 4 项：服务器时间校准未接上、无增量游标、409 不触发重拉、时区变化不重物化（见 F0-3、F1、D0-1/D0-3/D0-4） |
| 未提及 | **开机恢复已实现**：`ReminderRestoreReceiver` 监听 `BOOT_COMPLETED`/`MY_PACKAGE_REPLACED`/`TIME_SET`/`TIMEZONE_CHANGED`/`SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED` → `ReminderRestoreWorker` | **阶段 8 基本完成** |
| 未提及 | **超时异常已实现**：`ReminderTimeoutReceiver` + `ReminderTimeoutScheduler`，本地转 `missed` 并写 `timed_out` 进 outbox | **阶段 6 基本完成** |
| 未提及 | **家庭绑定已实现**：`/bind/codes` 生成 6 位码（`api_service/main.py:875-958`）、`/bind/redeem` 家属换发 token（`:961-1022`）、老人端"邀请家人"UI（`MainActivity.kt:497-580`） | **阶段 16 主体已在** |
| 未提及 | **WebView 已接入**：`MainActivity.kt:175-210` 加载 `CHAT_BASE_URL/chat.html`，有 origin 白名单、外链外跳、JS 桥（仅 `setUsername`/`signOut`）、定位权限回调 | **阶段 10 部分完成** |
| 未提及 | **亲属端是 Flutter App**（`caregiver_app/lib/`，含 `care_screen.dart` 22 KB、`reminders_screen.dart`、`reminder_editor_screen.dart`、`bind_screen.dart`），另有网页看板 `api_service/static/index.html` | **与任务书"亲属端继续使用响应式网页"不一致，需决策** |

**因此本轮真正的重点不是"补功能"，而是四件事**：① 修可靠性缺陷；② 补齐 WebView 与网页侧适配；③ 补工单闭环（唯一完全空缺的业务闭环）；④ 加固安全与验收材料。

---

## 1. P0 · 本地执行闭环收口（任务书"接下来最合理的执行顺序"第 1–5 项）

### F0 修三个"会静默不响"的缺陷（本轮最高优先）

> **状态：已修复并验证（106 个单测全过，其中 16 个是本次新增）。** 遗留的验证项见每条的"未验证"。

1. **改"重复天数/结束日期"后该段日期提醒全灭**（**C1b**）：`ReminderDao.kt` 改成在插入新实例前调用 `reviveCancelledOccurrences()`，把**被取消掉的**同 id 行恢复成待提醒；只动 `cancelled`，已完成/求助/错过/正在响的行一律不碰。**验收**：`ReminderDaoScheduleRevisionTest` 用真数据库复现该场景（含"已完成的实例不能被重新打开"这条反向用例）。
2. **端侧只在创建时物化 31 天，无滚动补种**（**C1c**）：新增 `ReminderReplenish`（纯日期规则）+ `ReminderReplenishWorker`（每 24 小时跑一次，**不要求网络**，补完立刻重排闹钟）。**验收**：`ReminderReplenishTest` 13 个用例覆盖"从没排过/已排满/只排到一半/计划已结束/明天才开始/跨时区"。**未验证**：真机上把系统日期往后拨 40 天，需人工确认"今日照护"里仍有未来提醒。
3. **`serverTimeOffsetMs` 只写不读**（**D0-1**）：**本轮未做**——它牵动所有上报时间戳，要和 F4 的"服务端拒绝时间偏差过大的事件"一起改才安全。**验收**：把手机时间拨快 2 小时，上报的 `occurred_at` 仍与服务器一致。

- 顺带发现并记入风险文档：`insertOccurrences` 不能用 `REPLACE` / `@Upsert`（`INSERT OR REPLACE` 先删后插，会被 `reminder_events.occurrence_id` 的 RESTRICT 外键拒掉），见 `ReminderDao.kt` 拉取同步那段的第 1 条硬规则。


### F1 修正"绝不零提醒"路径上的其余确定性缺陷

- **范围**：`ReminderAlarmScheduler.kt:66`（及 `ReminderTimeoutScheduler.kt:55`、`ReminderNotifications.kt:120,125`）的 PendingIntent requestCode 改用持久化槽位（见 **C1**）；`CareApiClient.kt:99` 的响应体截断改为显式失败（**C4**）；`ReminderSpeechService` 加最长存活自停 + 中文数据缺失时回落提示音/振动（**C3**、**D0-5**）；401 与 4xx 分类处理（不要一律 conflict，见 **D0-2**）；409 触发立即 `enqueuePull`（**D0-3**）；时区变化按 `local_time + zone` 重新物化（**D0-4**）；"暂停→恢复"重新物化（**D0-7**）。
- **验收**：单测覆盖 requestCode 冲突；断网 + 杀进程 + 重启 + 改系统时间 + 改时区五连测后，每条提醒恰好触发一次；`logcat` 中不存在无痕失败；设备 token 被服务端吊销后，端侧能自愈而不是永久丢弃事件。
- **依赖**：F0。

### F2 WebView 能力补齐（阶段 10 的剩余项）

> **状态：已完成并在真机验证（2026-09-30）。**

1. **拍照识字**：新增 `WebChromeClient.onShowFileChooser` + `onActivityResult(REQUEST_FILE_CHOOSER)`，把系统选好的文件交回网页。
   - 真机验证：点「拍照识字」→ 原生日志 `网页请求文件选择：mode=0 accept=image/*` → 系统文件选择器弹出 → 选图后回到 App → 网页发出请求并显示后端回复「照片没识别成功，要不换个角度再拍一张？」。**整条链路（网页 → 原生 → 相册 → 交回网页 → 后端 OCR → 网页显示）跑通。**
   - 踩坑：**WebView 只认真实用户手势**。用 `element.click()` 在代码里触发不计数，`onShowFileChooser` 根本不会被调用——排查时先用 CDP 点了三次都没反应，换成 `adb shell input tap` 真手势才通。
   - 另一个坑：网页按钮在 WebView 内部，`uiautomator` 的界面树**看不到**它，adb 也就点不准。靠 CDP（`setWebContentsDebuggingEnabled(BuildConfig.DEBUG)` + `chrome://inspect` 那套协议）求坐标：页面视口坐标 × devicePixelRatio。我一开始用肉眼估的坐标偏了 226 像素，点了三次都没反应。
2. **网页语音输入**：新增 `WebChromeClient.onPermissionRequest`（只放行麦克风）+ `onRequestPermissionsResult(REQUEST_MIC)` + manifest 的 `RECORD_AUDIO`；桥上加 `requestMicPermission()` 给不走该回调的 Web Speech API 兜底。
   - 真机验证：网页请求麦克风 → 系统授权对话框弹出 → 授权后 `dumpsys package` 显示 `RECORD_AUDIO: granted=true`。
   - **未完全验证**：网页最终 `getUserMedia` 报 `NotReadableError: Could not start audio source`（麦克风被其它应用占用/设备读不到）。权限链路本身是通的，这一条属于设备环境限制，需要在干净的手机上复测一次真实录音。
3. **断网提示**：新增 `WebViewClient.onReceivedError` / `onReceivedHttpError` + `showChatOffline()`，自绘离线页，含"重新试一次"按钮与那句 **"您设好的提醒照常会响，不受影响"**。
   - 真机验证：关掉 WiFi 与移动数据、清掉 WebView 缓存后冷启动 → 原生日志 `聊天页加载失败：-2 net::ERR_INTERNET_DISCONNECTED` → 界面显示自绘离线页（截图留档）；恢复网络后点「重新试一次」→ 日志出现 `[胖墩儿] 已加载 2 条历史记录`，聊天页恢复。
   - 踩坑：这个回调属于 `WebViewClient`，**不是** `WebChromeClient`。我一度放进后者，编译报 `overrides nothing`；后来一次改动又把它整个删掉了，导致第一次断网验证时老人看到的仍是浏览器默认的"网页无法打开 / net::ERR_INTERNET_DISCONNECTED"。**只看代码不看真机，这个错会一直留着。**
   - 只有主文档失败才接管（`request.isForMainFrame`）：子资源失败不该把已经读出来的聊天记录顶掉。
4. 页面缓存：不额外关缓存（默认行为已够用）。真机验证过一次"关网后仍显示缓存页面"，说明缓存确实在工作——这是**好事**，但也意味着测离线页必须显式清缓存，否则测不出来。

### F3 三动作确认的余项

- **已有**：通知三按钮（`ReminderNotifications.kt:69-84`）、提醒详情页（`ReminderActionActivity.kt`）、任务卡动作菜单（`MainActivity.kt:1003-1055`）、`ReminderActionApplier.kt` 单一路径落库 + 乐观锁 + 同事务 outbox。
- **进展（2026-10-05）**：老人端提醒详情页与“今日照护”卡片已提供 10/30/60 分钟明确选择；“需要帮助”增加家属通知说明与二次确认；页面动作增加提交中防抖，底层继续由乐观锁保证只落一条事件。通知栏保留一键“稍后”（默认 10 分钟），减少紧急操作负担。其余待办：为 Room 的 `LOST_RACE` 竞态补可提交的自动化测试（当前 `data/` 被 `.gitignore` 误伤）。
- **验收**：连续快速点击"已完成"10 次，Room 中只有 1 条 `completed` 事件、outbox 只有 1 行；对已 `completed` 的实例再点任何动作无副作用。

### F4 超时异常与时间语义（对应 **C2**）

> **状态：已完成并验证（2026-09-30）。** 端侧 116 个单测 + 服务端 10 个新单测 + 云端兜底 11 项端到端检查全过。

1. 端侧上报的 `occurred_at` 改为走**服务端校正钟**（新增 `ServerClock`）：设备时间 + 与服务端的偏差，偏差超过 ±24 小时一律丢弃（宁可用错的时间，也不用差一天的时间）。三个产生事件的地方（触发、三动作、超时）都改了；**闹钟与超时判定仍走设备钟**——老人看到的"早上 8 点"必须按他自己手机的时间响。
2. **偏差的来源补齐了三处**：设备登记的响应（原有）、`/device/health` 的响应（以前拿到了却丢掉）、**每次事件上传的响应**（新增 `server_time`）。最后一条最关键——事件上报是最频繁的上行链路，手机时间被改过之后能在几分钟内自愈，而不是等下一次 6 小时的健康上报。
3. 服务端新增 `assert_event_clock_skew`：`occurred_at` 偏离服务端超过 10 分钟即拒收，回 **422**（不是 409——端侧对这两者的处置完全不同）。校验放在**幂等判断之后**：断网攒下来的事件重传时必须照样返回原结果，不能因为"现在看它时间不对"就判它非法。
4. **新增云端超时巡检**（`sweep_timed_out_occurrences` + FastAPI 启动时的 60 秒后台循环）：把 `triggered` 且已过 `triggered_at + timeout_minutes + 5 分钟容差` 的实例转 `missed` 并开工单，**完全不依赖设备存活**。走的是和端侧上报完全相同的那条路（`ingest_occurrence_event`），所以事件流水/版本守卫/工单创建只有一份实现，端侧稍后补传同一事件时靠幂等与版本守卫自然去重。
5. 端侧 `OutboxUploadWorker` 的 HTTP 处置按语义分开：**401/403 清凭据后重试**（否则老人此后所有"已完成/求助"会永久躺在手机里）、**422 停止重试但记进错误列**、409/404 去重新对账、5xx 与超时重试。
- **验收**：`test_server_timeout_sweep.py`（连真库）覆盖 5 个场景 11 项检查——超时无人上报→转 missed + 开工单、重复巡检幂等、未到点不处理、容差边界不处理、超出 7 天回溯窗口不处理。
- **验收**：把手机时间拨快 3 小时，端侧事件被服务端拒绝且端侧能自愈；把手机彻底卸载 App，云端仍在超时后生成工单。
- **依赖**：F6（迁移 runner）。

### F5 同步健壮性

- 已有 `OutboxUploadWorker`/`CarePullWorker`（网络约束、指数退避、`event_uuid` 幂等、409 重拉、`pending` 护栏避免本地意图被覆盖）。
- **待办**：① "每次同步有日志和结果记录"落地为可视项（Room 里存 `last_sync_at`/`last_sync_result`，在"我的 → 最近同步时间"展示）；② 划掉 App 后仍能同步的手工验收条目（阶段 23）；③ 两位亲属同时改时间 → 409 → 重新拉取的端到端测试。
- **验收**：断网 30 分钟积累 10 条事件 → 开网 15 分钟内全部上传，服务端 `reminder_events` 无重复、无丢失。

### F6 数据库迁移 runner（对应 **B2**）

- `database/migrations/` 目前只在空库首次初始化时执行（`004_devices_and_bind.sql:5-6` 自述）。
- **待办**：`schema_migrations` 表 + 顺序执行器；部署脚本调用它，不再依赖 `docker-entrypoint-initdb.d`。
- **验收**：在一个已建好的旧库上跑一次部署，`devices`/`bind_codes`/`device_health` 表出现且脚本可重复执行。

---

## 2. P0 · 亲属端闭环（唯一完全空缺的业务闭环，阶段 17–20）

### G1 异常工单状态机与 API

- **现状**：`incidents` 表存在（`001_analytics_schema.sql:77-88`，状态注释 `待处理/已确认/误报/已解决`）；工单在 `reminder_service.py:593-612` 由 `help_requested` / `timed_out` 自动创建；但 `main.py` 中**只有 `GET /elder/{id}/incidents`（:576）和 `POST /ingest/incident`（:645）**，没有任何更新状态的接口；`reminder_events.event_type` 已预留 `caregiver_acknowledged`/`caregiver_called`/`caregiver_voice_sent`/`caregiver_rescheduled`/`incident_resolved`（`002_care_reminders.sql:74-80`）——**规则写好了，路没修**。Flutter 亲属端也只读不写（`widgets/incident_timeline.dart`）。
- **待办**：
  1. 定义状态流转 `待处理 → 已确认 → 处理中 → 已解决`（把 `误报` 作为 `已解决` 的一种结果，而非并列状态），落一张明确的状态迁移表。
  2. 新接口：`POST /elder/{id}/incidents/{incident_id}/acknowledge|progress|resolve|false_alarm`，全部 `Depends(require_caregiver)` + `_assert_bound()`。
  3. 每一步写 `reminder_events`（复用已有事件类型）+ 审计字段（谁、何时、从什么状态到什么状态）。
  4. 亲属端"需要立即处理"卡片：确认收到、标记处理结果、直接修改后续提醒时间、一键拨号、一键向其他家庭成员转发（阶段 18）。
- **验收**：现场演示 1–11 步（任务书阶段 26）可全链路回看：亲属建提醒 → 老人端同步 → 断网到点播报 → 老人点"需要帮助" → 进 outbox → 联网自动上传 → 亲属端出现"待处理" → 亲属确认 + 打电话 → 状态变"已确认" → 最终"已解决"，每步都有审计事件。
- **依赖**：F4（云端超时工单）、F6。

### G2 亲属端提醒管理（阶段 17 剩余项）

- **已有**：`care_screen.dart`（今日状态 + 设备健康）、`reminders_screen.dart`、`reminder_editor_screen.dart`、`bind_screen.dart`；接口 `POST /care/tasks`、`PATCH /care/tasks/{id}/schedule`、`PATCH /care/tasks/{id}/state` 齐备。
- **待办**：① 查看"老人是否已确认 / 未确认"逐条状态（接口 `/care/overview` 已有 `unconfirmed`，UI 未展开）；② 查看提醒同步状态（端侧 `last_sync_at` 上报 → 云端 `device_health` 已有 `reported_at`）；③ **禁止修改已完成的历史实例**——在 UI 与接口两侧都挡（目前 `PATCH .../schedule` 从指定日期生效，天然不改历史，但需要显式测试与提示文案）。
- **验收**：对昨天已 `completed` 的实例，亲属端不出现编辑入口；直接调接口修改会得到 409。

### G3 家庭绑定管理（阶段 16 剩余项）

- **已有**：生成码、换发凭据、`elder_relatives` 关联、首个绑定自动 `is_primary`（`main.py:1001-1008`）。
- **待办**：① 亲属端"已绑定亲属"列表与"主要联系人"设置界面（`is_primary` 目前只在数据库层，无接口无 UI）；② 解绑需二次确认 + 写审计；③ 绑定变更全部进入审计日志（`bind_codes.used_by_relative_id` 已有，但"解绑"这一侧没有记录）。
- **验收**：两位亲属分别绑定同一老人 → 设置 A 为主要联系人 → 老人端"需要帮助"时优先展示 A → 解绑 B 有确认弹窗且审计可见。

### G4 电话与关怀语音（阶段 19）

- 电话：**只做系统拨号**（`ACTION_DIAL`），不做监视，符合任务书。
- 关怀语音：需要新增——① 云端 `/caregiver/voice` 上传接口（限格式与时长，Nginx `client_max_body_size 25m` 已放宽，但**服务端目前没有任何上传接口**）；② 对象存储或本地目录 + 鉴权下载；③ 老人端"收到家人语音并明确播放"的入口（与 TTS 抢占音频，需要让位）。
- **验收**：亲属在工单页录一条 15 秒语音 → 老人端出现"家人留言"卡片 → 老人点击才播放 → 音频焦点让给 TTS 提醒（提醒优先）。
- **依赖**：G1（语音挂在工单上）。

### G5 推送与到达率（阶段 20）

- **现状**：全工程无 FCM / 厂商推送 / WebSocket / SSE，亲属端靠手动刷新（`care_screen.dart:121`、`dashboard_screen.dart:127` 的刷新按钮）。
- **决策点（需你确认）**：大创演示阶段用哪种？建议 **① 亲属端轮询（30–60s）+ 应用内红点** 作为必做底线，**② WebSocket** 作为加分项；厂商推送只做"评估与说明"，不在答辩中宣称已覆盖所有品牌。
- **验收**：老人点"需要帮助"后，亲属端在 60 秒内出现"待处理"，并能说明"若切到厂商推送需要做什么"。

---

## 3. P1 · 网页侧适配与通信边界（阶段 4、14、15）

### H1 老人端网页 App 化适配

- **待办**（对照 `frontend/chat.html`、`frontend/js/chat.js`）：
  1. WebView 内隐藏重复的浏览器式导航（返回/刷新/地址栏一类的视觉元素）。
  2. 保留胖墩儿头像、位置、大字模式——注意 `pangdun-avatar-v2.png` 2.23 MB，需压缩为 WebP（**D5**）。
  3. 输入区适配键盘弹起（`window.visualViewport` 或 `adjustResize` + `android:windowSoftInputMode` 现未设置）。
  4. 拍照、麦克风、定位与 App 协同（配合 F2）。
  5. **避免网页自身创建系统提醒**：确认网页侧没有 `Notification` 请求或 `AlarmManager` 类比物（当前未发现，需加一道显式检查）。
  6. 增加 **"打开今日照护"** 明确入口（桥方法，见 H2）。
  7. 网络异常时提示"聊天暂不可用，提醒仍会正常执行"（与 F2-3 是同一句话，网页侧也要能独立显示）。
- **验收**：在 App 内打开聊天页，无重复导航栏；点击"打开今日照护"切到原生 Tab；断网时网页与原生都能给出同一句安慰文案。

### H2 Web/native 通信边界（阶段 15）

- **现状**：`NativeBridge` 只有 `setUsername`、`signOut`（`MainActivity.kt:447-467`），方向是"网页 → 原生"；"原生 → 网页"（字体模式）**完全没有**。
- **待办**（严格限定在任务书允许的四种）：
  1. `openCareTab()`：网页请求打开今日照护。
  2. `requestLocationPermission()`：网页请求系统定位权限。
  3. `pickPhoto()`：网页请求选择照片（也可由 `onShowFileChooser` 天然承担）。
  4. **原生 → 网页 `setFontMode(mode)`**：注入 `window.__PANGO_FONT__` 并在 `chat.js` 启动时读取（修 **D3**）。
- **硬约束**：提醒时间、状态变化、医疗/安全判断**不得**通过网页 JS 决定；桥方法继续用 `isTrustedPage()` 校验来源（`MainActivity.kt:474-475`，已有正确实现，保持）。
- **验收**：`grep` 确认桥上只有上述 4+2 个方法；从非同源页面调用桥方法无效。

---

## 4. P1 · 安全与部署加固（阶段 24 + 风险文档第一、二节）

| 任务 | 内容 | 对应风险 |
|---|---|---|
| S1 | PostgreSQL 5432 取消公网映射，口令改为环境变量必填并轮换 | A1 |
| S2 | `/elder/{id}` 系列读接口 + `/care/tasks`、`/care/occurrences` 全部加鉴权与绑定校验 | A2、C5 |
| S2b | `/ingest/*` 加服务间凭据（否则任何人可写任意老人的情绪与警报） | A2c |
| S3 | 老人端 `/api/login` 把验证码校验移到服务端、去掉自动建档、收敛 `/api/users`、更新 `CLAUDE.md` 的"No auth"约束 | A1b |
| S4 | **事件接口强制设备凭据 + 校验归属**；实例 ID 建议保留确定性算法（见决策点 5），不改为 `uuid4` | A2b |
| S5 | 私钥/`.env`/构建产物移出仓库 + 初始化 git + `.gitignore` + **轮换证书与 LLM Key** | A4 |
| S6 | 补齐 nginx 的 `location ^~ /bind/`、`location ^~ /device/`，并加部署后自检（这两个 404 会让设备注册与健康上报静默失败） | A1c |
| S7 | 部署脚本：systemd unit 入库、跑迁移、reload nginx、关公网 8765；生产关掉 `reload=True` 并接访问日志 | A5、A10 |
| S8 | 版本号策略 + release keystore + 混淆（`isMinifyEnabled = true` + Room/WorkManager 保留规则） | A6 |
| S9 | `/bind/redeem` 失败计数与退避、`/ingest/*` 限流、`/api/chat\|asr\|ocr` 加凭据与限流、上传加 MIME/体积校验 | A7、A8 |
| S10 | CORS 改显式来源白名单，去掉 `*` + `allow_credentials` 组合 | A9 |
| S11 | 隐私政策与权限说明页（老人端"我的 → 关于" + 亲属端设置项） | 阶段 24 |
| S12 | 数据库备份与恢复演练（`pg_dump` 定时 + 恢复验证一次） | 阶段 24 |
| S13 | `incidents.status` 补 `CHECK` 约束；同步 `docs/reminder-domain.md` 的 10/5 → 12/10；规则错误改 422、版本冲突保留 409，端侧分别处理 | B1b、B1c |
| S14 | 设备 token 移出 Android 自动备份范围或改用加密存储（当前明文存在被备份的 SharedPreferences 里） | D0-13 |

- **验收**：从公网 `curl` 未带凭据的读接口返回 401/403；`curl -X POST /api/login` 不再能凭手机号进入他人档案；对 `/bind/codes`、`/device/health` 的线上自检不是 404；`grep -r "BEGIN.*PRIVATE KEY" .` 在仓库内零命中；一次完整恢复演练留档。

---

## 5. P1 · 身份锚点与数据一致性（风险文档第二节）

### I1 统一身份锚点（**B1**，最高价值的架构修复）

- **待办**：引入不可猜测的账号 ID 作为 `elders.external_user_id`；`_resolve_elder_id()` 去掉"自动建档"分支；老人端 JS 桥上报账号 ID 而非昵称；补一条"同名不同人"的回归测试。
- **验收**：构造两个同名账号 → 两个独立 `elders` 行、两份互不可见的提醒与情绪数据。

### I2 `api_service/main.py` 拆分（**B4**）

- 按 `routers/{analytics,care,binding,device}` + `repositories/` 拆分；HTTP 层只留校验与依赖注入。
- **验收**：任一路由文件的改动不再需要通读 1176 行；领域规则可在无数据库环境单测（现有 `binding.py`/`reminder_domain.py` 就是这个模式，保持一致）。

### I3 跨库一致性与 mock 回退（**B3**）

- `/ingest/*` 增加端侧/服务端 outbox 与重试；亲属端的 mock 回退（`caregiver_app/lib/data/mock/mock_data.dart`）必须带不可关闭的醒目提示，避免演示时把假数据当真数据。

---

## 6. P2 · 阶段 6 统一视觉重构（业务闭环稳定后再做）

- **老人端**：`chat.html`、`view_care`、`activity_reminder_action`、`view_mine`、权限引导页、离线页统一规范——正文 18–20sp（当前标题 28sp/正文 17sp，`view_care.xml:4-12`，需按规范统一）、点击区 ≥48dp、最多三级层级、主操作带文字、不靠颜色表达状态、不靠隐藏手势、高对比但避免纯黑纯白、动画克制。
- **亲属端**：信息层级改为 `需要立即处理 → 今天的完成情况 → 最近趋势 → 历史记录 → 设置`；**图表不得排在异常处理入口之前**（当前 `dashboard_screen.dart` 是九宫格 + 多图表的看板形态，需重排）。
- **决策点**：亲属端保留 Flutter App 还是回到响应式网页？任务书写的是网页，但已有 22 KB 的 `care_screen.dart` 等实现。建议**保留 Flutter** 并同步做一份网页版 `/family/`（`api_service/static/index.html` 已在，只是纯只读看板），两者共用同一套接口。
- **验收**：给 3 位老人做"能不能自己找到下一个提醒"的可用性测试，成功率与耗时留档。

---

## 7. P2 · 阶段 8 可靠性实验与答辩材料

### K1 三组对比实验（阶段 25）

- 组别：普通日历 / 单向语音提醒 / 胖墩儿闭环。
- 指标：到点触发成功率、老人确认率、超时异常发现率、家属响应时间、离线提醒成功率、重启后恢复率、事件最终同步成功率。
- **现状**：`.scratch/` 里有大量手机截图（`after_restart.png`、`notif*.png`、`wake.png`、`cg1-7.png` 等）与一次性脚本，但没有结构化实验记录。
- **待办**：设计记录表（每组 × 每指标 × N 次），把手工截图整理成证据；对端侧自动化跑（配合 E1）。

### K2 系统可靠性测试矩阵（阶段 23）

13 个场景：无网络、杀后台进程、划掉最近任务、手机重启、改系统时间、改时区、省电模式、拒绝通知权限、拒绝精确闹钟权限、重复点击、云端超时、同一事件重复上传、两位亲属同时改时间。

- **待办**：把这 13 条做成**可执行清单 + 自动化测试**（Robolectric + `WorkManagerTestInitHelper` + 内存 Room），产出通过/失败表。
- **对应风险**：E1。

### K3 演示脚本与全链路回放

- 任务书阶段 26 的 11 步演示，需要：一键清场脚本（重置演示数据）、断网提示、"需要帮助"的可见反馈、亲属端工单出现的时间戳、全链路审计查询页（`reminder_events` 按 occurrence 聚合的时间线）。

### K4 答辩材料

- 架构图（三层：Android 可靠执行层 / 复用聊天网页 / 云端家庭闭环）、数据流图（端侧 Room → outbox → 云端幂等事件 → 工单 → 亲属端）、可靠性证据表、安全加固前后对比、与"普通日历/单向语音"的差异说明。

---

## 8. 建议执行顺序（每步都有独立验收点）

```text
第一批（本周，先堵漏与止血，不动业务功能）
  S3 登录加服务端校验 · S2/S2b 读接口与 ingest 加凭据 · S4 事件接口强制凭据 · S6 nginx 补 /bind/ 与 /device/
  S1 关 5432 · S5 搬密钥并轮换
  F0 三条"会静默不响"的修复（改重复天数全灭 · 31 天零提醒 · 服务器时钟没接上）
  F2 WebView 三件套（文件选择 / 麦克风 / 离线页与那句关键提示）
第二批（可靠性收口）
  F4 时间语义 + 云端兜底超时 · F1 requestCode/截断/TTS 兜底/4xx 分类/时区重物化/恢复重物化
  F6 迁移 runner · S13 约束与 409 语义 · F3/F5 三动作与同步余项 · E1 自动化测试
第三批（业务闭环 —— 答辩的核心叙事）
  G1 工单状态机与 API · G2 亲属端提醒管理余项 · G3 绑定管理 · G4 电话与语音 · G5 推送（轮询底线）
第四批（网页适配）
  H1 网页 App 化 · H2 通信边界（含字体模式同步）
第五批（身份与架构）
  I1 身份锚点 · I2 main.py 拆分 · I3 跨库一致性
第六批（安全收尾 + 视觉）
  S7–S12、S14 · 阶段 6 老人端与亲属端视觉重构
第七批（答辩）
  K1 对比实验 · K2 测试矩阵 · K3 演示脚本 · K4 答辩材料
```

**为什么这么排**：第一批里的六条安全问题决定"别人能不能动到你家老人的数据与提醒"，**在公网上线状态下这是随时可能发生的事故，不是将来问题**；F0 的三条则是"提醒到底会不会响"的确定性缺陷，且都已定位到行、改动量可控。前两批做完，产品才真正配得上"可靠执行层"这个定位；第三批是任务书里唯一完全空缺的业务闭环，也是答辩最有说服力的部分（比展示 AI 对话强得多）；第四、五批解决"网页与原生怎么共处""身份会不会串档"这两类会在演示现场翻车的问题；视觉放在闭环稳定之后，避免返工。

---

## 9. 需要你确认的几个决策点

1. **亲属端形态**：继续 Flutter App，还是回到响应式网页（任务书原文）？还是两者共用接口、以网页为正式形态、Flutter 作为演示备选？
2. **推送方案**：演示期是否接受"亲属端 30–60 秒轮询 + 应用内红点"作为唯一到达手段（并在答辩材料中明确说明未接入厂商推送）？
3. **身份锚点改造范围**：是否本轮就引入账号 ID 替换昵称作锚点（涉及网页登录、云端建档、JS 桥、亲属端绑定四处改动）？还是先加"同名即冲突、拒绝建档"的护栏，把重构排到阶段三之后？
4. **老人端提醒类型**：任务书要求"第一阶段只做吃药/锻炼"，但当前实现刻意统一为 `general` + 重要/一般两档（`MainActivity.kt:220-226`、`strings.xml:36-40` 有明确理由，且 `task_type` 只在 `DebugReminderFactory.kt:26` 里还留着 `medication`）。是回到吃药/锻炼两类，还是保留当前设计并把理由写进答辩材料？
5. **提醒实例 ID 的确定性与安全性的取舍**：端云两端**故意**用同一套确定性 ID 算法（`LocalTaskCreator.kt:200-212` 与 `reminder_service.py:424-427` 必须一致），好处是"同一条提醒在两端是同一个 id、重复物化天然幂等"；代价是 ID 可被算出（**A2b**）。建议**保留确定性 ID，改为强制设备凭据 + 校验归属**（`main.py:814-823` 的校验代码已经写好），而不是简单换成 `uuid4`——换 id 会牵动端侧物化、对账与 `ON CONFLICT` 三处逻辑，风险大于收益。
6. **提醒限额已统一为 12/10（2026-10-04）**：重要/一般事项分层后，为常见的多次用药和一般事项保留容量；老人端、服务端和界面文案一致。未来 31 天最多约 372 个实例，仍低于部分系统每应用约 500 个闹钟的限制。
