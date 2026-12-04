# 胖墩儿 · 独居老人陪伴照护智能体

> 2026 Qoder 高校创造力大赛 · **Hack4Good** 赛道参赛作品
> 一个打开即用的网页智能体：平时陪独居老人聊天，关键时刻替他们守住安全；子女在另一端的照护看板上看得见、管得着。

## 在线体验

| 入口 | 链接 |
|---|---|
| 老人端 | https://pangduner-z1e9073vu98.qoder.zone |
| 亲属看板 | https://pangduner-z1e9073vu98.qoder.zone/dashboard.html |

登录用任意手机号 + 页面显示的「原型验证码」（当前未接短信服务，验证码直接展示在页面上）。
看板默认展示虚构老人**张桂英**的演示数据；评委可在老人端「我的」页生成 6 位绑定码，**自助绑定自己的测试账号**，体验完整闭环。

## Android 离线提醒体验

原生老人端和亲属端 APK 已放在 [`release/`](release/)；评委可用它验证网页关闭或老人手机断网后，已经同步到本地的提醒仍能按时触发。安装步骤、权限说明、能力边界和 SHA-256 校验值见 [`release/README.md`](release/README.md)。

用于答辩和 PPT 的原生端、离线提醒、本地 ASR/OCR 能力摘要见 [`docs/ppt-materials.md`](docs/ppt-materials.md)。

## 它是什么

**老人端**：大字号、按住说话、拍照识字。会听戏、会拉家常，说话带温度。

**亲属端**：情绪趋势、关键词、警报事件、AI 照护周报；可创建/修改/暂停提醒（七态状态机）、处理警报（已看到 / 已解决 / 误报，终态不可篡改）、对心理警报做属实复核。

## 设计原则：安全判定不交给大模型

这是整个项目最硬的一条约束：

1. **硬规则先于模型**。紧急呼救（摔倒/救命/喘不上气）、心理高危表达由确定性规则拦截，给出固定审核过的回应；大模型无权降低风险等级，只能升不能降。
2. **隐私默认关闭**。看板接口默认只返回演示老人张桂英；绑定令牌才映射到被绑定账号；**绝不因为传来一个 `user_id` 就返回那个人的数据**。有专门的金丝雀测试守着这条线。
3. **降级如实标注**。紧急联系是一键拨号（不做自动外拨）；打车走沙盒；网页版提醒需要页面打开才会响铃；登录验证码是原型流程。界面上一律写清楚，不夸大能力。

## 架构

```
web/                     静态页面（老人端 3 页 + 亲属看板）
  │  同源 fetch
  ▼
Server Functions         业务路由（sites/src/app.js）
  │            │                  │
  │            │                  └─ 外部 API：DeepSeek / DashScope(ASR·OCR) / 和风 / 高德 / 滴滴
  │            └─ 站点数据库（11 张表，见 sites/migration.sql）
  └─ core/               纯 ES module 安全管线（人设 / 紧急 / 情绪 / 心理 / 影子模型 / RAG / 天气）
```

- `core/` 与平台**完全解耦**：`createEngine({store, llm, kb, psych, shadow, weatherCfg})` 注入六个适配器，同一份判定代码既跑本地也跑线上。
- `server/` 是零依赖的本地参考实现（Node）；部署到 Sites 时只替换**存储、HTTP 入口、密钥**三个适配器，业务逻辑一行不改。

## 本地运行

```bash
git clone https://github.com/waiwai910/qoder.git
cd qoder
cp .env.example .env      # 填入密钥；不填也能跑，相关能力降级
npm start                 # http://localhost:8765
```

需要 Node 18+（跑测试建议 20+）。零第三方依赖，不用 `npm install`。

## 测试

```bash
node tests/run-all.js                                    # 165 项离线测试，不需要网络和密钥
node tests/remote.mjs https://<站点域名>                  # 公网回归：在线冒烟 33 项 + 看板流程 10 项
```

- 离线 165 项含 14 条心理风险评测用例（高危 / 关注 / 正常），以及照护域 87 项（提醒校验、七态状态机、警报流转、周报缓存与兜底）
- 公网回归会真实调用 LLM、走紧急链路、验证隐私边界；`tests/remote.mjs` 自动处理函数路由前缀与网关的 `Origin` 校验

当前状态：**离线 165 / 在线 33 / 看板 10 全部通过**。

## 目录

| 目录 | 内容 |
|---|---|
| `core/` | 安全管线：人设提示词、紧急/情绪/心理硬规则、影子模型、RAG、天气、管线编排 |
| `server/` | 本地参考实现：HTTP 入口、JSON 存储、LLM/ASR/OCR/打车适配、提醒与警报域逻辑、演示种子 |
| `web/` | 老人端 `index/chat/care/mine` + 亲属看板 `dashboard`，含 CSS/JS/头像 |
| `sample-data/` | 可公开的合成小样：验证数据契约、RAG、风格检索与心理风险回归；不含私有训练资料 |
| `sites/` | **Qoder Sites 部署层**：`BUILD_SPEC.md`（施工合同）、`migration.sql`、`src/`（适配器与路由）、`dev/`（离线校验工具） |
| `tests/` | 离线测试、在线冒烟、看板流程、公网回归入口 |
| `docs/` | 部署交接手册、论坛帖草稿 |
| `release/` | 原生老人端 / 亲属端 APK、安装说明与完整性校验 |
| `reference/` | 脱敏后的原始 Python/FastAPI、本地 ASR/OCR、PostgreSQL 生产部署与原生离线提醒关键源码；仅作审阅，不参与 Sites 部署 |

完整训练集与生产 RAG/风格语料属于项目私有数据资产，不在公开仓库中。若开发者在本地提供被 `.gitignore` 排除的 `data/`，运行与构建会优先使用私有数据；否则自动使用 `sample-data/` 合成小样。详见 [`sample-data/README.md`](sample-data/README.md)。

## 部署到 Qoder Sites

用的是 Qoder 桌面端「站点」面板里的 sites agent，把 `sites/BUILD_SPEC.md` 当作施工合同交给它：

- 数据库 11 张表 + 5 个索引，见 `sites/migration.sql`（`time` / `repeat` 是平台保留字，库里存 `time_text` / `repeat_rule`，对外 JSON 契约仍是 `time` / `repeat`）
- 6 个 Secrets：LLM、DashScope、高德、和风 Key/Host、滴滴 MCP
- 发布后需显式开启公开访问；草稿改动不会自动更新线上，改完必须重新 publish

人工操作手册见 `docs/sites-handoff.md`。

## 已知限制

- 没有常驻服务器与 cron：提醒靠客户端轮询 + 访问时服务端兜底扫描，页面关闭期间不会响铃（原生 App 的离线闹钟留作路演展示）
- 紧急联系是一键拨号 + 事件记录，不做自动外拨
- 打车默认沙盒，不声称已真实下单
- 语音识别与拍照识字依赖云端密钥，未配置时返回友好提示并可继续打字
- 演示定位：默认单老人 + 评委自助绑定测试账号，不承诺多老人生产隔离

## 参赛信息

- 赛道：Hack4Good（天池赛题 532536）
- Qoder 账号：`aliyun-1919682717210368`
