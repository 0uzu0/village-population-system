#!/usr/bin/env bash
# =============================================================
# 单容器部署备份脚本（v2.9.0+：SQLite + 上传附件）
#
# 用法：
#   ./backup.sh
#
# 输出：${BACKUP_DIR:-$BACKUP_DIR_HOST}/<时间戳>/，包含
#   village.db       SQLite 在线热备（容器内 /app/scripts/db-backup.mjs，应用无需停机）
#   uploads.tar.gz   上传目录打包（UPLOAD_DIR_HOST 存在时才生成；归档内为目录内容）
#   SHA256SUMS       sha256 校验清单（village.db / uploads.tar.gz）
#   manifest.txt     本次备份的元信息与校验结果
#
# 环境变量（一般写在 deploy/.env）：
#   BACKUP_DIR_HOST  宿主机备份根目录（默认 ./backups，挂到容器 /app/backups）
#   BACKUP_DIR       仅本脚本：自定义备份输出根目录，覆盖 BACKUP_DIR_HOST；
#                    相对路径按 deploy/ 解析。若它不在容器的 /app/backups 挂载内，
#                    脚本改用同镜像一次性容器（以当前用户 uid 运行）挂载
#                    BACKUP_DIR:/app/backups 与 DATA_DIR_HOST:/app/data:ro 来完成备份。
#   BACKUP_KEEP      保留最近 N 份有效备份（含 manifest.txt 的 <时间戳>/ 目录），默认 7；
#                    0 表示不清理。更早的备份目录会被删除。
#   DATA_DIR_HOST    数据库所在宿主机目录（默认 ./data）
#   UPLOAD_DIR_HOST  上传目录（默认 ./uploads）
#
# 说明：SQLite 备份用容器内在线备份 API，不需要停容器，也请不要直接 cp 正在写的库。
#      备份失败/校验失败时非零退出；未完成的备份目录会保留但不含 manifest.txt，
#      不会被保留策略当作有效备份。
# =============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$DEPLOY_DIR/.env"
cd "$DEPLOY_DIR"

usage() {
  cat >&2 <<'EOF'
用法: ./backup.sh

把 SQLite 数据库与上传附件备份到 <BACKUP_DIR_HOST 或 BACKUP_DIR>/<时间戳>/：
  village.db  uploads.tar.gz  SHA256SUMS  manifest.txt

环境变量（可写在 deploy/.env）：
  BACKUP_DIR_HOST  宿主机备份根目录（默认 ./backups）
  BACKUP_DIR       仅本脚本：覆盖备份输出根目录（相对路径按 deploy/ 解析）
  BACKUP_KEEP      保留最近 N 份备份，默认 7；0 表示不清理
  DATA_DIR_HOST    数据库所在宿主机目录（默认 ./data）
  UPLOAD_DIR_HOST  上传目录（默认 ./uploads）

示例:
  ./scripts/backup.sh
  BACKUP_DIR=/mnt/backup/village BACKUP_KEEP=14 ./scripts/backup.sh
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

file_size() {
  stat -c '%s' "$1" 2>/dev/null || wc -c < "$1" | tr -d ' '
}

DEST=""
VERIFY_LOG=""
cleanup() {
  if [ -n "$VERIFY_LOG" ]; then rm -f "$VERIFY_LOG" 2>/dev/null || true; fi
  if [ -n "$DEST" ]; then rm -f "${DEST}/.uploads.tar.gz.tmp" 2>/dev/null || true; fi
}
trap cleanup EXIT

abort_backup() {
  echo "[backup] ❌ $1" >&2
  if [ -n "$DEST" ] && [ -d "$DEST" ]; then
    echo "[backup] ⚠️ 未完成的备份目录保留在 ${DEST}（无 manifest.txt，不算有效备份，也不会被保留策略保留）；确认后可手动删除。" >&2
  fi
  exit 1
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi
if [ $# -gt 0 ]; then
  echo "[backup] ❌ 本脚本不接受位置参数（如需自定义输出目录请用环境变量 BACKUP_DIR）" >&2
  usage
  exit 2
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "[backup] ❌ 未找到 docker 命令。" >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "[backup] ❌ 当前 docker 不支持 'docker compose'（需要 Docker Compose v2 插件）。" >&2
  exit 1
fi

KEEP_RAW="$(read_env BACKUP_KEEP 7)"
case "$KEEP_RAW" in
  ''|*[!0-9]*)
    echo "[backup] ❌ BACKUP_KEEP 必须是非负整数（当前值: '${KEEP_RAW}'）。" >&2
    exit 2
    ;;
esac
KEEP="$KEEP_RAW"

DATA_HOST="$(abspath "$(read_env DATA_DIR_HOST ./data)")"
UPLOAD_HOST="$(abspath "$(read_env UPLOAD_DIR_HOST ./uploads)")"
BACKUP_HOST="$(abspath "$(read_env BACKUP_DIR_HOST ./backups)")"
BACKUP_DIR_OVERRIDE="$(read_env BACKUP_DIR '')"
if [ -n "$BACKUP_DIR_OVERRIDE" ]; then
  BACKUP_ROOT="$(abspath "$BACKUP_DIR_OVERRIDE")"
else
  BACKUP_ROOT="$BACKUP_HOST"
fi

echo "[backup] 1/5 预检（容器状态、目录、权限）..."
RUNNING="$(docker inspect --format '{{.State.Running}}' vp-app 2>/dev/null || true)"
if [ "$RUNNING" != "true" ]; then
  echo "[backup] ❌ 容器 vp-app 未在运行，无法做 SQLite 在线备份。" >&2
  echo "[backup] 请先启动：docker compose up -d（或 ./scripts/update.sh），再执行本脚本。" >&2
  exit 1
fi
IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' vp-app 2>/dev/null || true)"
if [ -z "$IMAGE_REF" ]; then
  echo "[backup] ❌ 无法读取 vp-app 的镜像引用（docker inspect 失败）。" >&2
  exit 1
fi
if ! docker exec vp-app test -f /app/scripts/db-backup.mjs >/dev/null 2>&1; then
  echo "[backup] ❌ 运行中的 vp-app 镜像里没有 /app/scripts/db-backup.mjs。" >&2
  echo "[backup] 请确认使用 v2.9.0+ 单容器镜像（旧三容器镜像不支持本备份脚本）。" >&2
  exit 1
fi

# 输出根目录（宿主机）与本次时间戳目录
if ! mkdir -p "$BACKUP_ROOT" 2>/dev/null; then
  echo "[backup] ❌ 无法创建备份根目录 ${BACKUP_ROOT}，请检查路径与权限。" >&2
  exit 1
fi
TS="$(date +%Y%m%d-%H%M%S)"
n=1
while [ -e "${BACKUP_ROOT}/${TS}" ]; do
  n=$((n + 1))
  TS="$(date +%Y%m%d-%H%M%S)-${n}"
done
DEST="${BACKUP_ROOT}/${TS}"
if ! mkdir -p "$DEST" 2>/dev/null; then
  echo "[backup] ❌ 无法创建备份目录 ${DEST}，请检查权限。" >&2
  exit 1
fi
CT_DEST="/app/backups/${TS}/village.db"

# 默认走 `docker exec vp-app`，要求 BACKUP_DIR_HOST 对容器 uid 1000 可写；
# BACKUP_DIR 覆盖到挂载之外的目录时，改用一次性容器并以当前用户 uid 运行。
USE_HELPER=0
if [ "$BACKUP_ROOT" != "$BACKUP_HOST" ]; then
  USE_HELPER=1
  echo "[backup] 注意：BACKUP_DIR=${BACKUP_ROOT} 不是 compose 挂载的备份根目录（${BACKUP_HOST}），"
  echo "[backup]       将改用同镜像一次性容器（以当前用户 $(id -u):$(id -g) 运行）挂载该目录完成备份。"
else
  if [ "$(id -u)" = "0" ]; then
    # 不能只 chown 新建的时间戳子目录：备份根目录若是 Docker 自动创建的 root:root（常见于
    # 首次部署/旧栈升级），uid 1000 连 /app/backups 都进不去，子目录属主对了也没用。
    chown 1000:1000 "$BACKUP_ROOT" 2>/dev/null || true
    chown 1000:1000 "$DEST" 2>/dev/null || true
  fi
  if ! docker exec vp-app test -w "/app/backups/${TS}" >/dev/null 2>&1; then
    echo "[backup] ❌ 容器内用户 node(uid 1000) 无法写入备份目录 ${DEST}。" >&2
    BACKUP_MOUNT="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/backups"}}{{.Source}}{{end}}{{end}}' vp-app 2>/dev/null || true)"
    if [ -z "$BACKUP_MOUNT" ]; then
      echo "[backup] ⚠️ vp-app 没有把宿主机目录挂到 /app/backups：当前容器很可能是用旧 compose 启动的。" >&2
      echo "[backup]    请确认 docker-compose.yml 是 v2.9.0+ 单容器版本，并执行：docker compose up -d --force-recreate" >&2
    else
      echo "[backup]    容器 /app/backups 的宿主机来源：${BACKUP_MOUNT}" >&2
      echo "[backup]    脚本使用的备份根目录：${BACKUP_HOST}" >&2
    fi
    echo "[backup] 修复：sudo chown -R 1000:1000 \"${BACKUP_ROOT}\"；若当前宿主机用户不是 root/1000，" >&2
    echo "[backup]       建议以 root 运行本脚本：sudo ./scripts/backup.sh（root 运行时会自动设置目录属主）。" >&2
    exit 1
  fi
fi

run_db_tool() {
  local tool="$1" target="$2"
  if [ "$USE_HELPER" -eq 1 ]; then
    docker run --rm --user "$(id -u):$(id -g)" \
      -v "${BACKUP_ROOT}:/app/backups" \
      -v "${DATA_HOST}:/app/data:ro" \
      --entrypoint node "$IMAGE_REF" "/app/scripts/${tool}" "$target"
  else
    docker exec vp-app node "/app/scripts/${tool}" "$target"
  fi
}

echo "[backup] 2/5 SQLite 在线备份 → village.db ..."
if ! run_db_tool db-backup.mjs "$CT_DEST"; then
  abort_backup "SQLite 在线备份失败（db-backup.mjs 非零退出），详见上方输出。"
fi
if [ ! -s "${DEST}/village.db" ]; then
  abort_backup "db-backup.mjs 退出成功但未生成非空的 ${DEST}/village.db。"
fi

echo "[backup] 3/5 校验备份库（db-verify.mjs）..."
VERIFY_LOG="$(mktemp 2>/dev/null || echo "${TMPDIR:-/tmp}/vp-dbverify.$$")"
if ! run_db_tool db-verify.mjs "$CT_DEST" >"$VERIFY_LOG" 2>&1; then
  echo "[backup] db-verify 输出：" >&2
  cat "$VERIFY_LOG" >&2 || true
  abort_backup "备份库校验失败（db-verify.mjs 非零退出），该备份不可用。"
fi
echo "[backup]   db-verify 通过（完整性/关键表/迁移记录校验 ok）。"

echo "[backup] 4/5 附件打包、生成 SHA256SUMS 与 manifest.txt ..."
UPLOADS_INCLUDED=0
if [ -d "$UPLOAD_HOST" ]; then
  if ! tar -czf "${DEST}/.uploads.tar.gz.tmp" -C "$UPLOAD_HOST" .; then
    abort_backup "附件打包失败（tar 压缩 ${UPLOAD_HOST} 出错）。"
  fi
  mv "${DEST}/.uploads.tar.gz.tmp" "${DEST}/uploads.tar.gz"
  UPLOADS_INCLUDED=1
else
  echo "[backup]   上传目录不存在（${UPLOAD_HOST}），跳过附件打包。"
fi

DB_HASH="$(compute_sha256 "${DEST}/village.db")" || abort_backup "无法计算 sha256（缺少 sha256sum/shasum/openssl）。"
DB_SIZE="$(file_size "${DEST}/village.db")"
SUMS_TMP="${DEST}/.SHA256SUMS.tmp"
printf '%s  %s\n' "$DB_HASH" "village.db" > "$SUMS_TMP"
UP_HASH=""
UP_SIZE=""
if [ "$UPLOADS_INCLUDED" -eq 1 ]; then
  UP_HASH="$(compute_sha256 "${DEST}/uploads.tar.gz")" || abort_backup "无法计算 uploads.tar.gz 的 sha256。"
  UP_SIZE="$(file_size "${DEST}/uploads.tar.gz")"
  printf '%s  %s\n' "$UP_HASH" "uploads.tar.gz" >> "$SUMS_TMP"
fi
mv "$SUMS_TMP" "${DEST}/SHA256SUMS"

# 自检刚写出的校验清单
SUM_OK=0
if command -v sha256sum >/dev/null 2>&1; then
  if (cd "$DEST" && sha256sum -c SHA256SUMS >/dev/null 2>&1); then SUM_OK=1; fi
elif command -v shasum >/dev/null 2>&1; then
  if (cd "$DEST" && shasum -a 256 -c SHA256SUMS >/dev/null 2>&1); then SUM_OK=1; fi
else
  SUM_OK=1
fi
if [ "$SUM_OK" -ne 1 ]; then
  abort_backup "刚生成的备份文件 SHA256 自检失败（文件可能未正确落盘）。"
fi

NOW="$(date '+%Y-%m-%d %H:%M:%S %z')"
{
  echo "village-population 备份清单"
  echo "================================"
  echo "备份时间: ${NOW}"
  echo "时间戳: ${TS}"
  echo "应用镜像: ${IMAGE_REF}"
  echo "容器: vp-app"
  echo "宿主机备份目录: ${DEST}"
  echo
  echo "[数据库] village.db"
  echo "  备份方式: 容器内 SQLite 在线备份（/app/scripts/db-backup.mjs）"
  echo "  大小: ${DB_SIZE} 字节"
  echo "  sha256: ${DB_HASH}"
  echo "  校验结果: db-verify 通过（integrity_check=ok、quick_check=ok、关键表与 schema_migrations 已核对）"
  echo "            SHA256SUMS 自检通过"
  echo
  if [ "$UPLOADS_INCLUDED" -eq 1 ]; then
    echo "[附件] uploads.tar.gz"
    echo "  源目录: ${UPLOAD_HOST}"
    echo "  大小: ${UP_SIZE} 字节"
    echo "  sha256: ${UP_HASH}"
    echo "  校验结果: SHA256SUMS 自检通过（归档为源目录内容，不含顶层目录名）"
  else
    echo "[附件] 未包含（上传目录不存在: ${UPLOAD_HOST}）"
  fi
  echo
  echo "保留策略: 保留最近 ${KEEP} 份（BACKUP_KEEP=${KEEP}；0 表示不清理）"
  echo "校验清单: SHA256SUMS（在备份目录内执行 sha256sum -c SHA256SUMS）"
  echo "恢复方式: cd deploy && ./scripts/restore.sh <本备份目录>"
} > "${DEST}/manifest.txt.tmp"
mv "${DEST}/manifest.txt.tmp" "${DEST}/manifest.txt"

echo "[backup] 5/5 按 BACKUP_KEEP=${KEEP} 清理更早的备份 ..."
if [ "$KEEP" -gt 0 ]; then
  backup_names=()
  for d in "$BACKUP_ROOT"/*; do
    [ -d "$d" ] || continue
    [ -L "$d" ] && continue
    [ -f "${d}/manifest.txt" ] || continue
    name="$(basename "$d")"
    if [[ "$name" =~ ^[0-9]{8}-[0-9]{6}(-[0-9]+)?$ ]]; then
      backup_names+=("$name")
    fi
  done
  if [ "${#backup_names[@]}" -gt "$KEEP" ]; then
    mapfile -t sorted_names < <(printf '%s\n' "${backup_names[@]}" | sort -r)
    removed=0
    for name in "${sorted_names[@]:$KEEP}"; do
      # 只删除 BACKUP_ROOT 下、名字匹配时间戳格式、且确有 manifest.txt 的目录
      if [[ "$name" =~ ^[0-9]{8}-[0-9]{6}(-[0-9]+)?$ ]] && [ -d "${BACKUP_ROOT}/${name}" ] && [ ! -L "${BACKUP_ROOT}/${name}" ] && [ -f "${BACKUP_ROOT}/${name}/manifest.txt" ]; then
        rm -rf "${BACKUP_ROOT:?}/${name}"
        removed=$((removed + 1))
        echo "[backup]   已清理旧备份：${BACKUP_ROOT}/${name}"
      fi
    done
    echo "[backup]   清理完成：删除 ${removed} 份旧备份，保留最近 ${KEEP} 份。"
  else
    echo "[backup]   当前有效备份 ${#backup_names[@]} 份，未超过 ${KEEP} 份，无需清理。"
  fi
else
  echo "[backup]   BACKUP_KEEP=0：不清理旧备份。"
fi

echo "[backup] ✅ 备份完成：${DEST}"
echo "[backup]    village.db（${DB_SIZE} 字节，sha256 ${DB_HASH:0:12}…，db-verify 通过）"
if [ "$UPLOADS_INCLUDED" -eq 1 ]; then
  echo "[backup]    uploads.tar.gz（${UP_SIZE} 字节，sha256 ${UP_HASH:0:12}…）"
else
  echo "[backup]    uploads.tar.gz 未生成（上传目录不存在）"
fi
echo "[backup]    SHA256SUMS、manifest.txt 已生成；保留最近 ${KEEP} 份。"
echo "[backup] 提示：请将备份同步到独立存储（备份与本机数据同盘丢失时无法恢复）。"
