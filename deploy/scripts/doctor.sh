#!/usr/bin/env bash
# =============================================================
# 一键体检（doctor.sh）
#
# 用法：
#   ./doctor.sh              # 跑完 9 项检查并汇总
#
# 为什么要单独写一个 doctor：
#   update.sh / healthcheck.sh 只回答「现在能不能升级」，出问题之后还得靠人一条条去
#   翻日志、查版本、看磁盘。doctor.sh 把这些「事后才想起来查」的点固定成一份清单，
#   升级前后各跑一次，就能立刻看出「这次升级到底动了什么、哪里不对」。
#
# 为什么故意不用 set -e：
#   体检的价值在于「一次跑完、把问题一次说清」。任何一项失败都不能让后面的检查被
#   跳过（否则第一个错就把后面 8 项全盖住了）。所以逐项收集结果，最后统一决定退出码：
#   有 FAIL → exit 1；只有 WARN → exit 0（WARN 是提醒，不是故障）。
#
# 9 项检查：
#   1. docker 与 docker compose 是否可用
#   2. MySQL 容器是否运行 + SELECT VERSION()
#   3. 迁移版本：schema_migrations 最大版本 vs 仓库 backend/src/db/migrations 最新文件
#   4. 前端首页与后端 /api/health 的 HTTP 探测（端口/探测方式与 healthcheck.sh 一致）
#   5. 根分区磁盘剩余（< 10% FAIL，< 20% WARN）
#   6. 附件目录大小（挂载路径以 docker-compose.yml 为准）
#   7. 最近一次备份的时间与大小（超过 48 小时 WARN）
#   8. 近 24 小时失败/部分失败的 Excel 导入批次
#   9. 默认口令/密钥告警（个人自用系统，只提示不阻塞）
# =============================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${DEPLOY_DIR}/.." && pwd)"
ENV_FILE="${DEPLOY_DIR}/.env"
COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.yml"
MIGRATIONS_DIR="${REPO_ROOT}/backend/src/db/migrations"

# 与 backup.sh / restore.sh 保持同一套容器名（以 docker-compose.yml 的 container_name 为准）
MYSQL_CONTAINER="vp-mysql"

# 计数：末尾用来汇总
PASS_CNT=0
WARN_CNT=0
FAIL_CNT=0

# -------------------------------------------------------------
# 输出与计数
#   PASS/WARN/FAIL 统一走 report()，这样「打印」和「计数」永远不会脱节。
# -------------------------------------------------------------
report() {
    local level="$1" name="$2" detail="${3:-}"
    case "$level" in
        PASS) PASS_CNT=$((PASS_CNT + 1)) ;;
        WARN) WARN_CNT=$((WARN_CNT + 1)) ;;
        FAIL) FAIL_CNT=$((FAIL_CNT + 1)) ;;
    esac
    if [[ -n "$detail" ]]; then
        printf '[%s] %s: %s\n' "$level" "$name" "$detail"
    else
        printf '[%s] %s\n' "$level" "$name"
    fi
}

# -------------------------------------------------------------
# 读 .env 里的单个变量（只取值，不做 source）
#   为什么不直接 source：.env 是运维手写的，可能带空格、引号、注释甚至写错语法。
#   source 一个写坏的文件会让 doctor 自己炸掉——体检脚本必须比被检查的东西更结实。
#   注意末尾的 || true：在 set -e 语境（这里是 set -u，但 keep 一致）下，grep 没匹配
#   会让整行返回非零并中断脚本，这里必须容忍「变量不存在」。
# -------------------------------------------------------------
env_get() {
    local key="$1" default="${2:-}" val=""
    if [[ -f "$ENV_FILE" ]]; then
        val="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" 2>/dev/null | tail -n1 \
            | cut -d= -f2- | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' \
            -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true)"
    fi
    if [[ -z "$val" ]]; then
        printf '%s' "$default"
    else
        printf '%s' "$val"
    fi
}

DB_NAME="$(env_get MYSQL_DATABASE village_population)"
ROOT_PWD="$(env_get MYSQL_ROOT_PASSWORD "")"
HTTP_PORT="$(env_get HTTP_PORT 80)"
BACKUP_DIR="$(env_get BACKUP_DIR "${DEPLOY_DIR}/backups")"

# 迁移目录只在仓库里存在（镜像里没有源码），所以允许缺失，后面按 WARN 处理
[[ -d "$MIGRATIONS_DIR" ]] || MIGRATIONS_DIR=""

# -------------------------------------------------------------
# 附件目录的真实挂载路径
#   优先级：.env 的 UPLOAD_DIR_HOST（compose 实际用的就是它）→ docker-compose.yml 里的
#   挂载行 → 默认 ./data/uploads。
#   为什么不写死 ./data/uploads：compose 的默认值和 .env 都可能被改过，
#   只有按「compose 真正读取的顺序」解析，du 出来的才是容器里看到的那个目录。
# -------------------------------------------------------------
resolve_upload_dir() {
    local v="" raw=""
    v="$(env_get UPLOAD_DIR_HOST "")"
    if [[ -z "$v" && -f "$COMPOSE_FILE" ]]; then
        # 从形如 `- ${UPLOAD_DIR_HOST:-./data/uploads}:/app/uploads` 的行里取宿主机侧。
        # 注意不能简单地「按第一个冒号截断」：${VAR:-默认值} 里的 `:-` 本身就是冒号，
        # 按第一个冒号切会切出 `${UPLOAD_DIR_HOST` 这种垃圾路径。所以按**最后一个**冒号截断。
        raw="$(grep -E ':/app/uploads' "$COMPOSE_FILE" 2>/dev/null | head -n1 || true)"
        if [[ -n "$raw" ]]; then
            raw="${raw#"${raw%%[![:space:]]*}"}"   # 去掉行首空白
            raw="${raw#-}"                          # 去掉列表项的 '-'
            raw="${raw#"${raw%%[![:space:]]*}"}"   # 再去一次行首空白
            raw="${raw#\"}"; raw="${raw%\"}"        # 去掉整段包裹的引号
            raw="${raw#\'}"; raw="${raw%\'}"
            # 先剥掉挂载选项后缀（:ro / :z / :cached ...），再剥容器内路径；
            # 顺序不能反：`/host:/app/uploads:ro` 若先按最后一个冒号切，会把 :ro 当成容器路径留下。
            while [[ "$raw" =~ :(ro|rw|z|Z|cached|delegated|consistent|nocopy|shared|slave|private|rshared|rslave|rprivate)$ ]]; do
                raw="${raw%:*}"
            done
            raw="${raw%:*}"                         # 去掉 ':容器内路径'
            if [[ "$raw" =~ ^\$\{[A-Za-z_][A-Za-z0-9_]*:-(.*)\}$ ]]; then
                v="${BASH_REMATCH[1]}"
            elif [[ "$raw" =~ ^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$ ]]; then
                # 只写了变量名、没有默认值：取 .env 里的值，取不到就用 compose 的默认
                v="$(env_get "${BASH_REMATCH[1]}" "")"
            else
                v="$raw"
            fi
        fi
        [[ -n "$v" ]] || v="./data/uploads"
    fi
    [[ -n "$v" ]] || v="./data/uploads"
    # compose 里的相对路径是相对 deploy/ 解析的
    case "$v" in
        /*) ;;
        *) v="${DEPLOY_DIR}/${v#./}" ;;
    esac
    printf '%s' "$v"
}

UPLOAD_DIR="$(resolve_upload_dir)"

echo "=============================================================="
echo " 村庄人口档案系统 · 一键体检"
echo " 时间：$(date '+%Y-%m-%d %H:%M:%S')"
echo " 部署目录：${DEPLOY_DIR}"
echo " 配置文件：${ENV_FILE}$([ -f "$ENV_FILE" ] || echo '（不存在）')"
echo " 数据库：${DB_NAME}"
echo "=============================================================="

# =============================================================
# 1. docker 与 docker compose
#    compose v2 是 `docker compose`（子命令），老版本是 `docker-compose`（独立二进制）。
#    本仓库统一用前者，这里也只认前者，避免「本机有 docker-compose 但 compose 用不了」的误判。
# =============================================================
DOCKER_OK=0
if ! command -v docker >/dev/null 2>&1; then
    report FAIL "Docker 命令" "找不到 docker 命令，请先安装 Docker Engine"
elif ! docker info >/dev/null 2>&1; then
    # 命令存在但守护进程连不上（服务没起 / 当前用户不在 docker 组）
    report FAIL "Docker 守护进程" "docker info 失败：守护进程未运行，或当前用户没有访问权限（试试 sudo 或加入 docker 组）"
elif ! docker compose version >/dev/null 2>&1; then
    report FAIL "docker compose" "docker compose 不可用：需要 Docker Compose v2（本仓库脚本一律用 'docker compose'，不是 'docker-compose'）"
else
    DOCKER_OK=1
    report PASS "Docker / docker compose" "$(docker compose version 2>/dev/null | head -n1)"
fi

# =============================================================
# 2. MySQL 容器 + 版本
# =============================================================
MYSQL_OK=0
mysql_q() {
    # -N -B：只输出值、不输出表头，便于脚本判断
    # 口令走 MYSQL_PWD 环境变量而不是 -p，避免出现在进程列表里
    [[ "$MYSQL_OK" -eq 1 ]] || return 1
    docker exec -e MYSQL_PWD="${ROOT_PWD}" "${MYSQL_CONTAINER}" \
        mysql -uroot -N -B --default-character-set=utf8mb4 -e "$1" 2>/dev/null
}

if [[ "$DOCKER_OK" -eq 0 ]]; then
    report WARN "MySQL 容器" "Docker 不可用，跳过"
else
    running="$(docker ps --format '{{.Names}}' 2>/dev/null | grep -x "${MYSQL_CONTAINER}" || true)"
    if [[ -z "$running" ]]; then
        report FAIL "MySQL 容器" "容器 ${MYSQL_CONTAINER} 没有运行（docker compose -f ${COMPOSE_FILE} ps 查看状态）"
    elif [[ -z "$ROOT_PWD" ]]; then
        # 不把 MYSQL_OK 置 1：连不上就别让后面几项反复去连、报一堆重复的 WARN
        report FAIL "MySQL 容器" "容器在运行，但 .env 里没有 MYSQL_ROOT_PASSWORD，无法连接"
    else
        MYSQL_OK=1
        mysql_ver="$(mysql_q "SELECT VERSION();" || true)"
        mysql_ver="${mysql_ver//[[:space:]]/}"
        if [[ -z "$mysql_ver" ]]; then
            MYSQL_OK=0
            report FAIL "MySQL 连接" "容器 ${MYSQL_CONTAINER} 在运行，但用 root 连不上（口令是否正确？库是否还在初始化？）"
        else
            report PASS "MySQL 版本" "容器 ${MYSQL_CONTAINER} 运行中，${mysql_ver}"
        fi
    fi
fi

# =============================================================
# 3. 迁移版本比对
#    后端启动时会自动跑迁移，所以这里「不一致」通常是「刚升级、后端还没起」。
#    这类问题不需要手工 SQL 修复，重启后端即可 → FAIL 但把处置办法写在详情里。
# =============================================================
if [[ "$MYSQL_OK" -eq 0 ]]; then
    report WARN "数据库迁移版本" "MySQL 不可用，跳过"
elif [[ -z "$MIGRATIONS_DIR" ]]; then
    report WARN "数据库迁移版本" "找不到迁移目录（${REPO_ROOT}/backend/src/db/migrations），跳过比对"
else
    # schema_migrations.version 存的是 '001' 这种零填充字符串，用 CAST 转成数字比大小
    db_ver="$(mysql_q "SELECT MAX(CAST(version AS UNSIGNED)) FROM \`${DB_NAME}\`.schema_migrations;" || true)"
    db_ver="${db_ver//[[:space:]]/}"

    # 仓库侧：扫 V<数字>__*.sql，取最大的版本号
    repo_ver=0
    repo_file=""
    for f in "$MIGRATIONS_DIR"/V*__*.sql; do
        [[ -e "$f" ]] || continue
        b="$(basename "$f")"
        if [[ "$b" =~ ^V([0-9]+)__ ]]; then
            n=$((10#${BASH_REMATCH[1]}))
            if (( n > repo_ver )); then
                repo_ver=$n
                repo_file="$b"
            fi
        fi
    done

    if [[ -z "$db_ver" ]]; then
        report WARN "数据库迁移版本" "读不到 schema_migrations（库可能还没初始化过），仓库最新为 $(printf 'V%03d' "$repo_ver")"
    elif [[ ! "$db_ver" =~ ^[0-9]+$ ]]; then
        report WARN "数据库迁移版本" "schema_migrations 版本号不是数字（${db_ver}），跳过比对"
    else
        # 强制按十进制解释：bash 的 (( )) 会把 031 当八进制（=25），版本号带前导零时会比错
        db_ver=$((10#$db_ver))
        if (( db_ver != repo_ver )); then
            report FAIL "数据库迁移版本" "库内 $(printf 'V%03d' "$db_ver") / 仓库 $(printf 'V%03d' "$repo_ver")（${repo_file}）不一致：启动后端会自动迁移，等后端起来后再跑一次 doctor"
        else
            report PASS "数据库迁移版本" "库内与仓库一致：$(printf 'V%03d' "$db_ver")（${repo_file}）"
        fi
    fi
fi

# =============================================================
# 4. HTTP 探测（前端首页 + 后端健康接口）
#    探测方式与 healthcheck.sh 保持一致：
#      - 前端首页要求 HTTP 200
#      - 后端 /api/health 允许 {"status":"ok"} / {"status":"up"} / {"ok":true} 这类写法
#    端口取 .env 的 HTTP_PORT（compose 里是 ${HTTP_PORT:-80}:80）。
# =============================================================
FRONT_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:${HTTP_PORT}/" 2>/dev/null || true)"
BACK_BODY="$(curl -s --max-time 10 "http://127.0.0.1:${HTTP_PORT}/api/health" 2>/dev/null || true)"
FRONT_OK=0
BACK_OK=0
[[ "$FRONT_CODE" == "200" ]] && FRONT_OK=1
if printf '%s' "$BACK_BODY" | grep -Eiq '"?(status|health)"?[[:space:]]*[:=][[:space:]]*"?("up"|"ok"|"healthy")"?|"?(ok|healthy)"?[[:space:]]*:[[:space:]]*true'; then
    BACK_OK=1
fi
if [[ "$FRONT_OK" -eq 1 && "$BACK_OK" -eq 1 ]]; then
    report PASS "HTTP 探测" "前端首页 200；后端 /api/health 正常（$(printf '%s' "$BACK_BODY" | head -c 100)）"
else
    HTTP_MSG=""
    if [[ "$FRONT_OK" -eq 0 ]]; then
        HTTP_MSG="前端首页返回 ${FRONT_CODE:-无响应}（期望 200）"
    fi
    if [[ "$BACK_OK" -eq 0 ]]; then
        [[ -n "$HTTP_MSG" ]] && HTTP_MSG="${HTTP_MSG}；"
        HTTP_MSG="${HTTP_MSG}后端 /api/health 异常（返回：$(printf '%s' "$BACK_BODY" | head -c 100)）"
    fi
    report FAIL "HTTP 探测" "${HTTP_MSG}。看日志：docker compose -f ${COMPOSE_FILE} logs --tail=100 backend"
fi

# =============================================================
# 5. 根分区磁盘剩余
#    为什么用 df -P：POSIX 格式，长设备名不会把列挤到第二行，awk 取 $5 才稳。
#    < 10% 会直接让 mysqldump 写不进去（备份先坏），所以 FAIL；< 20% 提前预警。
# =============================================================
DF_LINE="$(df -P / 2>/dev/null | awk 'NR==2')"
# 不要用固定的 $5 取使用率：设备名里可能带空格（各种挂载方式下都见过），一空格整行列就右移，
# 取错列会算出「剩余 -124867728%」这种荒谬结论。稳妥做法是先定位形如 NN% 的那一列，
# 再按相对位置取总块数与可用块数（df -P 的单位是 1024 字节块）。
DF_FIELDS="$(printf '%s' "$DF_LINE" | awk '{for(i=1;i<=NF;i++) if ($i ~ /^[0-9]+%$/) {gsub(/%/,"",$i); print $i, $(i-3), $(i-1); exit}}')"
USE_PCT=""
DF_TOTAL=""
DF_AVAIL=""
read -r USE_PCT DF_TOTAL DF_AVAIL <<< "$DF_FIELDS" || true
if [[ ! "$USE_PCT" =~ ^[0-9]+$ ]] || [[ ! "$DF_TOTAL" =~ ^[0-9]+$ ]]; then
    report WARN "根分区磁盘" "读不到 df 输出：$(df -P / 2>&1 | tail -n +2 | head -n1)"
else
    FREE_PCT=$((100 - USE_PCT))
    DF_HUMAN="$(awk -v t="$DF_TOTAL" -v a="$DF_AVAIL" 'BEGIN{printf "%.1fG 总量 / %.1fG 可用", t/1048576, a/1048576}')"
    if (( FREE_PCT < 10 )); then
        report FAIL "根分区磁盘" "剩余 ${FREE_PCT}%（${DF_HUMAN}）：备份与日志很快会写失败，先清空间"
    elif (( FREE_PCT < 20 )); then
        report WARN "根分区磁盘" "剩余 ${FREE_PCT}%（${DF_HUMAN}）：建议清理旧备份/日志"
    else
        report PASS "根分区磁盘" "剩余 ${FREE_PCT}%（${DF_HUMAN}）"
    fi
fi

# =============================================================
# 6. 附件目录大小
#    路径由 resolve_upload_dir 解析（.env 的 UPLOAD_DIR_HOST → compose 挂载行 → 默认值）。
# =============================================================
if [[ -d "$UPLOAD_DIR" ]]; then
    UP_SIZE="$(du -sh "$UPLOAD_DIR" 2>/dev/null | awk '{print $1}')"
    report PASS "附件目录" "${UPLOAD_DIR}：${UP_SIZE:-未知}（计入根分区用量，注意别涨太快）"
else
    report WARN "附件目录" "目录不存在：${UPLOAD_DIR}（还没上传过附件？或 UPLOAD_DIR_HOST 配置与实际不符）"
fi

# =============================================================
# 7. 最近一次备份
#    只看最新的数据库备份（${DB_NAME}_*.sql.gz）。用 ls -1t 按修改时间排序，
#    不用文件名排序——文件名是本地时间戳，跨时区/手工改名时靠不住。
# =============================================================
if [[ ! -d "$BACKUP_DIR" ]]; then
    report WARN "最近一次备份" "备份目录不存在：${BACKUP_DIR}（还没跑过 backup.sh？）"
else
    LATEST_BAK="$(ls -1t "$BACKUP_DIR"/${DB_NAME}_*.sql.gz 2>/dev/null | head -n1 || true)"
    if [[ -z "$LATEST_BAK" ]]; then
        report WARN "最近一次备份" "备份目录里没有 ${DB_NAME}_*.sql.gz：${BACKUP_DIR}"
    else
        BAK_SIZE="$(du -h "$LATEST_BAK" 2>/dev/null | awk '{print $1}')"
        # GNU stat 优先；BSD/macOS 用 date -r；都不行就退化成文件名字符串
        BAK_TS="$(stat -c %Y "$LATEST_BAK" 2>/dev/null || date -r "$LATEST_BAK" +%s 2>/dev/null || echo "")"
        if [[ "$BAK_TS" =~ ^[0-9]+$ ]] && (( BAK_TS > 0 )); then
            BAK_HOURS=$(( ( $(date +%s) - BAK_TS ) / 3600 ))
            BAK_WHEN="$(date -d "@${BAK_TS}" '+%Y-%m-%d %H:%M' 2>/dev/null || date -r "$LATEST_BAK" '+%Y-%m-%d %H:%M' 2>/dev/null || echo '未知')"
            if (( BAK_HOURS > 48 )); then
                report WARN "最近一次备份" "$(basename "$LATEST_BAK")（${BAK_SIZE:-未知}），${BAK_WHEN}，已 ${BAK_HOURS} 小时前（超过 48 小时，确认定时任务是否还在跑）"
            else
                report PASS "最近一次备份" "$(basename "$LATEST_BAK")（${BAK_SIZE:-未知}），${BAK_WHEN}，${BAK_HOURS} 小时前"
            fi
        else
            report PASS "最近一次备份" "$(basename "$LATEST_BAK")（${BAK_SIZE:-未知}），读取修改时间失败，无法判断新旧"
        fi
    fi
fi

# =============================================================
# 8. 近 24 小时失败/部分失败的导入批次
#    表名与状态值来自迁移文件 backend/src/db/migrations/V001__init_schema.sql：
#      excel_import_task(status ... 'PENDING/RUNNING/SUCCESS/FAILED/PARTIAL')
#    表不存在（老库/还没初始化）时不报错，降级成 WARN 跳过。
# =============================================================
if [[ "$MYSQL_OK" -eq 0 ]]; then
    report WARN "近 24 小时导入批次" "MySQL 不可用，跳过"
else
    HAS_TBL="$(mysql_q "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${DB_NAME}' AND table_name='excel_import_task';" || true)"
    HAS_TBL="${HAS_TBL//[[:space:]]/}"
    if [[ "$HAS_TBL" != "1" ]]; then
        report WARN "近 24 小时导入批次" "未找到导入批次表（${DB_NAME}.excel_import_task），跳过该项"
    else
        BAD_CNT="$(mysql_q "SELECT COUNT(*) FROM \`${DB_NAME}\`.excel_import_task WHERE status IN ('FAILED','PARTIAL') AND created_at >= NOW() - INTERVAL 24 HOUR;" || true)"
        BAD_CNT="${BAD_CNT//[[:space:]]/}"
        if [[ ! "$BAD_CNT" =~ ^[0-9]+$ ]]; then
            report WARN "近 24 小时导入批次" "查询失败（表结构可能与本脚本预期不一致）"
        elif (( BAD_CNT == 0 )); then
            report PASS "近 24 小时导入批次" "没有失败/部分失败的导入批次"
        else
            # 带一条样本，方便直接定位：错误明细在 excel_import_error 表里
            BAD_SAMPLE="$(mysql_q "SELECT CONCAT(batch_no,'/',status) FROM \`${DB_NAME}\`.excel_import_task WHERE status IN ('FAILED','PARTIAL') AND created_at >= NOW() - INTERVAL 24 HOUR ORDER BY id DESC LIMIT 1;" || true)"
            BAD_SAMPLE="${BAD_SAMPLE//[[:space:]]/}"
            report WARN "近 24 小时导入批次" "${BAD_CNT} 个失败/部分失败批次（最近：${BAD_SAMPLE:-未知}），错误明细查 excel_import_error"
        fi
    fi
fi

# =============================================================
# 9. 默认口令/密钥告警
#    个人自用系统：默认值能跑起来，但一旦对外暴露就是「一键被接管」。
#    所以只 WARN 不 FAIL——不阻塞升级，但每次体检都会提醒，直到改掉。
#    ADMIN_PASSWORD 是任务里约定的名字；.env.example 里实际写的是 ADMIN_INIT_PASSWORD，
#    两个都看，避免「改了但体检还在报」或「没改却漏报」。
# =============================================================
DEFAULT_JWT="dev-secret-change-me-please-32chars-min"
DEFAULT_ADMIN="Admin@123456"
WEAK_ITEMS=""
JWT_VAL="$(env_get JWT_SECRET "")"
ADMIN_VAL="$(env_get ADMIN_PASSWORD "")"
[[ -n "$ADMIN_VAL" ]] || ADMIN_VAL="$(env_get ADMIN_INIT_PASSWORD "")"

if [[ "$JWT_VAL" == "$DEFAULT_JWT" ]]; then
    WEAK_ITEMS="JWT_SECRET 仍是默认值"
fi
if [[ "$ADMIN_VAL" == "$DEFAULT_ADMIN" ]]; then
    [[ -n "$WEAK_ITEMS" ]] && WEAK_ITEMS="${WEAK_ITEMS}；"
    WEAK_ITEMS="${WEAK_ITEMS}ADMIN_PASSWORD 仍是默认值"
fi
if [[ -z "$JWT_VAL" ]]; then
    [[ -n "$WEAK_ITEMS" ]] && WEAK_ITEMS="${WEAK_ITEMS}；"
    WEAK_ITEMS="${WEAK_ITEMS}JWT_SECRET 未配置"
fi

if [[ -n "$WEAK_ITEMS" ]]; then
    report WARN "默认口令/密钥" "${WEAK_ITEMS}（个人自用可接受，但对外暴露前务必改掉，改完 docker compose up -d --force-recreate backend 生效）"
else
    report PASS "默认口令/密钥" "JWT_SECRET 与管理员口令均已改为非默认值"
fi

# =============================================================
# 汇总
#   退出码规则：有 FAIL → 1（脚本/CI 能直接判断）；只有 WARN → 0。
# =============================================================
TOTAL=$((PASS_CNT + WARN_CNT + FAIL_CNT))
echo "--------------------------------------------------------------"
echo " 体检完成：${TOTAL} 项检查 —— ${PASS_CNT} 项通过 / ${WARN_CNT} 项警告 / ${FAIL_CNT} 项失败"
echo "--------------------------------------------------------------"

if (( FAIL_CNT > 0 )); then
    echo " 有 ${FAIL_CNT} 项失败，需要处理（见上面 [FAIL] 行）"
    exit 1
fi
if (( WARN_CNT > 0 )); then
    echo " 无失败项；${WARN_CNT} 项警告建议关注"
fi
exit 0
