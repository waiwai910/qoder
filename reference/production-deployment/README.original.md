# 生产部署与回滚

本目录的 `deploy-sanitized.sh` 是脱敏后的部署参考入口。原始实现会同时发布老人端（8765）、亲属端 API
（8888）和 PostgreSQL 迁移，并在重启前保存代码及数据库备份。

## 发布

配置 `SERVER_HOST`、`SERVER_USER`、`REMOTE_PROJECT_DIR` 和 `PUBLIC_API_BASE` 后执行脚本。每次发布都会生成一个包含 UTC 时间、
Git 提交和工作区状态的版本号，并写入 `${REMOTE_PROJECT_DIR}/DEPLOYED_VERSION`。

正式发布应从干净的 Git 工作区执行。脚本允许带 `dirty` 标识部署，便于紧急修复，但它会明确
记录为非正式构建。

## 备份

每次部署前的备份位于 `${REMOTE_PROJECT_DIR}/deploy-backups/<版本号>/`：

- `application-before.tar.gz`：部署前的应用代码；
- `analytics-before.dump`：部署前的 PostgreSQL 自定义格式备份。

服务器只保留最近十次部署备份。

## 回滚原则

部署过程失败时，脚本会自动恢复上一份应用代码并重启两个服务。数据库迁移采用向前兼容、
事务化设计，因此不会自动执行危险的反向迁移；如确需恢复数据库，应先停止两个服务，使用
对应版本的 `analytics-before.dump` 在维护窗口人工恢复，并再次执行健康检查。

## 验收

部署成功必须同时满足：

- `pangduner-elder` 与 `pangduner-caregiver` 均为 `active`；
- 本机 8765、8888 健康检查通过；
- 公网 `/api/health` 与 `/health` 均通过；
- 数据库迁移脚本成功完成。

仓库中的两个 `.service` 文件是线上服务配置的版本化副本。修改服务启动方式时，应先更新
这两个文件，再在服务器维护窗口安装并执行 `systemctl daemon-reload`。
