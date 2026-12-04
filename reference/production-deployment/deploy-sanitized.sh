#!/usr/bin/env bash

# 胖墩儿生产部署：同时更新老人端、亲属端 API 和数据库迁移。
# 任一步失败立即停止；更新前保存应用代码与 PostgreSQL 备份；健康检查全部通过才算成功。

set -Eeuo pipefail

SERVER_HOST="${SERVER_HOST:?set SERVER_HOST}"
SERVER_USER="${SERVER_USER:?set SERVER_USER}"
REMOTE_PROJECT_DIR="${REMOTE_PROJECT_DIR:?set REMOTE_PROJECT_DIR}"
ELDER_SERVICE="${ELDER_SERVICE:-pangduner-elder}"
CAREGIVER_SERVICE="${CAREGIVER_SERVICE:-pangduner-caregiver}"
PUBLIC_API_BASE="${PUBLIC_API_BASE:?set PUBLIC_API_BASE}"
PROD_PG_PORT="${PROD_PG_PORT:-5432}"

if git diff --quiet && git diff --cached --quiet; then
    GIT_STATE="clean"
else
    GIT_STATE="dirty"
fi
GIT_SHA="$(git rev-parse --short=12 HEAD 2>/dev/null || printf 'no-git')"
RELEASE_ID="$(date -u +%Y%m%dT%H%M%SZ)-${GIT_SHA}-${GIT_STATE}"
LOCAL_ARCHIVE="${TMPDIR:-/tmp}/pangduner-${RELEASE_ID}.tar.gz"
REMOTE_ARCHIVE="/tmp/pangduner-${RELEASE_ID}.tar.gz"

cleanup_local() { rm -f "${LOCAL_ARCHIVE}"; }
trap cleanup_local EXIT

echo "[1/6] 打包版本 ${RELEASE_ID}"
tar \
    --exclude='backend/node_modules' \
    --exclude='backend/data' \
    --exclude='backend/__pycache__' \
    --exclude='api_service/__pycache__' \
    --exclude='frontend/__pycache__' \
    -czf "${LOCAL_ARCHIVE}" \
    backend frontend api_service database/migrations deploy

echo "[2/6] 上传部署包"
scp -q "${LOCAL_ARCHIVE}" "${SERVER_USER}@${SERVER_HOST}:${REMOTE_ARCHIVE}"

echo "[3/6] 备份、安装依赖并更新代码"
ssh "${SERVER_USER}@${SERVER_HOST}" \
    "RELEASE_ID='${RELEASE_ID}' REMOTE_ARCHIVE='${REMOTE_ARCHIVE}' REMOTE_PROJECT_DIR='${REMOTE_PROJECT_DIR}' ELDER_SERVICE='${ELDER_SERVICE}' CAREGIVER_SERVICE='${CAREGIVER_SERVICE}' ANALYTICS_PG_PORT='${PROD_PG_PORT}' bash -s" <<'REMOTE_SCRIPT'
set -Eeuo pipefail
export ANALYTICS_PG_PORT

BACKUP_ROOT="${REMOTE_PROJECT_DIR}/deploy-backups"
BACKUP_DIR="${BACKUP_ROOT}/${RELEASE_ID}"
STAGE_DIR="${REMOTE_PROJECT_DIR}/.deploy-stage-${RELEASE_ID}"
CODE_BACKUP="${BACKUP_DIR}/application-before.tar.gz"
VERSION_BACKUP="${BACKUP_DIR}/deployed-version-before"
CODE_APPLIED=0

cleanup_remote() {
    rm -rf "${STAGE_DIR}"
    rm -f "${REMOTE_ARCHIVE}"
}

rollback_code() {
    rc=$?
    if [ "${BASH_SUBSHELL}" -gt 0 ]; then
        trap - ERR
        return "${rc}"
    fi
    if [ "${CODE_APPLIED}" -eq 1 ] && [ -f "${CODE_BACKUP}" ]; then
        echo "部署失败，正在恢复上一份应用代码……" >&2
        tar -xzf "${CODE_BACKUP}" -C "${REMOTE_PROJECT_DIR}"
        if [ -f "${VERSION_BACKUP}" ]; then
            cp "${VERSION_BACKUP}" "${REMOTE_PROJECT_DIR}/DEPLOYED_VERSION"
        else
            rm -f "${REMOTE_PROJECT_DIR}/DEPLOYED_VERSION"
        fi
        systemctl restart "${ELDER_SERVICE}" "${CAREGIVER_SERVICE}" || true
    fi
    cleanup_remote
    exit "${rc}"
}
trap rollback_code ERR
trap cleanup_remote EXIT

mkdir -p "${BACKUP_DIR}" "${STAGE_DIR}"
tar -xzf "${REMOTE_ARCHIVE}" -C "${STAGE_DIR}"
if [ -f "${REMOTE_PROJECT_DIR}/DEPLOYED_VERSION" ]; then
    cp "${REMOTE_PROJECT_DIR}/DEPLOYED_VERSION" "${VERSION_BACKUP}"
fi

# 在碰现网文件之前完成语法检查和依赖安装。
/usr/bin/python3 -m compileall -q "${STAGE_DIR}/backend" "${STAGE_DIR}/api_service"
/usr/bin/python3 -m pip install -q -r "${STAGE_DIR}/backend/requirements.txt" -r "${STAGE_DIR}/api_service/requirements.txt"

tar -czf "${CODE_BACKUP}" -C "${REMOTE_PROJECT_DIR}" \
    --exclude='backend/node_modules' \
    --exclude='backend/data' \
    --exclude='backend/__pycache__' \
    --exclude='api_service/__pycache__' \
    --exclude='deploy-backups' \
    backend frontend api_service database/migrations deploy 2>/dev/null

# PostgreSQL 备份失败必须阻止部署。优先使用宿主机客户端；当前生产库运行在 Docker
# 中，因此宿主机未安装 pg_dump 时，自动使用发布了 5432 端口的 PostgreSQL 容器。
(
    cd "${REMOTE_PROJECT_DIR}/api_service"
    DATABASE_URL="$(/usr/bin/python3 -c 'import config; print(config.DATABASE_URL)')"
    DB_USER="$(/usr/bin/python3 -c 'import config; print(config.PG_USER)')"
    DB_NAME="$(/usr/bin/python3 -c 'import config; print(config.PG_DB)')"
    if command -v pg_dump >/dev/null 2>&1; then
        pg_dump --format=custom --file="${BACKUP_DIR}/analytics-before.dump" "${DATABASE_URL}"
    else
        PG_CONTAINER="$(docker ps --filter label=com.docker.compose.service=postgres --format '{{.Names}}' | head -n 1)"
        if [ -z "${PG_CONTAINER}" ]; then
            echo "未找到 pg_dump，也未找到运行中的 PostgreSQL 容器" >&2
            exit 1
        fi
        docker exec "${PG_CONTAINER}" pg_dump --username="${DB_USER}" --dbname="${DB_NAME}" --format=custom \
            > "${BACKUP_DIR}/analytics-before.dump"
    fi
    test -s "${BACKUP_DIR}/analytics-before.dump"
)

for component in backend frontend api_service database deploy; do
    mkdir -p "${REMOTE_PROJECT_DIR}/${component}"
    cp -a "${STAGE_DIR}/${component}/." "${REMOTE_PROJECT_DIR}/${component}/"
done
printf '%s\n' "${RELEASE_ID}" > "${REMOTE_PROJECT_DIR}/DEPLOYED_VERSION"
CODE_APPLIED=1

echo "执行数据库迁移……"
(
    cd "${REMOTE_PROJECT_DIR}/api_service"
    /usr/bin/python3 migrate.py
)

systemctl restart "${CAREGIVER_SERVICE}" "${ELDER_SERVICE}"
sleep 4
systemctl is-active --quiet "${CAREGIVER_SERVICE}"
systemctl is-active --quiet "${ELDER_SERVICE}"
curl --fail --silent --show-error --max-time 10 http://127.0.0.1:8888/health >/dev/null
curl --fail --silent --show-error --max-time 10 http://127.0.0.1:8765/api/health >/dev/null

# 只保留最近十次备份；数据库备份随对应版本一起保留。
find "${BACKUP_ROOT}" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' \
    | sort -nr \
    | awk 'NR > 10 {sub(/^[^ ]+ /, ""); print}' \
    | xargs -r rm -rf

CODE_APPLIED=0
echo "服务器部署完成，备份位于 ${BACKUP_DIR}"
REMOTE_SCRIPT

echo "[4/6] 验证公网路由"
curl --fail --silent --show-error --max-time 15 "${PUBLIC_API_BASE}/health" >/dev/null
curl --fail --silent --show-error --max-time 15 "${PUBLIC_API_BASE}/api/health" >/dev/null

echo "[5/6] 核对线上版本与服务状态"
ssh "${SERVER_USER}@${SERVER_HOST}" \
    "printf 'version='; cat '${REMOTE_PROJECT_DIR}/DEPLOYED_VERSION'; systemctl is-active '${ELDER_SERVICE}' '${CAREGIVER_SERVICE}'"

echo "[6/6] 发布成功：${RELEASE_ID}"
echo "老人端：${PUBLIC_API_BASE}/"
echo "亲属端 API：${PUBLIC_API_BASE}/health"
