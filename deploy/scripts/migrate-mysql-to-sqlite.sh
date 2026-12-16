#!/usr/bin/env bash
# =============================================================
# 旧栈 MySQL → 新 SQLite 一次性数据迁移脚本（仅 2.8.x → 2.9.0 跨架构升级时使用）
#
# 用法：
#   ./migrate-mysql-to-sqlite.sh [选项]
#
# 选项：
#   --old-env FILE          旧 .env 路径（旧 deploy 目录的 .env，含 MYSQL_USER/MYSQL_PASSWORD/MYSQL_DATABASE；
#                           旧 .env 已被新 .env 覆盖时用它指定。也可用环境变量 OLD_ENV_FILE）
#   --network NET           一次性容器接入的网络（默认自动探测旧 MySQL 容器所在网络；也可用 MYSQL_NETWORK 覆盖）
#   --mysql-container NAME  旧 MySQL 容器名（默认 vp-mysql；也可用 MYSQL_CONTAINER 覆盖）
#   --mysql-host HOST       旧 MySQL 主机名（默认按旧容器在网络内的别名/容器名自动选 mysql；也可用 MYSQL_HOST 覆盖）
#   --port PORT             旧 MySQL 端口（默认 3306；也可用 MYSQL_PORT 覆盖）
#   --force                 目标 SQLite 已有业务数据时确认覆盖（等价于 FORCE=1；脚本会先自动备份现有库）
#   -h, --help              显示本帮助
#
# 凭据与旧 .env 的读取顺序（MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE 每个键独立生效）：
#   1) 环境变量 MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE（旧 .env 已被覆盖时用这种方式传入）
#   2) 旧 .env 文件（--old-env / OLD_ENV_FILE 指定；否则 deploy/.env（若仍含 MYSQL_* 行）；
#      否则 deploy/.env.old）
#   3) 默认值：MYSQL_USER=village、MYSQL_DATABASE=village_population（MYSQL_PASSWORD 无默认值，缺失即报错）
#   新 deploy/.env 不再包含 MySQL 配置，旧 MYSQL_* 仅本次迁移读取参考，无需也不应写回新 .env。
#
# 前提：
#   - 旧栈容器仍在运行（至少旧 MySQL 容器，默认 vp-mysql）；旧 compose 项目名/网络保持
#     village-population（旧 MySQL 接入 village-population_internal 等网络，脚本会自动探测，可用
#     --network / MYSQL_NETWORK 覆盖）。
#   - 新栈 vp-app 已启动（或允许脚本在迁移成功后 docker compose up -d 启动），新镜像为 v2.9.0+。
#   - 确认在升级窗口内没有用户操作；迁移完成后先核对数据，再清理旧 vp-mysql 容器 / mysql_data 卷 / 旧 .env。
#
# 流程：
#   1) 预检：docker/compose、旧 MySQL 容器运行、网络、凭据、新镜像
#   2) 若目标 SQLite 已存在且非空：先用 db-backup.mjs 在线备份到
#      <BACKUP_DIR_HOST 或 BACKUP_DIR>/pre-migration-<时间戳>/village.db，并用 db-verify 校验
#      （备份或校验失败则中止，不迁移）
#   3) 同镜像一次性容器（--network 旧库网络）执行 /app/scripts/mysql-to-sqlite.mjs：
#      先用新代码迁移器建表（目标库已有 schema_migrations 则跳过），再整表导入（单事务，逐表计数）。
#      目标库已有业务数据时默认拒绝；确认覆盖需 FORCE=1 / --force（脚本已先自动备份现有库）。
#   4) 成功后：确保 vp-app 运行 → db-verify 校验目标库 → healthcheck.sh 健康检查（最长等待 UPDATE_WAIT_SECONDS）
#   5) 打印数据核对与清理旧栈的提醒
#
# 说明：本脚本不删除旧容器/旧卷/旧 .env，也不改动上传目录（附件沿用 UPLOAD_DIR_HOST）。
#       一次性容器的连接信息通过临时 --env-file 传入（不把密码放进命令行参数），退出即删除。
#       db-verify / db-backup 与迁移脚本都在新镜像的 /app/scripts/ 下（见 backend/scripts/）。
# =============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$DEPLOY_DIR/.env"
ORIG_PWD="$(pwd)"
cd "$DEPLOY_DIR"

usage() {
  cat >&2 <<'EOF'
用法: ./migrate-mysql-to-sqlite.sh [选项]

把旧栈 MySQL（2.8.x，vp-mysql 容器）里的数据一次性导入新 SQLite（/app/data/village.db）。

选项:
  --old-env FILE          旧 .env 路径（含 MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE）；
                          旧 deploy/.env 已被新 .env 覆盖时用来指定旧文件（也支持 OLD_ENV_FILE）
  --network NET           一次性容器接入的网络（默认自动探测旧 MySQL 容器所在网络；也支持 MYSQL_NETWORK）
  --mysql-container NAME  旧 MySQL 容器名（默认 vp-mysql；也支持 MYSQL_CONTAINER）
  --mysql-host HOST       旧 MySQL 主机（默认按网络内别名/容器名自动选 mysql；也支持 MYSQL_HOST）
  --port PORT             旧 MySQL 端口（默认 3306；也支持 MYSQL_PORT）
  --force                 目标库已有业务数据时确认覆盖（等价于 FORCE=1；脚本会先备份现有库）
  -h, --help              显示本帮助

环境变量（覆盖/补充旧 .env）:
  MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE  旧库凭据；优先级高于旧 .env 文件
  OLD_ENV_FILE / MYSQL_NETWORK / MYSQL_CONTAINER / MYSQL_HOST / MYSQL_PORT / FORCE  含义同对应选项

旧 .env 的读取顺序:
  1) --old-env / OLD_ENV_FILE 指定（必须存在）
  2) deploy/.env（仅当其中仍有 MYSQL_* 配置，即旧 .env 尚未被覆盖）
  3) deploy/.env.old
  4) 都没有则只使用环境变量与默认值（MYSQL_PASSWORD 必填）

示例:
  ./scripts/migrate-mysql-to-sqlite.sh
  ./scripts/migrate-mysql-to-sqlite.sh --old-env /backup/old-deploy/.env
  MYSQL_USER=village MYSQL_PASSWORD='旧密码' MYSQL_DATABASE=village_population ./scripts/migrate-mysql-to-sqlite.sh
  FORCE=1 ./scripts/migrate-mysql-to-sqlite.sh        # 目标库已有业务数据时确认覆盖（会先备份）

注意:
  - 前提：旧 vp-mysql 容器仍在运行；新镜像为 v2.9.0+；迁移窗口内不要让用户操作。
  - 目标库已有业务数据时默认拒绝；必须先备份，确认覆盖用 FORCE=1 或 --force 重跑（脚本会自动先备份）。
  - 迁移完成后先核对数据（总人口、家庭、流动人口、各标签人数、抽查详情/变更记录、附件），
    确认无误前不要清理旧 vp-mysql 容器、mysql_data 卷与旧 .env / 旧备份。
  - 本脚本不删除旧容器/旧卷；普通版本升级（2.9.x → 2.9.y）不要运行本脚本。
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

# 从指定旧 .env 文件读取一个键（不读环境变量；返回值可能为空）
read_from_env_file() {
  local file="$1" key="$2" line val=""
  [ -n "$file" ] && [ -f "$file" ] || { printf ''; return 0; }
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file" 2>/dev/null | tail -n1 || true)"
  [ -n "$line" ] || { printf ''; return 0; }
  val="${line#*=}"
  val="${val%$'\r'}"
  case "$val" in
    \"*\") val="${val#\"}"; val="${val%\"}" ;;
    \'*\') val="${val#\'}"; val="${val%\'}" ;;
  esac
  printf '%s' "$val"
}

# 旧 .env 来源解析结果：OLD_ENV_SRC 文件路径（空=无），OLD_ENV_DESC 说明
OLD_ENV_SRC=""
resolve_old_env() {
  if [ -n "$OLD_ENV_OPT" ]; then
    local p="$OLD_ENV_OPT"
    if [ ! -f "$p" ] && [ "${p#/}" = "$p" ]; then
      if [ -f "${ORIG_PWD}/${p}" ]; then p="${ORIG_PWD}/${p}"; fi
    fi
    if [ ! -f "$p" ]; then
      echo "[migrate] ❌ 指定的旧 .env 不存在：${OLD_ENV_OPT}" >&2
      echo "[migrate] 请用 --old-env 传入旧 deploy 目录的 .env 完整路径（或先检查路径/权限）。" >&2
      exit 2
    fi
    OLD_ENV_SRC="$p"
    OLD_ENV_DESC="--old-env/OLD_ENV_FILE 指定的 ${p}"
  elif [ -f "$ENV_FILE" ] && grep -qE '^[[:space:]]*(export[[:space:]]+)?MYSQL_' "$ENV_FILE" 2>/dev/null; then
    OLD_ENV_SRC="$ENV_FILE"
    OLD_ENV_DESC="${ENV_FILE}（旧 .env 尚未被覆盖，仍含 MYSQL_* 配置）"
  elif [ -f "${DEPLOY_DIR}/.env.old" ]; then
    OLD_ENV_SRC="${DEPLOY_DIR}/.env.old"
    OLD_ENV_DESC="${DEPLOY_DIR}/.env.old（自动识别）"
  else
    OLD_ENV_SRC=""
    OLD_ENV_DESC="未找到旧 .env（无 --old-env、deploy/.env 无 MYSQL_*、无 deploy/.env.old）；仅用环境变量/默认值"
  fi
}

# 旧库凭据：环境变量（非空）→ 旧 .env 文件 → 默认值
resolve_cred() {
  local key="$1" def="${2:-}" val=""
  val="$(printenv "$key" 2>/dev/null || true)"
  if [ -n "$val" ]; then printf '%s' "$val"; return 0; fi
  val="$(read_from_env_file "$OLD_ENV_SRC" "$key")"
  if [ -n "$val" ]; then printf '%s' "$val"; return 0; fi
  printf '%s' "$def"
}

# ---------- 参数 ----------
OLD_ENV_OPT="${OLD_ENV_FILE:-}"
NETWORK_OPT="${MYSQL_NETWORK:-}"
CONTAINER_OPT="${MYSQL_CONTAINER:-vp-mysql}"
HOST_OPT="${MYSQL_HOST:-}"
PORT_OPT="${MYSQL_PORT:-3306}"
FORCE_FLAG=0

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --force) FORCE_FLAG=1; shift ;;
    --old-env)
      if [ $# -lt 2 ]; then echo "[migrate] ❌ --old-env 缺少参数" >&2; usage; exit 2; fi
      OLD_ENV_OPT="$2"; shift 2
      ;;
    --old-env=*) OLD_ENV_OPT="${1#*=}"; shift ;;
    --network)
      if [ $# -lt 2 ]; then echo "[migrate] ❌ --network 缺少参数" >&2; usage; exit 2; fi
      NETWORK_OPT="$2"; shift 2
      ;;
    --network=*) NETWORK_OPT="${1#*=}"; shift ;;
    --mysql-container)
      if [ $# -lt 2 ]; then echo "[migrate] ❌ --mysql-container 缺少参数" >&2; usage; exit 2; fi
      CONTAINER_OPT="$2"; shift 2
      ;;
    --mysql-container=*) CONTAINER_OPT="${1#*=}"; shift ;;
    --mysql-host)
      if [ $# -lt 2 ]; then echo "[migrate] ❌ --mysql-host 缺少参数" >&2; usage; exit 2; fi
      HOST_OPT="$2"; shift 2
      ;;
    --mysql-host=*) HOST_OPT="${1#*=}"; shift ;;
    --port)
      if [ $# -lt 2 ]; then echo "[migrate] ❌ --port 缺少参数" >&2; usage; exit 2; fi
      PORT_OPT="$2"; shift 2
      ;;
    --port=*) PORT_OPT="${1#*=}"; shift ;;
    --) shift; break ;;
    -*) echo "[migrate] ❌ 未知参数：$1" >&2; usage; exit 2 ;;
    *) echo "[migrate] ❌ 本脚本不接受位置参数：$1" >&2; usage; exit 2 ;;
  esac
done
if [ $# -gt 0 ]; then
  echo "[migrate] ❌ 本脚本不接受位置参数：$1" >&2
  usage
  exit 2
fi

case "$PORT_OPT" in
  ''|*[!0-9]*) echo "[migrate] ❌ 端口必须为整数（当前值: '${PORT_OPT}'）。" >&2; exit 2 ;;
esac
if [ "$PORT_OPT" -lt 1 ] || [ "$PORT_OPT" -gt 65535 ]; then
  echo "[migrate] ❌ 端口超出范围 1-65535（当前值: ${PORT_OPT}）。" >&2
  exit 2
fi
if [ -z "$CONTAINER_OPT" ]; then
  echo "[migrate] ❌ 旧 MySQL 容器名不能为空。" >&2
  exit 2
fi

# ---------- 1/5 预检 ----------
echo "[migrate] 1/5 预检（docker、旧 MySQL 容器/网络、凭据、镜像）..."

if [ ! -f "$ENV_FILE" ]; then
  echo "[migrate] ❌ 缺少 ${ENV_FILE}（请先在 deploy 目录按 .env.example 准备新 .env）。" >&2
  exit 1
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "[migrate] ❌ 未找到 docker 命令。" >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "[migrate] ❌ 当前 docker 不支持 'docker compose'（需要 Docker Compose v2 插件）。" >&2
  exit 1
fi

# 目标部署必须已经是 v2.9.0 单容器编排：第 4 步会执行 `docker compose up -d`，
# 如果这里还是旧三容器 compose，就会把 vp-mysql/vp-backend/vp-frontend 拉起来而不是 vp-app；
# 数据虽然导入成功，后面的 db-verify/健康检查却必然失败，而且报错很难看出原因。
COMPOSE_SERVICES="$(docker compose config --services 2>/dev/null || true)"
if [ -z "$COMPOSE_SERVICES" ]; then
  echo "[migrate] ❌ 无法读取当前 deploy/docker-compose.yml（docker compose config 失败）。" >&2
  echo "[migrate] 请先按 docs/更新与回滚说明.md 替换为 v2.9.0 的 deploy/（保留 .env、data、uploads、backups），再重试。" >&2
  exit 1
fi
if ! printf '%s\n' "$COMPOSE_SERVICES" | grep -qx 'app' \
   || printf '%s\n' "$COMPOSE_SERVICES" | grep -qE '^(frontend|backend|mysql)$'; then
  echo "[migrate] ❌ 当前 deploy/docker-compose.yml 不是 v2.9.0 单容器编排（服务：$(printf '%s' "$COMPOSE_SERVICES" | tr '\n' ' ')）。" >&2
  echo "[migrate] 请先把 v2.9.0 的 deploy/ 全部替换过来（docker-compose.yml、scripts/；保留 .env、data、uploads、backups 与旧 .env 备份），" >&2
  echo "[migrate] 再运行本脚本。否则第 4 步的 'docker compose up -d' 会拉起旧的 vp-mysql/vp-backend/vp-frontend，而不是 vp-app。" >&2
  exit 1
fi
for c in vp-frontend vp-backend; do
  if [ "$(docker inspect --format '{{.State.Running}}' "$c" 2>/dev/null || true)" = "true" ]; then
    echo "[migrate] ⚠️ 旧容器 ${c} 仍在运行：新 vp-app 会使用同一个 HTTP_PORT，可能起不来；" >&2
    echo "[migrate]    建议先执行 docker stop vp-frontend vp-backend（保留 vp-mysql）再迁移。" >&2
  fi
done

DATA_HOST="$(abspath "$(read_env DATA_DIR_HOST ./data)")"
case "$DATA_HOST" in ''|'/') echo "[migrate] ❌ DATA_DIR_HOST 解析为 '${DATA_HOST}'，拒绝迁移。" >&2; exit 1 ;; esac
UPLOAD_HOST="$(abspath "$(read_env UPLOAD_DIR_HOST ./uploads)")"
case "$UPLOAD_HOST" in ''|'/') echo "[migrate] ❌ UPLOAD_DIR_HOST 解析为 '${UPLOAD_HOST}'，拒绝迁移。" >&2; exit 1 ;; esac

# 附件目录最容易指错：旧栈默认 ./data/uploads，新栈默认 ./uploads。指错不影响数据库迁移，
# 但新站会「照片全没了」。发现旧附件还在 data/uploads、而 UPLOAD_DIR_HOST 指向空目录时直接拦下。
if [ ! -d "$UPLOAD_HOST" ] || [ -z "$(ls -A "$UPLOAD_HOST" 2>/dev/null || true)" ]; then
  if [ -d "$DATA_HOST/uploads" ] && [ -n "$(ls -A "$DATA_HOST/uploads" 2>/dev/null || true)" ]; then
    echo "[migrate] ❌ UPLOAD_DIR_HOST=${UPLOAD_HOST} 为空或不存在，但旧附件目录 ${DATA_HOST}/uploads 里有文件。" >&2
    echo "[migrate] 新站会看不到旧照片。请把 deploy/.env 的 UPLOAD_DIR_HOST 设为 ${DATA_HOST}/uploads" >&2
    echo "[migrate] （或旧 .env 里原来的附件目录），再重新运行本脚本。" >&2
    exit 1
  fi
fi
BACKUP_HOST="$(abspath "$(read_env BACKUP_DIR_HOST ./backups)")"
BACKUP_OVERRIDE="$(read_env BACKUP_DIR '')"
if [ -n "$BACKUP_OVERRIDE" ]; then
  BACKUP_ROOT="$(abspath "$BACKUP_OVERRIDE")"
else
  BACKUP_ROOT="$BACKUP_HOST"
fi
case "$BACKUP_ROOT" in ''|'/') echo "[migrate] ❌ 备份根目录解析为 '${BACKUP_ROOT}'，拒绝迁移。" >&2; exit 1 ;; esac
APP_IMAGE="$(read_env APP_IMAGE ghcr.io/0uzu0/village-population-system)"
ENV_VERSION="$(read_env VERSION latest)"
ENV_VERSION="${ENV_VERSION#v}"
ENV_VERSION="${ENV_VERSION:-latest}"
WAIT_SECONDS="$(read_env UPDATE_WAIT_SECONDS 120)"

# 旧 MySQL 容器必须存在且在运行
if ! docker inspect "$CONTAINER_OPT" >/dev/null 2>&1; then
  echo "[migrate] ❌ 找不到旧 MySQL 容器：${CONTAINER_OPT}" >&2
  echo "[migrate] 请确认旧栈仍在（旧 deploy 目录：docker compose ps），旧容器被改名/删除时用 --mysql-container 指定；" >&2
  echo "[migrate] 旧 MySQL 容器已被删除时，请先从旧备份/旧卷恢复旧栈后再迁移。" >&2
  exit 1
fi
MYSQL_CONTAINER_RUNNING="$(docker inspect --format '{{.State.Running}}' "$CONTAINER_OPT" 2>/dev/null || true)"
if [ "$MYSQL_CONTAINER_RUNNING" != "true" ]; then
  echo "[migrate] ❌ 旧 MySQL 容器 ${CONTAINER_OPT} 未在运行。" >&2
  echo "[migrate] 请先在旧 deploy 目录启动旧栈（docker compose up -d mysql，或 docker start ${CONTAINER_OPT}）后再迁移；" >&2
  echo "[migrate] 旧库数据在 mysql_data 卷里，不要在迁移完成前删除旧容器/旧卷。" >&2
  exit 1
fi

# 网络：显式指定优先，否则自动探测旧 MySQL 容器所在网络
if [ -n "$NETWORK_OPT" ]; then
  MYSQL_NETWORK="$NETWORK_OPT"
  if ! docker network inspect "$MYSQL_NETWORK" >/dev/null 2>&1; then
    echo "[migrate] ❌ 指定的网络不存在：${MYSQL_NETWORK}" >&2
    echo "[migrate] 当前网络：" >&2
    docker network ls --format '  {{.Name}}' >&2 || true
    exit 1
  fi
  NETWORK_DESC="显式指定"
else
  NETWORKS="$(docker inspect --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$CONTAINER_OPT" 2>/dev/null || true)"
  MYSQL_NETWORK=""
  # 旧 compose 默认网络：village-population_internal（MySQL 仅接 internal）；兼容 *default* 命名
  for pat in '*internal*' '*default*' '*village-population*'; do
    for n in $NETWORKS; do
      case "$n" in $pat) if [ -z "$MYSQL_NETWORK" ]; then MYSQL_NETWORK="$n"; fi ;; esac
    done
    if [ -n "$MYSQL_NETWORK" ]; then break; fi
  done
  if [ -z "$MYSQL_NETWORK" ]; then
    for n in $NETWORKS; do MYSQL_NETWORK="$n"; break; done
  fi
  if [ -z "$MYSQL_NETWORK" ]; then
    echo "[migrate] ❌ 无法探测旧 MySQL 容器 ${CONTAINER_OPT} 所在网络（容器可能未接入自定义网络）。" >&2
    echo "[migrate] 请用 --network 或环境变量 MYSQL_NETWORK 指定旧库所在网络（docker network ls 查看）。" >&2
    exit 1
  fi
  NETWORK_DESC="自动探测自容器 ${CONTAINER_OPT}；可用 --network / MYSQL_NETWORK 覆盖"
fi

# 主机名：显式指定优先，否则网络内别名含 mysql 用 mysql，否则用容器名
if [ -n "$HOST_OPT" ]; then
  MYSQL_HOST="$HOST_OPT"
  HOST_DESC="显式指定"
else
  ALIASES="$(docker inspect --format '{{range $k,$v := .NetworkSettings.Networks}}{{if eq $k "'"$MYSQL_NETWORK"'"}}{{range $v.Aliases}}{{.}} {{end}}{{end}}{{end}}' "$CONTAINER_OPT" 2>/dev/null || true)"
  MYSQL_HOST=""
  for a in $ALIASES; do
    if [ "$a" = "mysql" ]; then MYSQL_HOST="mysql"; break; fi
  done
  if [ -z "$MYSQL_HOST" ]; then MYSQL_HOST="$CONTAINER_OPT"; fi
  HOST_DESC="按网络 ${MYSQL_NETWORK} 内的别名/容器名；可用 --mysql-host / MYSQL_HOST 覆盖"
fi
MYSQL_PORT="$PORT_OPT"

# 凭据：环境变量 → 旧 .env → 默认值
resolve_old_env
MYSQL_USER="$(resolve_cred MYSQL_USER village)"
MYSQL_PASSWORD="$(resolve_cred MYSQL_PASSWORD '')"
MYSQL_DATABASE="$(resolve_cred MYSQL_DATABASE village_population)"

if [ -z "$MYSQL_USER" ]; then
  echo "[migrate] ❌ 未获取到 MYSQL_USER。" >&2
  echo "[migrate] 请用 --old-env 指定旧 .env，或通过环境变量 MYSQL_USER 传入。" >&2
  exit 1
fi
if [ -z "$MYSQL_DATABASE" ]; then
  echo "[migrate] ❌ 未获取到 MYSQL_DATABASE。" >&2
  echo "[migrate] 请用 --old-env 指定旧 .env，或通过环境变量 MYSQL_DATABASE 传入。" >&2
  exit 1
fi
if [ -z "$MYSQL_PASSWORD" ]; then
  echo "[migrate] ❌ 未获取到 MYSQL_PASSWORD（旧 .env 未找到或其中未配置）。" >&2
  echo "[migrate] 旧 .env 已被新 .env 覆盖时，请用 --old-env <旧 deploy/.env 路径>，或传入环境变量：" >&2
  echo "[migrate]   MYSQL_USER=... MYSQL_PASSWORD='...' MYSQL_DATABASE=village_population ./scripts/migrate-mysql-to-sqlite.sh" >&2
  echo "[migrate] 旧 MYSQL_* 仅供本次迁移读取，不要写回新 deploy/.env。" >&2
  exit 1
fi
case "$MYSQL_USER" in *$'\n'*|*$'\r'*) echo "[migrate] ❌ MYSQL_USER 含换行符，无法通过 --env-file 传入。" >&2; exit 1 ;; esac
case "$MYSQL_DATABASE" in *$'\n'*|*$'\r'*) echo "[migrate] ❌ MYSQL_DATABASE 含换行符，无法通过 --env-file 传入。" >&2; exit 1 ;; esac
case "$MYSQL_PASSWORD" in
  *$'\n'*|*$'\r'*)
    echo "[migrate] ❌ MYSQL_PASSWORD 含换行符，无法通过 --env-file 传入；请临时改用不含换行的密码或人工用 -e 传参执行 /app/scripts/mysql-to-sqlite.mjs。" >&2
    exit 1
    ;;
esac

# FORCE：环境变量 FORCE=1 或 --force
FORCE_EFFECTIVE=0
case "$(printf '%s' "${FORCE:-}" | tr '[:upper:]' '[:lower:]')" in
  1|true|yes) FORCE_EFFECTIVE=1 ;;
esac
if [ "$FORCE_FLAG" -eq 1 ]; then FORCE_EFFECTIVE=1; fi

# 镜像：优先 vp-app 正在使用的镜像；否则按 .env 的 APP_IMAGE:VERSION
IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' vp-app 2>/dev/null || true)"
if [ -z "$IMAGE_REF" ] || ! docker image inspect "$IMAGE_REF" >/dev/null 2>&1; then
  IMAGE_REF="${APP_IMAGE}:${ENV_VERSION}"
fi
if ! docker image inspect "$IMAGE_REF" >/dev/null 2>&1; then
  echo "[migrate] 本地缺少镜像 ${IMAGE_REF}，尝试拉取（docker compose pull）..."
  if ! VERSION="$ENV_VERSION" docker compose pull; then
    echo "[migrate] ❌ 镜像 ${IMAGE_REF} 不在本地且拉取失败；已中止（未改动任何数据）。" >&2
    exit 1
  fi
fi
if ! docker run --rm --entrypoint test "$IMAGE_REF" -f /app/scripts/mysql-to-sqlite.mjs >/dev/null 2>&1; then
  echo "[migrate] ❌ 镜像 ${IMAGE_REF} 内没有 /app/scripts/mysql-to-sqlite.mjs（需要 v2.9.0+ 单容器镜像）。" >&2
  echo "[migrate] 请确认已构建/拉取新镜像（deploy/.env 的 VERSION/APP_IMAGE），并先执行 update.sh。" >&2
  exit 1
fi

echo "[migrate]   旧 MySQL 容器: ${CONTAINER_OPT}（运行中）"
echo "[migrate]   迁移网络      : ${MYSQL_NETWORK}（${NETWORK_DESC}）"
echo "[migrate]   旧 MySQL 地址 : ${MYSQL_USER}@${MYSQL_HOST}:${MYSQL_PORT}/${MYSQL_DATABASE}（主机：${HOST_DESC}）"
echo "[migrate]   旧 .env 来源  : ${OLD_ENV_DESC}"
echo "[migrate]   目标 SQLite   : ${DATA_HOST}/village.db"
echo "[migrate]   迁移前备份到  : ${BACKUP_ROOT}/pre-migration-<时间戳>/"
echo "[migrate]   新镜像        : ${IMAGE_REF}"
if [ "$FORCE_EFFECTIVE" -eq 1 ]; then
  echo "[migrate]   覆盖已有数据  : 允许（FORCE=1 / --force，已确认会先自动备份现有库）"
else
  echo "[migrate]   覆盖已有数据  : 否（目标库已有业务数据时会拒绝，需 FORCE=1 / --force）"
fi

MIG_ENV_FILE=""
VERIFY_LOG=""
cleanup() {
  if [ -n "$MIG_ENV_FILE" ]; then rm -f "$MIG_ENV_FILE" 2>/dev/null || true; fi
  if [ -n "$VERIFY_LOG" ]; then rm -f "$VERIFY_LOG" 2>/dev/null || true; fi
}
trap cleanup EXIT

# ---------- 2/5 备份现有目标库 ----------
echo "[migrate] 2/5 备份现有目标库（若有）..."
PRE_BACKUP_DIR=""
if [ -f "${DATA_HOST}/village.db" ] && [ -s "${DATA_HOST}/village.db" ]; then
  if ! mkdir -p "$BACKUP_ROOT" 2>/dev/null; then
    echo "[migrate] ❌ 无法创建备份根目录 ${BACKUP_ROOT}，请检查路径与权限；已中止，未改动数据。" >&2
    exit 1
  fi
  TS="$(date +%Y%m%d-%H%M%S)"
  n=1
  while [ -e "${BACKUP_ROOT}/pre-migration-${TS}" ]; do
    n=$((n + 1))
    TS="$(date +%Y%m%d-%H%M%S)-${n}"
  done
  PRE_NAME="pre-migration-${TS}"
  PRE_DIR="${BACKUP_ROOT}/${PRE_NAME}"
  if ! mkdir -p "$PRE_DIR" 2>/dev/null; then
    echo "[migrate] ❌ 无法创建迁移前备份目录 ${PRE_DIR}，请检查权限；已中止，未改动数据。" >&2
    exit 1
  fi
  if [ "$(id -u)" = "0" ]; then
    chown 1000:1000 "$PRE_DIR" 2>/dev/null || true
  fi

  # 默认走 docker exec vp-app（要求备份目录对容器 uid 1000 可写）；否则一次性容器（当前用户）
  USE_EXEC=0
  if [ "$BACKUP_ROOT" = "$BACKUP_HOST" ]; then
    VP_RUNNING="$(docker inspect --format '{{.State.Running}}' vp-app 2>/dev/null || true)"
    if [ "$VP_RUNNING" = "true" ] && docker exec vp-app test -f /app/scripts/db-backup.mjs >/dev/null 2>&1; then
      USE_EXEC=1
    fi
  fi
  if [ "$USE_EXEC" -eq 1 ]; then
    if ! docker exec vp-app node /app/scripts/db-backup.mjs "/app/backups/${PRE_NAME}/village.db"; then
      echo "[migrate] ❌ 迁移前备份现有 SQLite 失败（目录 ${PRE_DIR}）；已中止，未改动数据。" >&2
      echo "[migrate] 请检查 ${BACKUP_ROOT} 是否对容器用户(uid 1000)可写：sudo chown -R 1000:1000 \"${BACKUP_ROOT}\"，或修复后重试。" >&2
      exit 1
    fi
  else
    echo "[migrate]   （vp-app 未运行或备份根不在 /app/backups 挂载内，改用一次性容器做在线备份）"
    if ! docker run --rm --user "$(id -u):$(id -g)" \
      -v "${BACKUP_ROOT}:/app/backups" \
      -v "${DATA_HOST}:/app/data" \
      --entrypoint node "$IMAGE_REF" /app/scripts/db-backup.mjs "/app/backups/${PRE_NAME}/village.db"; then
      echo "[migrate] ❌ 迁移前备份现有 SQLite 失败（目录 ${PRE_DIR}）；已中止，未改动数据。" >&2
      echo "[migrate] 请检查 ${DATA_HOST} 与 ${BACKUP_ROOT} 的权限（当前用户 uid=$(id -u)；容器用户 uid 1000）。" >&2
      exit 1
    fi
  fi
  if [ ! -s "${PRE_DIR}/village.db" ]; then
    echo "[migrate] ❌ 迁移前备份未生成非空的 ${PRE_DIR}/village.db；已中止，未改动数据。" >&2
    exit 1
  fi
  if [ "$(id -u)" = "0" ]; then
    chown 1000:1000 "${PRE_DIR}/village.db" 2>/dev/null || true
  fi

  echo "[migrate]   校验迁移前备份（db-verify）..."
  VERIFY_LOG="$(mktemp 2>/dev/null || echo "${TMPDIR:-/tmp}/vp-mig-backup-verify.$$")"
  if ! docker run --rm --user "$(id -u):$(id -g)" \
    -v "${BACKUP_ROOT}:/app/backups:ro" \
    --entrypoint node "$IMAGE_REF" /app/scripts/db-verify.mjs "/app/backups/${PRE_NAME}/village.db" >"$VERIFY_LOG" 2>&1; then
    echo "[migrate] db-verify 输出：" >&2
    cat "$VERIFY_LOG" >&2 || true
    rm -f "$VERIFY_LOG" 2>/dev/null || true
    VERIFY_LOG=""
    echo "[migrate] ❌ 迁移前备份校验失败；已中止，未改动数据。" >&2
    echo "[migrate] 备份文件保留在 ${PRE_DIR}/village.db，请先人工排查当前库/备份后再迁移。" >&2
    exit 1
  fi
  rm -f "$VERIFY_LOG" 2>/dev/null || true
  VERIFY_LOG=""
  PRE_BACKUP_DIR="$PRE_DIR"
  echo "[migrate]   ✅ 现有库已备份并校验：${PRE_DIR}/village.db"
else
  echo "[migrate]   未发现现有 ${DATA_HOST}/village.db（或为空文件），无需备份。"
fi

# ---------- 3/5 一次性容器执行迁移 ----------
echo "[migrate] 3/5 启动一次性迁移容器（网络 ${MYSQL_NETWORK}）执行 mysql-to-sqlite.mjs ..."
MIG_ENV_FILE="$(mktemp 2>/dev/null || echo "${TMPDIR:-/tmp}/vp-migrate-${$}.env")"
( umask 077; : > "$MIG_ENV_FILE" )
chmod 600 "$MIG_ENV_FILE" 2>/dev/null || true
{
  printf 'MYSQL_HOST=%s\n' "$MYSQL_HOST"
  printf 'MYSQL_PORT=%s\n' "$MYSQL_PORT"
  printf 'MYSQL_USER=%s\n' "$MYSQL_USER"
  printf 'MYSQL_PASSWORD=%s\n' "$MYSQL_PASSWORD"
  printf 'MYSQL_DATABASE=%s\n' "$MYSQL_DATABASE"
  printf 'DB_PATH=%s\n' "/app/data/village.db"
  printf 'FORCE=%s\n' "$FORCE_EFFECTIVE"
} > "$MIG_ENV_FILE"

# 一次性容器用户：root 运行时用 0:0（成功后 chown 回 1000）；非 root 用 1000:1000（与容器 vp-app 一致）
if [ "$(id -u)" = "0" ]; then
  MIG_USER="0:0"
else
  MIG_USER="1000:1000"
fi

MIG_RC=0
docker run --rm --network "$MYSQL_NETWORK" --user "$MIG_USER" \
  -v "${DATA_HOST}:/app/data" \
  -v "${BACKUP_ROOT}:/app/backups" \
  --env-file "$MIG_ENV_FILE" \
  --entrypoint node "$IMAGE_REF" /app/scripts/mysql-to-sqlite.mjs || MIG_RC=$?
rm -f "$MIG_ENV_FILE" 2>/dev/null || true
MIG_ENV_FILE=""

if [ "$MIG_RC" -ne 0 ]; then
  echo "[migrate] ❌ 数据迁移失败（退出码 ${MIG_RC}）。数据写入在单事务内，失败已回滚；目标库不会留下半截数据。" >&2
  echo "[migrate] 排查方向：" >&2
  echo "[migrate]   - 目标库已有业务数据：确认覆盖请设 FORCE=1（或加 --force）重跑本脚本；脚本会先再次自动备份现有库再导入。" >&2
  echo "[migrate]   - 连不上旧库：确认旧容器 ${CONTAINER_OPT} 运行中、网络 ${MYSQL_NETWORK} 正确（--network）、旧 .env 凭据正确（--old-env 或 MYSQL_USER/MYSQL_PASSWORD/MYSQL_DATABASE）。" >&2
  echo "[migrate]   - 镜像/脚本：确认镜像 ${IMAGE_REF} 为 v2.9.0+ 单容器镜像；迁移窗口内不要让用户操作 vp-app。" >&2
  if [ -n "$PRE_BACKUP_DIR" ]; then
    echo "[migrate]   迁移前备份仍在：${PRE_BACKUP_DIR}/village.db（当前库未被成功替换；如需回退请停 vp-app 后人工恢复该文件并清理 -wal/-shm）。" >&2
  fi
  echo "[migrate]   - 未成功迁移前请保留旧 vp-mysql 容器、mysql_data 卷与旧 .env。" >&2
  exit 1
fi
echo "[migrate]   一次性迁移容器执行完成（退出码 0）。"

# ---------- 4/5 修正权限 → 确保 vp-app 运行 → 校验目标库 ----------
echo "[migrate] 4/5 修正权限、确保 vp-app 运行并校验目标库（db-verify）..."

# root 运行时一次性容器以 0:0 写入：必须在启动 vp-app 之前把库文件/目录交回容器用户 1000，
# 否则新容器会以 uid 1000 打开 root 属主的 village.db，报 SQLITE_CANTOPEN。
if [ "$(id -u)" = "0" ]; then
  for f in "${DATA_HOST}/village.db" "${DATA_HOST}/village.db-wal" "${DATA_HOST}/village.db-shm" "${DATA_HOST}/village.db-journal"; do
    [ -e "$f" ] && chown 1000:1000 "$f" 2>/dev/null || true
  done
  chown 1000:1000 "$DATA_HOST" 2>/dev/null || true
  # 旧栈后端以 root 运行，旧附件可能是 root 属主；新 vp-app(uid 1000) 要能继续上传/写入。
  chown -R 1000:1000 "$UPLOAD_HOST" 2>/dev/null || true
elif [ "$(id -u)" != "1000" ]; then
  echo "[migrate]   ⚠️ 当前用户 uid=$(id -u) 非 root/1000；若 vp-app(uid 1000) 报数据库/附件权限错误，请执行：sudo chown -R 1000:1000 \"${DATA_HOST}\" \"${UPLOAD_HOST}\""
fi

VP_RUNNING="$(docker inspect --format '{{.State.Running}}' vp-app 2>/dev/null || true)"
if [ "$VP_RUNNING" != "true" ]; then
  echo "[migrate]   检测到 vp-app 未运行，执行 docker compose up -d ..."
  if ! docker compose up -d; then
    echo "[migrate] ❌ 数据已导入 ${DATA_HOST}/village.db，但 vp-app 启动失败。" >&2
    echo "[migrate] 请手动执行：cd \"${DEPLOY_DIR}\" && docker compose up -d && ./scripts/healthcheck.sh；并查看 docker compose logs --tail 200 app。" >&2
    exit 1
  fi
fi

# 确认 vp-app 真的起来了。若 deploy/docker-compose.yml 还是旧三容器编排，
# `docker compose up -d` 会拉起 vp-frontend/vp-backend/vp-mysql，vp-app 仍然不在；
# 后面 docker exec 只会报一句「container ... is not running」，很难看出真正原因。
VP_RUNNING="$(docker inspect --format '{{.State.Running}}' vp-app 2>/dev/null || true)"
if [ "$VP_RUNNING" != "true" ]; then
  echo "[migrate] ❌ 数据已导入 ${DATA_HOST}/village.db，但 vp-app 仍未运行。" >&2
  echo "[migrate] 当前 compose 服务：$(docker compose config --services 2>/dev/null | tr '\n' ' ')" >&2
  echo "[migrate] 若上面是 frontend/backend/mysql，说明 deploy/docker-compose.yml 仍是旧三容器编排；" >&2
  echo "[migrate] 请替换为 v2.9.0 的 deploy/ 后执行：docker compose up -d --force-recreate && ./scripts/healthcheck.sh" >&2
  exit 1
fi

VERIFY_LOG="$(mktemp 2>/dev/null || echo "${TMPDIR:-/tmp}/vp-mig-target-verify.$$")"
if ! docker exec vp-app node /app/scripts/db-verify.mjs >"$VERIFY_LOG" 2>&1; then
  echo "[migrate] db-verify 输出：" >&2
  cat "$VERIFY_LOG" >&2 || true
  rm -f "$VERIFY_LOG" 2>/dev/null || true
  VERIFY_LOG=""
  echo "[migrate] ❌ 数据已导入但目标库校验（db-verify）失败。" >&2
  echo "[migrate] 请先不要清理旧 vp-mysql / mysql_data 卷 / 旧 .env；用旧栈或迁移前备份排查后再决定是否重试。" >&2
  exit 1
fi
rm -f "$VERIFY_LOG" 2>/dev/null || true
VERIFY_LOG=""
echo "[migrate]   db-verify 通过（完整性/关键表/迁移记录 ok）。"

# ---------- 5/5 健康检查 ----------
echo "[migrate] 5/5 健康检查（等待最长 ${WAIT_SECONDS}s）..."
if ! "$SCRIPT_DIR/healthcheck.sh" "$WAIT_SECONDS"; then
  echo "[migrate] ❌ 数据已导入并通过 db-verify，但 vp-app 健康检查未通过。" >&2
  echo "[migrate] 请查看日志：cd \"${DEPLOY_DIR}\" && docker compose logs --tail 200 app；排查后重试 ./scripts/healthcheck.sh。" >&2
  echo "[migrate] 在确认数据无误前，请保留旧 vp-mysql 容器、mysql_data 卷与旧 .env。" >&2
  exit 1
fi

echo
echo "[migrate] ✅ 旧 MySQL → SQLite 数据迁移完成"
if [ -n "$PRE_BACKUP_DIR" ]; then
  echo "[migrate]    迁移前 SQLite 备份：${PRE_BACKUP_DIR}/village.db"
  echo "[migrate]    （该备份用于异常时回退参考；不属于完整备份，不会被 backup.sh 保留策略清理，确认稳定后可归档/手动删除）"
fi
echo "[migrate]    请立即核对：旧账号登录；总人口、家庭数、流动人口、重点人群各标签人数；抽查人员详情/变更记录/审计日志；附件能否打开。"
echo "[migrate]    建议核对前先做一次完整备份（含 db 与附件）：./scripts/backup.sh"
echo "[migrate]    ⚠️ 确认数据无误前不要清理旧 vp-mysql 容器、mysql_data 卷、旧 .env 与旧备份；"
echo "[migrate]       确认后再到旧 deploy 目录停旧容器（docker compose down --remove-orphans，不要带 -v，保留 mysql_data 卷）。"
echo "[migrate]    迁移窗口内不要让用户操作 vp-app；如需回滚旧栈，旧镜像/旧 compose/旧卷都需保留。"
