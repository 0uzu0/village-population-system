#!/usr/bin/env bash
# =============================================================
# 单容器部署恢复脚本（v2.9.0+：SQLite + 上传附件）
#
# 用法：
#   ./restore.sh <备份目录> [--yes]
#
#   <备份目录>  backup.sh 生成的 <时间戳>/ 目录（含 village.db、SHA256SUMS、
#               manifest.txt，附件存在时为 uploads.tar.gz）；相对路径按 deploy/ 解析
#   --yes, -y   跳过交互确认（用于自动化；请确认路径无误后再使用）
#
# 流程：校验 SHA256SUMS 与备份库（db-verify）→（确认）→ 停止 vp-app →
#       当前库另存为 village.db.bak-<时间戳> 并清理 -wal/-shm →
#       恢复 village.db 与 uploads.tar.gz（原上传目录改名为 uploads.bak-<时间戳>）→
#       docker compose up -d → 健康检查。
#
# 注意：数据库与附件必须来自同一次备份；备份中没有 uploads.tar.gz 时不会改动
#       现有上传目录（会给出警告）。恢复失败时会保留 .bak-<时间戳> 并打印回退命令。
#       以 root 运行时会自动把恢复出的数据库/附件属主设为 1000:1000（容器用户 node）。
# =============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$DEPLOY_DIR/.env"
ORIG_PWD="$(pwd)"
cd "$DEPLOY_DIR"

usage() {
  cat >&2 <<'EOF'
用法: ./restore.sh <备份目录> [--yes]

  <备份目录>   backup.sh 生成的 <时间戳>/ 目录（不是单个 .db 文件）；
               相对路径按 deploy/ 解析（如 backups/20261216-020000）
  --yes, -y   跳过交互确认
  -h, --help  显示本帮助

示例:
  ./scripts/restore.sh backups/20261216-020000
  ./scripts/restore.sh backups/20261216-020000 --yes

流程：校验 SHA256SUMS 与 db-verify → 停 vp-app → 当前库另存为 village.db.bak-<时间戳>
     → 恢复 village.db 与 uploads.tar.gz → docker compose up -d → 健康检查。
注意：恢复前请确认备份目录完整；失败时脚本会保留 .bak-<时间戳> 并打印回退步骤。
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

abspath() {
  case "$1" in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$DEPLOY_DIR" "$1" ;;
  esac
}

compute_sha256() {
  local f="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$f" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$f" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$f" | awk '{print $NF}'
  else
    return 1
  fi
}

verify_backup_checksums() {
  local dir="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$dir" && sha256sum -c SHA256SUMS)
  elif command -v shasum >/dev/null 2>&1; then
    (cd "$dir" && shasum -a 256 -c SHA256SUMS)
  else
    local hash name actual
    while read -r hash name; do
      [ -n "$hash" ] || continue
      name="${name#\*}"
      [ -f "${dir}/${name}" ] || { echo "${name}: 文件缺失" >&2; return 1; }
      actual="$(compute_sha256 "${dir}/${name}")" || { echo "无法计算 ${name} 的 sha256" >&2; return 1; }
      if [ "$actual" != "$hash" ]; then echo "${name}: FAILED（期望 ${hash}，实际 ${actual}）" >&2; return 1; fi
      echo "${name}: OK"
    done < "${dir}/SHA256SUMS"
  fi
}

# ---------- 参数 ----------
ASSUME_YES=0
BACKUP_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    -y|--yes) ASSUME_YES=1 ;;
    --)
      shift
      if [ $# -gt 0 ] && [ -z "$BACKUP_ARG" ]; then BACKUP_ARG="$1"; shift; fi
      if [ $# -gt 0 ]; then echo "[restore] ❌ 参数过多" >&2; usage; exit 2; fi
      break
      ;;
    -*) echo "[restore] ❌ 未知参数: $1" >&2; usage; exit 2 ;;
    *)
      if [ -z "$BACKUP_ARG" ]; then BACKUP_ARG="$1"; else echo "[restore] ❌ 参数过多: $1" >&2; usage; exit 2; fi
      ;;
  esac
  shift
done
if [ -z "$BACKUP_ARG" ]; then
  echo "[restore] ❌ 缺少备份目录参数" >&2
  usage
  exit 2
fi

if [ ! -f "$ENV_FILE" ]; then
  echo "[restore] ❌ 缺少 ${ENV_FILE}（请确认 deploy 目录完整）。" >&2
  exit 1
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "[restore] ❌ 未找到 docker 命令。" >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "[restore] ❌ 当前 docker 不支持 'docker compose'（需要 Docker Compose v2 插件）。" >&2
  exit 1
fi

# ---------- 解析备份目录 ----------
case "$BACKUP_ARG" in
  *.db) echo "[restore] ❌ 参数应为备份目录（例如 backups/20261216-020000），不是单个 .db 文件：$BACKUP_ARG" >&2; exit 2 ;;
esac
if [ -d "$BACKUP_ARG" ]; then
  BACKUP_SRC="$(cd "$BACKUP_ARG" && pwd)"
elif [ -d "${DEPLOY_DIR}/${BACKUP_ARG}" ]; then
  BACKUP_SRC="$(cd "${DEPLOY_DIR}/${BACKUP_ARG}" && pwd)"
elif [ -d "${ORIG_PWD}/${BACKUP_ARG}" ]; then
  BACKUP_SRC="$(cd "${ORIG_PWD}/${BACKUP_ARG}" && pwd)"
else
  echo "[restore] ❌ 备份目录不存在：$BACKUP_ARG" >&2
  echo "[restore] 请传入 backup.sh 生成的 <时间戳>/ 目录；可用 ls -1 backups/ 查看可用备份。" >&2
  exit 1
fi

DATA_HOST="$(abspath "$(read_env DATA_DIR_HOST ./data)")"
UPLOAD_HOST="$(abspath "$(read_env UPLOAD_DIR_HOST ./uploads)")"
case "$DATA_HOST" in ''|'/') echo "[restore] ❌ DATA_DIR_HOST 解析为 '${DATA_HOST}'，拒绝恢复操作。" >&2; exit 1 ;; esac
case "$UPLOAD_HOST" in ''|'/') echo "[restore] ❌ UPLOAD_DIR_HOST 解析为 '${UPLOAD_HOST}'，拒绝恢复操作。" >&2; exit 1 ;; esac
APP_IMAGE="$(read_env APP_IMAGE ghcr.io/0uzu0/village-population-system)"
ENV_VERSION="$(read_env VERSION latest)"
ENV_VERSION="${ENV_VERSION#v}"
ENV_VERSION="${ENV_VERSION:-latest}"

# 确认镜像（先用 vp-app 正在使用的镜像；没有则按 .env 版本）
IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' vp-app 2>/dev/null || true)"
if [ -z "$IMAGE_REF" ] || ! docker image inspect "$IMAGE_REF" >/dev/null 2>&1; then
  IMAGE_REF="${APP_IMAGE}:${ENV_VERSION}"
fi
if ! docker image inspect "$IMAGE_REF" >/dev/null 2>&1; then
  echo "[restore] 本地缺少镜像 ${IMAGE_REF}，尝试拉取（用于 db-verify 校验）..."
  if ! VERSION="$ENV_VERSION" docker compose pull; then
    echo "[restore] ❌ 镜像 ${IMAGE_REF} 不在本地且拉取失败；无法运行 db-verify 校验，已中止（未改动任何数据）。" >&2
    exit 1
  fi
fi

echo "[restore] 1/7 校验备份目录：${BACKUP_SRC}"
for f in village.db SHA256SUMS; do
  if [ ! -f "${BACKUP_SRC}/${f}" ]; then
    echo "[restore] ❌ 备份目录缺少 ${f}：${BACKUP_SRC}" >&2
    echo "[restore] 请确认参数是 backup.sh 生成的 <时间戳>/ 完整备份目录。" >&2
    exit 1
  fi
done
if [ ! -f "${BACKUP_SRC}/manifest.txt" ]; then
  echo "[restore] ⚠️ 备份目录缺少 manifest.txt（可能不是 backup.sh 生成的完整备份），继续前请确认。"
fi
if ! grep -qE '[[:space:]]village\.db$' "${BACKUP_SRC}/SHA256SUMS"; then
  echo "[restore] ❌ SHA256SUMS 中没有 village.db 条目，备份不完整或清单被改动。" >&2
  exit 1
fi
echo "[restore]   校验 SHA256SUMS ..."
if ! verify_backup_checksums "$BACKUP_SRC"; then
  echo "[restore] ❌ 备份文件 SHA256 校验失败（文件损坏或被改动），已中止（未改动任何数据）。" >&2
  exit 1
fi

UPLOADS_ARCHIVE="${BACKUP_SRC}/uploads.tar.gz"
if [ -f "$UPLOADS_ARCHIVE" ]; then
  echo "[restore]   检查附件包 uploads.tar.gz ..."
  if ! tar -tzf "$UPLOADS_ARCHIVE" >/dev/null 2>&1; then
    echo "[restore] ❌ uploads.tar.gz 无法读取/已损坏，已中止（未改动任何数据）。" >&2
    exit 1
  fi
fi

echo "[restore] 2/7 校验备份库（db-verify.mjs，使用镜像 ${IMAGE_REF}）..."
VERIFY_RAW="$(mktemp 2>/dev/null || echo "${TMPDIR:-/tmp}/vp-restore-verify.$$")"
if ! docker run --rm --user "$(id -u):$(id -g)" \
  -v "${BACKUP_SRC}:/app/backups/restore-source:ro" \
  --entrypoint node "$IMAGE_REF" /app/scripts/db-verify.mjs /app/backups/restore-source/village.db \
  >"$VERIFY_RAW" 2>&1; then
  echo "[restore] db-verify 输出：" >&2
  cat "$VERIFY_RAW" >&2 || true
  rm -f "$VERIFY_RAW" 2>/dev/null || true
  echo "[restore] ❌ 备份库校验失败（完整性/关键表/迁移记录检查未通过），已中止（未改动任何数据）。" >&2
  echo "[restore] 请换一个更早的完整备份（ls -1 backups/），或先人工排查该备份。" >&2
  exit 1
fi
rm -f "$VERIFY_RAW" 2>/dev/null || true
echo "[restore]   db-verify 通过（integrity_check=ok、quick_check=ok、关键表齐全）。"

# ---------- 展示将要执行的操作并确认 ----------
RUNNING_IMAGE="$(docker inspect --format '{{.Config.Image}}' vp-app 2>/dev/null || true)"
TS_BAK="$(date +%Y%m%d-%H%M%S)"
if [ -e "${DATA_HOST}/village.db.bak-${TS_BAK}" ] || [ -e "${UPLOAD_HOST}.bak-${TS_BAK}" ]; then
  TS_BAK="${TS_BAK}-$$"
fi
DB_BAK="${DATA_HOST}/village.db.bak-${TS_BAK}"
UPLOADS_BAK="${UPLOAD_HOST}.bak-${TS_BAK}"

echo
echo "[restore] 即将恢复以下备份："
echo "  备份目录    : ${BACKUP_SRC}"
if [ -f "${BACKUP_SRC}/manifest.txt" ]; then
  grep -E '^(备份时间|时间戳|应用镜像):' "${BACKUP_SRC}/manifest.txt" | sed 's/^/  /' || true
fi
echo "  当前运行镜像: ${RUNNING_IMAGE:-（无 vp-app 容器）}"
echo "  恢复数据库  : ${DATA_HOST}/village.db"
echo "                当前库先另存为 ${DB_BAK}（并清理 village.db-wal / village.db-shm）"
if [ -f "$UPLOADS_ARCHIVE" ]; then
  echo "  恢复附件    : ${UPLOAD_HOST}（当前目录若存在，先改名为 ${UPLOADS_BAK}）"
else
  echo "  恢复附件    : 备份中无 uploads.tar.gz —— 不会改动现有上传目录 ${UPLOAD_HOST}（⚠️ 数据库与附件将不同步）"
fi
echo "  恢复后      : docker compose up -d 并执行健康检查"
echo

if [ "$ASSUME_YES" -ne 1 ]; then
  if ! read -r -p "[restore] 确认继续？输入 yes 继续（其他任意输入取消）: " ANSWER; then
    echo
    echo "[restore] 已取消（非交互环境请加 --yes 参数）。"
    exit 0
  fi
  if [ "$ANSWER" != "yes" ]; then
    echo "[restore] 已取消。"
    exit 0
  fi
else
  echo "[restore] 已通过 --yes 跳过确认。"
fi

# ---------- 失败提示/回退指引 ----------
fail_restore() {
  echo "[restore] ❌ $1" >&2
  echo "[restore] 当前状态与回退指引（恢复到本次恢复操作之前的数据）：" >&2
  if [ -f "$DB_BAK" ]; then
    echo "[restore]   原数据库已另存为: ${DB_BAK}" >&2
  else
    echo "[restore]   恢复前没有找到现有数据库（${DATA_HOST}/village.db 不存在），无可回退的旧库。" >&2
  fi
  if [ -d "$UPLOADS_BAK" ]; then
    echo "[restore]   原上传目录已另存为: ${UPLOADS_BAK}" >&2
  fi
  echo "[restore]   回退命令：" >&2
  echo "[restore]     cd \"${DEPLOY_DIR}\" && docker compose stop" >&2
  if [ -f "$DB_BAK" ]; then
    echo "[restore]     rm -f \"${DATA_HOST}/village.db-wal\" \"${DATA_HOST}/village.db-shm\" && cp \"${DB_BAK}\" \"${DATA_HOST}/village.db\"" >&2
  fi
  if [ -d "$UPLOADS_BAK" ]; then
    echo "[restore]     rm -rf \"${UPLOAD_HOST}\" && mv \"${UPLOADS_BAK}\" \"${UPLOAD_HOST}\"" >&2
  fi
  echo "[restore]     docker compose up -d && ./scripts/healthcheck.sh" >&2
  echo "[restore]   排查日志：docker compose logs --tail 100 app" >&2
  exit 1
}

echo "[restore] 3/7 停止 vp-app ..."
if ! docker compose stop; then
  fail_restore "停止 vp-app 失败，未改动数据。"
fi

echo "[restore] 4/7 另存当前数据库并清理 -wal/-shm ..."
if ! mkdir -p "$DATA_HOST" 2>/dev/null; then
  fail_restore "无法创建数据目录 ${DATA_HOST}，请检查权限。"
fi
if [ -f "${DATA_HOST}/village.db" ]; then
  # 停容器后若还残留 -wal，先尝试 checkpoint 回主库，避免另存的 .bak 丢掉最近提交
  if [ -f "${DATA_HOST}/village.db-wal" ] && [ -s "${DATA_HOST}/village.db-wal" ]; then
    echo "[restore]   检测到 village.db-wal，尝试先合并进当前库 ..."
    if ! docker run --rm --user 1000:1000 \
      -v "${DATA_HOST}:/app/data" \
      --entrypoint node "$IMAGE_REF" \
      -e "const D=require('better-sqlite3');const db=new D('/app/data/village.db');db.pragma('wal_checkpoint(TRUNCATE)');db.close();" >/dev/null 2>&1; then
      echo "[restore]   ⚠️ WAL 合并失败；为防丢数据，将同时保留 WAL 副本 ${DB_BAK}-wal" >&2
      cp "${DATA_HOST}/village.db-wal" "${DB_BAK}-wal" 2>/dev/null || true
    fi
  fi
  if ! cp "${DATA_HOST}/village.db" "$DB_BAK"; then
    fail_restore "另存当前数据库失败（${DB_BAK}），已中止，尚未改动数据。"
  fi
  echo "[restore]   当前库已另存：${DB_BAK}"
else
  echo "[restore]   未发现现有数据库（${DATA_HOST}/village.db），跳过另存。"
fi
rm -f "${DATA_HOST}/village.db-wal" "${DATA_HOST}/village.db-shm" 2>/dev/null || true

echo "[restore] 5/7 恢复数据库 village.db ..."
if ! cp "${BACKUP_SRC}/village.db" "${DATA_HOST}/village.db.restore.tmp"; then
  rm -f "${DATA_HOST}/village.db.restore.tmp" 2>/dev/null || true
  fail_restore "复制备份数据库到 ${DATA_HOST} 失败（磁盘空间/权限？）。"
fi
if ! mv -f "${DATA_HOST}/village.db.restore.tmp" "${DATA_HOST}/village.db"; then
  rm -f "${DATA_HOST}/village.db.restore.tmp" 2>/dev/null || true
  fail_restore "替换 ${DATA_HOST}/village.db 失败。"
fi
if [ "$(id -u)" = "0" ]; then
  chown 1000:1000 "${DATA_HOST}/village.db" 2>/dev/null || true
  chown 1000:1000 "$DATA_HOST" 2>/dev/null || true
elif [ "$(id -u)" != "1000" ]; then
  echo "[restore]   ⚠️ 当前用户 uid=$(id -u) 不是 root/1000：恢复出的文件属主为当前用户；"
  echo "[restore]      若容器(uid 1000)报权限错误，请执行：sudo chown -R 1000:1000 \"${DATA_HOST}\" \"${UPLOAD_HOST}\""
fi

echo "[restore] 6/7 恢复上传附件 ..."
if [ -f "$UPLOADS_ARCHIVE" ]; then
  if [ -e "$UPLOAD_HOST" ]; then
    if ! mv "$UPLOAD_HOST" "$UPLOADS_BAK"; then
      fail_restore "无法把现有上传目录改名为 ${UPLOADS_BAK}（权限/占用？）。数据库已恢复，附件尚未恢复。"
    fi
    echo "[restore]   原上传目录已另存：${UPLOADS_BAK}"
  fi
  if ! mkdir -p "$UPLOAD_HOST"; then
    fail_restore "无法创建上传目录 ${UPLOAD_HOST}。"
  fi
  if ! tar -xzf "$UPLOADS_ARCHIVE" -C "$UPLOAD_HOST"; then
    # 尽量还原原上传目录，避免「新库 + 空附件」
    rm -rf "${UPLOAD_HOST}"
    if [ -d "$UPLOADS_BAK" ]; then mv "$UPLOADS_BAK" "$UPLOAD_HOST" 2>/dev/null || true; fi
    fail_restore "解压 uploads.tar.gz 到 ${UPLOAD_HOST} 失败（已尝试还原原上传目录）。"
  fi
  if [ "$(id -u)" = "0" ]; then
    chown -R 1000:1000 "$UPLOAD_HOST" 2>/dev/null || true
  fi
  echo "[restore]   附件已恢复：${UPLOAD_HOST}"
else
  echo "[restore]   ⚠️ 备份中没有 uploads.tar.gz：现有上传目录 ${UPLOAD_HOST} 保持不变（数据库与附件可能不同步）。"
fi

echo "[restore] 7/7 启动 vp-app 并等待健康检查..."
if ! docker compose up -d; then
  fail_restore "docker compose up -d 启动失败。"
fi
WAIT_SECONDS="$(read_env UPDATE_WAIT_SECONDS 120)"
if ! "$SCRIPT_DIR/healthcheck.sh" "$WAIT_SECONDS"; then
  fail_restore "恢复后健康检查未通过（数据已恢复，但服务未就绪）。"
fi

docker inspect vp-app --format '[restore] vp-app 创建于 {{.Created}}  镜像 {{.Config.Image}}  状态 {{.State.Status}}' 2>/dev/null || true

echo "[restore] ✅ 恢复完成：数据来自 ${BACKUP_SRC}"
if [ -f "$DB_BAK" ]; then
  echo "[restore]    恢复前的数据库已另存：${DB_BAK}"
fi
if [ -d "$UPLOADS_BAK" ]; then
  echo "[restore]    恢复前的上传目录已另存：${UPLOADS_BAK}"
fi
if [ ! -f "$UPLOADS_ARCHIVE" ]; then
  echo "[restore]    ⚠️ 本次备份没有附件包，现有上传目录未改动；请人工核对照片与记录是否对应。"
fi
echo "[restore] 后续：登录核对总人口、家庭数、标签与统计，并抽查附件能否打开；确认无误后请将旧 .bak-${TS_BAK} 移出磁盘或归档。"
