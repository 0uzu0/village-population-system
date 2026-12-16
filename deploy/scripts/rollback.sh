#!/usr/bin/env bash
# =============================================================
# 单容器镜像回滚脚本（v2.9.0+）
#
# 用法：
#   ./rollback.sh              # 回滚到 deploy/.previous-version 记录的版本
#   ./rollback.sh 2.9.0        # 指定版本（镜像标签，不带 v 前缀）
#
# 说明：回滚只切回旧镜像并重建 vp-app，不会回退数据库/上传目录数据。
#      目标镜像需本地已存在（update.sh 拉取过的旧镜像通常还在），
#      本地缺失时会尝试按该版本标签从仓库拉取。
# =============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$DEPLOY_DIR/.env"
PREV_FILE="$DEPLOY_DIR/.previous-version"
cd "$DEPLOY_DIR"

usage() {
  cat >&2 <<'EOF'
用法: ./rollback.sh [目标版本]

  目标版本   要回滚到的镜像标签（如 2.9.0，不带 v 前缀）；
             省略时读取 deploy/.previous-version（由 update.sh 记录）
  -h, --help 显示本帮助

示例:
  ./rollback.sh            # 回到上一次 update.sh 之前的版本
  ./rollback.sh 2.9.0      # 指定版本

说明：回滚只回退镜像，不回退数据库/上传目录数据；若新版本已迁移数据库，
      请用 ./restore.sh <升级前备份目录> 恢复数据。
EOF
}

read_env() {
  local key="$1" def="${2:-}" line val env_val=""
  if [ "${!key+x}" = "x" ]; then env_val="${!key}"; fi
  if [ -n "$env_val" ]; then printf '%s' "$env_val"; return 0; fi
  if [ -f "$ENV_FILE" ]; then
    line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$ENV_FILE" 2>/dev/null | tail -n1 || true)"
    if [ -n "$line" ]; then
      val="${line#*=}"
      val="${val%$'\r'}"
      case "$val" in
        \"*\") val="${val#\"}"; val="${val%\"}" ;;
        \'*\') val="${val#\'}"; val="${val%\'}" ;;
      esac
      if [ -n "$val" ]; then printf '%s' "$val"; return 0; fi
    fi
  fi
  printf '%s' "$def"
}

set_env_version() {
  local v="$1" mode tmp
  mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo 600)"
  tmp="${ENV_FILE}.tmp.$$"
  sed "s/^VERSION=.*/VERSION=${v}/" "$ENV_FILE" > "$tmp"
  if ! grep -q '^VERSION=' "$ENV_FILE"; then
    printf '\nVERSION=%s\n' "$v" >> "$tmp"
  fi
  chmod "$mode" "$tmp" 2>/dev/null || chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi
if [ $# -gt 1 ]; then
  echo "[rollback] ❌ 参数过多" >&2
  usage
  exit 2
fi
if [ ! -f "$ENV_FILE" ]; then
  echo "[rollback] ❌ 缺少 ${ENV_FILE}，请确认在部署目录中执行。" >&2
  exit 1
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "[rollback] ❌ 未找到 docker 命令。" >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "[rollback] ❌ 当前 docker 不支持 'docker compose'（需要 Docker Compose v2 插件）。" >&2
  exit 1
fi

APP_IMAGE="$(read_env APP_IMAGE ghcr.io/0uzu0/village-population-system)"
CURRENT_VERSION="$(read_env VERSION latest)"
CURRENT_VERSION="${CURRENT_VERSION#v}"

TARGET_VERSION=""
if [ $# -eq 1 ]; then
  TARGET_VERSION="${1#v}"
  if [ -z "$TARGET_VERSION" ]; then
    echo "[rollback] ❌ 版本号不能为空" >&2
    exit 2
  fi
  if [ "$TARGET_VERSION" != "${1}" ]; then
    echo "[rollback] 提示：镜像标签不带 v 前缀，已按 ${TARGET_VERSION} 处理。"
  fi
else
  if [ ! -f "$PREV_FILE" ]; then
    echo "[rollback] ❌ 未找到 ${PREV_FILE}（首次部署或尚未执行过 update.sh）。" >&2
    echo "[rollback] 请手动指定版本：./scripts/rollback.sh <版本>，例如 ./scripts/rollback.sh 2.9.0" >&2
    echo "[rollback] 可查看本地已有镜像：docker images ${APP_IMAGE} --format '{{.Tag}}'" >&2
    exit 1
  fi
  TARGET_VERSION="$(tr -d '\r\n[:space:]' < "$PREV_FILE")"
  TARGET_VERSION="${TARGET_VERSION#v}"
  if [ -z "$TARGET_VERSION" ]; then
    echo "[rollback] ❌ ${PREV_FILE} 为空，请手动指定版本：./scripts/rollback.sh <版本>" >&2
    exit 1
  fi
  echo "[rollback] 从 .previous-version 读到目标版本：${TARGET_VERSION}"
fi

echo "[rollback] 当前 .env 版本：${CURRENT_VERSION}；回滚目标：${TARGET_VERSION}"
if [ "$CURRENT_VERSION" = "$TARGET_VERSION" ]; then
  echo "[rollback] 提示：目标版本与当前 .env 的 VERSION 相同，仍会强制重建容器（适用于新版本镜像启动失败后重新拉起旧镜像）。"
fi

# 目标镜像需已在本地，或可按该版本标签拉取
if docker image inspect "${APP_IMAGE}:${TARGET_VERSION}" >/dev/null 2>&1; then
  echo "[rollback] 1/4 本地已存在镜像 ${APP_IMAGE}:${TARGET_VERSION}"
else
  echo "[rollback] 1/4 本地没有镜像 ${APP_IMAGE}:${TARGET_VERSION}，尝试从仓库拉取 ..."
  if ! VERSION="$TARGET_VERSION" docker compose pull; then
    echo "[rollback] ❌ 旧镜像 ${APP_IMAGE}:${TARGET_VERSION} 不在本地且拉取失败（可能已被清理或标签不存在）。" >&2
    echo "[rollback] 当前运行的容器未被改动。可用 docker images ${APP_IMAGE} --format '{{.Tag}}' 查看本地可用版本，再执行 ./scripts/rollback.sh <版本>。" >&2
    exit 1
  fi
fi

echo "[rollback] 2/4 更新 .env 的 VERSION=${TARGET_VERSION} ..."
set_env_version "$TARGET_VERSION"

echo "[rollback] 3/4 以旧镜像重建 vp-app 并等待健康检查..."
if ! VERSION="$TARGET_VERSION" docker compose up -d --force-recreate; then
  echo "[rollback] ❌ 重建 vp-app 失败，正在将 .env 的 VERSION 恢复为 ${CURRENT_VERSION} ..." >&2
  set_env_version "$CURRENT_VERSION"
  echo "[rollback] 详情请查看：docker compose logs --tail 80 app" >&2
  exit 1
fi

WAIT_SECONDS="$(read_env UPDATE_WAIT_SECONDS 120)"
if ! "$SCRIPT_DIR/healthcheck.sh" "$WAIT_SECONDS"; then
  echo "[rollback] ❌ 回滚到 ${TARGET_VERSION} 后健康检查未通过（.env 的 VERSION 现为 ${TARGET_VERSION}）。" >&2
  echo "[rollback] 请排查：docker logs --tail 100 vp-app；docker compose ps" >&2
  echo "[rollback] 若旧镜像也起不来，可检查数据是否已被新版本迁移：必要时用 ./scripts/restore.sh <升级前备份目录> 恢复数据后再启动。" >&2
  exit 1
fi

echo "[rollback] 4/4 核对容器..."
docker inspect vp-app --format '[rollback] vp-app 创建于 {{.Created}}  镜像 {{.Config.Image}}' 2>/dev/null || true
echo "[rollback] ✅ 已回滚到 ${TARGET_VERSION}（.env 的 VERSION 已同步更新）。"
echo "[rollback] 提示：回滚只切换了镜像，数据库/上传目录未回退；如需回退数据，请使用 ./scripts/restore.sh <升级前备份目录>。"
echo "[rollback] 重新升级：修改 deploy/.env 的 VERSION 后执行 ./scripts/update.sh。"
