#!/usr/bin/env bash
# =============================================================
# 单容器镜像更新脚本（v2.9.0+：前端静态 + 后端 + SQLite）
#
# 用法：
#   ./update.sh                # 目标版本取 deploy/.env 的 VERSION（推荐：先改 .env）
#   ./update.sh 2.11.0          # 也可直接传版本号（v 前缀自动去掉；等价于先改 .env 的 VERSION）
#
# 步骤：预检 → 已有数据库时自动备份 → 记录当前版本到 .previous-version →
#       拉取镜像 → 重建 vp-app → 等待健康检查；失败自动回滚到上一版本并非零退出。
# 首次部署（没有旧容器/旧库）：自动跳过备份与回滚。
# 前提：先把目标版本写进 .env 的 VERSION（不要带 v 前缀）；.env 的
#       JWT_SECRET、ADMIN_INIT_PASSWORD 必填且不得是开发默认值（脚本会预检）。
# =============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$DEPLOY_DIR/.env"
cd "$DEPLOY_DIR"

usage() {
  cat >&2 <<'EOF'
用法: ./update.sh [目标版本]

  目标版本   镜像标签（如 2.11.0，不带 v）；省略时读取 deploy/.env 的 VERSION
  -h, --help 显示本帮助

流程：预检 .env → 已有数据库时自动备份 → 记录当前版本到 .previous-version →
      拉取镜像 → 重建 vp-app → 健康检查；失败自动回滚到上一版本并非零退出。

示例:
  sed -i 's/^VERSION=.*/VERSION=2.11.0/' .env && ./update.sh
  ./update.sh 2.11.0
EOF
}

# 读取 .env 配置：优先显式环境变量，其次 .env，最后默认值。
# 不 source .env：避免执行文件内容，也避免密码里的 $、反引号被 shell 展开。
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

# 相对路径按 deploy/ 解析为绝对路径（不解析符号链接）
abspath() {
  case "$1" in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$DEPLOY_DIR" "$1" ;;
  esac
}

# 原地更新 .env 的 VERSION 行（不留下含密码的 .env.bak，临时文件沿用原权限）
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

# 准备 bind 目录；以 root 运行时交给容器用户 node(uid 1000)，避免 SQLITE_CANTOPEN / 上传失败
prepare_dir() {
  local d="$1" label="$2" owner
  if ! mkdir -p "$d" 2>/dev/null; then
    echo "[update] ❌ 无法创建目录 ${d}（${label}），请检查路径与权限" >&2
    return 1
  fi
  if [ "$(id -u)" = "0" ]; then
    if ! chown -R 1000:1000 "$d" 2>/dev/null; then
      echo "[update] ⚠️ 无法把目录 ${d}（${label}）属主改为 1000:1000（文件系统可能只读/不支持 chown），容器(uid 1000)可能仍写不进去（启动会报 SQLITE_CANTOPEN）。" >&2
    fi
  else
    owner="$(stat -c '%u' "$d" 2>/dev/null || true)"
    if [ -n "$owner" ] && [ "$owner" != "1000" ]; then
      echo "[update] ⚠️ 目录 ${d}（${label}）属主 uid=${owner}，而容器以 uid 1000 运行，很可能写不进去（启动会报 unable to open database file / SQLITE_CANTOPEN）。请执行：sudo chown -R 1000:1000 \"${d}\" 后重试。" >&2
    fi
  fi
  return 0
}

# 自动回滚到运行中的旧版本；成功返回 0，失败/无旧版本返回非 0
do_rollback() {
  if [ "$EXISTING_CONTAINER" -ne 1 ]; then
    echo "[update] 首次部署没有可回滚的旧版本，请检查日志后重试。" >&2
    return 1
  fi
  echo "[update] 正在自动回滚到旧版本 ${OLD_VERSION} ..." >&2
  local rc=0
  set +e
  "$SCRIPT_DIR/rollback.sh" "$OLD_VERSION"
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    echo "[update] ✅ 自动回滚到 ${OLD_VERSION} 成功。" >&2
  else
    echo "[update] ❌ 自动回滚到 ${OLD_VERSION} 失败（退出码 ${rc}），请手动处理。" >&2
  fi
  echo "[update] ⚠️ 数据说明：镜像回滚不会回退数据库。SQLite 结构迁移不可逆；需要回退数据时，请用升级前备份执行 ./scripts/restore.sh <备份目录>。" >&2
  return "$rc"
}

# ---------- 参数 ----------
if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi
if [ $# -gt 1 ]; then
  echo "[update] ❌ 参数过多" >&2
  usage
  exit 2
fi

if [ ! -f "$ENV_FILE" ]; then
  echo "[update] ❌ 缺少 ${ENV_FILE}：请先执行 cp .env.example .env 并按注释填写。" >&2
  exit 1
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "[update] ❌ 未找到 docker 命令，请先安装 Docker。" >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "[update] ❌ 当前 docker 不支持 'docker compose'（需要 Docker Compose v2 插件）。" >&2
  exit 1
fi

APP_IMAGE="$(read_env APP_IMAGE ghcr.io/0uzu0/village-population-system)"
ENV_VERSION_BEFORE="$(read_env VERSION latest)"
ENV_VERSION_BEFORE="${ENV_VERSION_BEFORE#v}"
ENV_VERSION_BEFORE="${ENV_VERSION_BEFORE:-latest}"

TARGET_VERSION=""
if [ $# -eq 1 ]; then
  TARGET_VERSION="${1#v}"
  if [ -z "$TARGET_VERSION" ]; then
    echo "[update] ❌ 版本号不能为空" >&2
    exit 2
  fi
  set_env_version "$TARGET_VERSION"
  if [ "$TARGET_VERSION" != "${1}" ]; then
    echo "[update] 提示：镜像标签不带 v 前缀，已按 ${TARGET_VERSION} 处理。"
  fi
else
  TARGET_VERSION="$ENV_VERSION_BEFORE"
fi
NEW_VERSION="$TARGET_VERSION"

echo "[update] 1/6 预检配置与目录..."
# 预检：JWT_SECRET / ADMIN_INIT_PASSWORD 必须非空且不是仓库里的开发默认值
# （留空时应用会拒绝启动或建出弱口令管理员；提前在这里失败，避免升级到一半才回滚）
JWT_SECRET_VAL="$(read_env JWT_SECRET '')"
ADMIN_PASSWORD_VAL="$(read_env ADMIN_INIT_PASSWORD '')"
if [ -z "$JWT_SECRET_VAL" ]; then
  echo "[update] ❌ .env 的 JWT_SECRET 为空。请执行 openssl rand -hex 32 生成后填入 deploy/.env 的 JWT_SECRET=。" >&2
  exit 1
fi
if [ "$JWT_SECRET_VAL" = "dev-secret-change-me-please-32chars-min" ]; then
  echo "[update] ❌ .env 的 JWT_SECRET 仍是开发默认值，生产环境禁止使用。请执行 openssl rand -hex 32 生成新值后替换。" >&2
  exit 1
fi
if [ -z "$ADMIN_PASSWORD_VAL" ]; then
  echo "[update] ❌ .env 的 ADMIN_INIT_PASSWORD 为空。首次启动需要它创建管理员，请填写强口令（不要使用开发默认值 Admin@123456）。" >&2
  exit 1
fi
if [ "$ADMIN_PASSWORD_VAL" = "Admin@123456" ]; then
  echo "[update] ❌ .env 的 ADMIN_INIT_PASSWORD 仍是开发默认值 Admin@123456，生产环境禁止使用，请改成强口令。" >&2
  exit 1
fi

DATA_HOST="$(abspath "$(read_env DATA_DIR_HOST ./data)")"
UPLOAD_HOST="$(abspath "$(read_env UPLOAD_DIR_HOST ./uploads)")"
BACKUP_HOST="$(abspath "$(read_env BACKUP_DIR_HOST ./backups)")"
prepare_dir "$DATA_HOST" "DATA_DIR_HOST"
prepare_dir "$UPLOAD_HOST" "UPLOAD_DIR_HOST"
prepare_dir "$BACKUP_HOST" "BACKUP_DIR_HOST"
DB_FILE="${DATA_HOST}/village.db"

# 当前运行版本（用于 .previous-version 与回滚提示）
EXISTING_CONTAINER=0
OLD_VERSION=""
RUNNING_IMAGE="$(docker inspect --format '{{.Config.Image}}' vp-app 2>/dev/null || true)"
if [ -n "$RUNNING_IMAGE" ]; then
  EXISTING_CONTAINER=1
  OLD_VERSION="${RUNNING_IMAGE##*:}"
  OLD_VERSION="${OLD_VERSION#v}"
fi
if [ -z "$OLD_VERSION" ]; then OLD_VERSION="$ENV_VERSION_BEFORE"; fi
if [ "$OLD_VERSION" = "latest" ] && [ "$NEW_VERSION" != "latest" ]; then
  echo "[update] ⚠️ 当前运行中的镜像标签是 latest；回滚目标也只能是 latest，无法回到旧镜像。建议今后在 .env 固定 VERSION=具体版本号。" >&2
fi
echo "[update] 当前版本：${OLD_VERSION}（$([ "$EXISTING_CONTAINER" -eq 1 ] && echo '运行中容器 vp-app' || echo '未发现旧容器，按首次部署处理')）；目标版本：${NEW_VERSION}"

echo "[update] 2/6 升级前备份..."
if [ -f "$DB_FILE" ] && [ -s "$DB_FILE" ]; then
  if ! "$SCRIPT_DIR/backup.sh"; then
    echo "[update] ❌ 升级前备份失败，已中止升级（当前运行的版本未变）。修复备份问题后重试。" >&2
    exit 1
  fi
else
  echo "[update] 未发现已有数据库（${DB_FILE} 不存在或为空），跳过升级前备份。"
fi

echo "[update] 3/6 记录当前版本到 .previous-version ..."
if [ "$EXISTING_CONTAINER" -eq 1 ]; then
  printf '%s\n' "$OLD_VERSION" > "${DEPLOY_DIR}/.previous-version"
  echo "[update] 已记录 .previous-version=${OLD_VERSION}（健康检查失败时将自动回滚到该版本）。"
else
  echo "[update] 首次部署：无需记录 .previous-version，跳过自动回滚。"
fi

echo "[update] 4/6 拉取镜像 ${APP_IMAGE}:${NEW_VERSION} ..."
if ! VERSION="$NEW_VERSION" docker compose pull; then
  echo "[update] ❌ 拉取镜像失败，旧容器未被改动。" >&2
  if [ "$NEW_VERSION" != "$ENV_VERSION_BEFORE" ]; then
    set_env_version "$ENV_VERSION_BEFORE"
    echo "[update] 已将 .env 的 VERSION 恢复为 ${ENV_VERSION_BEFORE}。" >&2
  fi
  echo "[update] 请检查网络/镜像标签（${APP_IMAGE}:${NEW_VERSION}）后重试。" >&2
  exit 1
fi

echo "[update] 5/6 重建 vp-app 并等待健康检查..."
# 必须带 --force-recreate：compose 只按镜像 tag 判断要不要重建；同 tag 重发或用
# latest 时 `up -d` 会认为无需变更，出现「升级成功但功能没变」。
if ! VERSION="$NEW_VERSION" docker compose up -d --force-recreate; then
  echo "[update] ❌ 重建容器失败。" >&2
  do_rollback || true
  exit 1
fi

WAIT_SECONDS="$(read_env UPDATE_WAIT_SECONDS 120)"
if ! "$SCRIPT_DIR/healthcheck.sh" "$WAIT_SECONDS"; then
  echo "[update] ❌ 新版本 ${NEW_VERSION} 健康检查失败（原始失败原因见上方健康检查输出）。" >&2
  do_rollback || true
  exit 1
fi

echo "[update] 6/6 核对容器..."
docker inspect vp-app --format '[update] vp-app 创建于 {{.Created}}  镜像 {{.Config.Image}}' 2>/dev/null || true

echo "[update] ✅ 升级完成：${OLD_VERSION} → ${NEW_VERSION}（升级前备份位于 ${BACKUP_HOST}）"
if [ "$EXISTING_CONTAINER" -eq 1 ]; then
  echo "[update] 如需回滚：./scripts/rollback.sh（默认回到 .previous-version 记录的 ${OLD_VERSION}）"
else
  echo "[update] 首次部署完成。建议再执行一次 ./scripts/healthcheck.sh 确认；需要备份可运行 ./scripts/backup.sh。"
fi
