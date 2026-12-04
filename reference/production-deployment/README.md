# PostgreSQL 生产化部署参考

这里保留完整产品线中与生产部署有关、且适合公开审阅的实现证据。它不参与 Qoder Sites 部署，主站仍使用 `sites/` 下的平台适配层。

## 包含内容

- `migrations/001`—`012`：12 个版本化 PostgreSQL migration。
- `migrate.py`：创建 `schema_migrations`，顺序执行尚未记录的 SQL；每个 migration 使用独立事务。
- `systemd/`：老人端 8765 与亲属端 API 8888 的双服务配置示例。
- `deploy-sanitized.sh`：部署前代码与 PostgreSQL 备份、失败时恢复应用代码、执行迁移、重启服务、健康检查以及只保留最近十份备份。
- `README.original.md`：经脱敏改写的原部署与回滚说明。

## 脱敏说明

真实服务器地址、SSH 用户、远端目录和公网域名均已删除。脚本要求通过以下环境变量显式传入：

```bash
export SERVER_HOST=example-host
export SERVER_USER=deploy-user
export REMOTE_PROJECT_DIR=/opt/pangduner
export PUBLIC_API_BASE=https://example.invalid
```

仓库不包含密码、私钥、数据库连接串、API Key 或真实 `.env`。本目录用于架构审阅和答辩举证，不能在未完成组织自身安全审查的情况下直接部署。

## 可用于 PPT 的准确表述

> 完整产品线实现过 PostgreSQL 生产化部署：12 个版本化迁移、事务迁移执行器、systemd 双服务、部署前备份、失败回滚和健康检查。

