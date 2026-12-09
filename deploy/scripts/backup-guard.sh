#!/usr/bin/env bash
# =============================================================
# 备份可恢复性巡检（backup-guard.sh）
#
# 用法：
#   ./backup-guard.sh                    # 巡检最新一对备份，输出全部检查项
#   ./backup-guard.sh --quiet            # 只输出 WARN/FAIL（给 cron 用）
#   ./backup-guard.sh --json             # 机器可读输出（给告警脚本解析）
#   ./backup-guard.sh --file <path>      # 指定某个数据库备份（恢复前想先验一下旧档）
#   ./backup-guard.sh --help
#
# 与另外两个脚本的分工（别重复造）：
#   backup.sh            生产备份。写的时候做 --verify（导入临时库数表），失败改名 .bad。
#   doctor.sh 第 7 项    管「新鲜度」：最近一次备份是不是超过 48 小时没跑了。
#   backup-guard.sh      管「完好性」：这份备份**现在**还能不能用来救命。
#
# 为什么需要它：
#   backup.sh --verify 验证的是「写完那一刻文件是对的」。而备份最典型的失效恰恰发生在之后：
#     · 磁盘静默损坏、被 rsync 截断、被人手工改过 —— 文件还在、大小还像，解压出来是垃圾；
#     · 附件包 tar 被截断 —— 数据库能恢复，现场照片全没了；
#     · 数据库和附件包不是同一时刻的一对（附件包丢了），恢复后照片全丢；
#     · 备份目录里躺着 .bad 却没人看见，下次清理时被当成有效备份统计。
#   这些都不是「备份没跑」，而是「备份跑了、看着也在，真要用时救不回来」。
#   本项目单人维护、没有值班，所以把这几项固定成一条命令，挂 cron 每天跑。
#
# 6 项检查：
#   1. 备份目录与最新一对备份是否存在（数据库 + 附件必须成对，缺一即 FAIL）
#   2. 数据库备份 gzip 完整性（gzip -t，能发现截断/损坏）
#   3. 附件包 tar 完整性（tar -tzf 能列出条目且文件数 > 0）
#   4. manifest.txt 记录的 sha256 与磁盘实际是否一致（抓静默损坏/被替换）
#   5. 数据库与附件的交叉校验：现库 file_info 行数 vs 包内文件数（容器活着才做）
#   6. 备份年龄 + .bad 残留
#
# 退出码：有 FAIL → 1；只有 WARN → 0；全 PASS → 0。
# 为什么不用 set -e：同 doctor.sh——一次跑完，把问题一次说清，而不是第一个错盖住后面。
# =============================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${DEPLOY_DIR}/.env"

# 与 backup.sh / doctor.sh / restore.sh 保持同一套容器名（以 docker-compose.yml 的 container_name 为准）
MYSQL_CONTAINER="vp-mysql"

QUIET=0
JSON=0
TARGET_SQL=""

usage() {
  cat <<'USAGE'
用法: ./backup-guard.sh [--quiet] [--json] [--file <数据库备份路径>]
  （不带参数 = 巡检最新一对备份）
  --quiet   只输出 WARN/FAIL 与最后的汇总（cron 里用，避免每天一封「一切正常」）
  --json    以 JSON 输出结果（给告警脚本解析）
  --file    指定某个 *.sql.gz 备份来巡检（会按文件名去找对应的 uploads 包）
  --help    显示本帮助

退出码: 有 FAIL → 1；只有 WARN 或全 PASS → 0
USAGE
}

# 参数只认这 4 个：拼错就报错退出，而不是静默按「巡检最新备份」跑
# （静默降级会让人以为验的是自己指定的那个档，实际验的是别的）
while [[ $# -gt 0 ]]; do
  case "$1" in
    --quiet) QUIET=1 ;;
    --json) JSON=1 ;;
    --file)
      shift
      TARGET_SQL="${1:-}"
      if [[ -z "$TARGET_SQL" ]]; then
        echo "[guard] ❌ --file 后面要跟一个备份文件路径" >&2
        exit 2
      fi
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[guard] ❌ 未知参数：$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

# -------------------------------------------------------------
# 读 .env 里的单个变量（只取值，不做 source）
#   理由同 doctor.sh：.env 是手写的，source 一个写坏的文件会让巡检脚本自己炸掉，
#   而巡检脚本必须比被检查的东西更结实。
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
# 环境变量优先于 .env，与 backup.sh 的 `${BACKUP_DIR:-...}` 保持一致
# （doctor.sh 那边是 .env 优先；这里跟 backup.sh 对齐，因为要巡检的就是 backup.sh 写出来的东西，
#   而且环境变量优先才能让「指向另一份备份做巡检」这种用法成立）
BACKUP_DIR="${BACKUP_DIR:-$(env_get BACKUP_DIR "${DEPLOY_DIR}/backups")}"
MANIFEST="${BACKUP_DIR}/manifest.txt"

# 年龄阈值：默认与 doctor.sh 的 48 小时对齐（那边只提示，这里超过 72 小时算故障）
WARN_HOURS="${BACKUP_WARN_HOURS:-48}"
FAIL_HOURS="${BACKUP_FAIL_HOURS:-72}"

PASS_CNT=0
WARN_CNT=0
FAIL_CNT=0
JSON_ITEMS=()

# -------------------------------------------------------------
# 输出与计数
#   PASS/WARN/FAIL 统一走 report()，「打印」和「计数」就不会脱节。
#   --quiet 只吞掉 PASS 行（问题行和汇总照常输出）。
# -------------------------------------------------------------
report() {
  local level="$1" name="$2" detail="${3:-}"
  case "$level" in
    PASS) PASS_CNT=$((PASS_CNT + 1)) ;;
    WARN) WARN_CNT=$((WARN_CNT + 1)) ;;
    FAIL) FAIL_CNT=$((FAIL_CNT + 1)) ;;
  esac
  if (( JSON == 1 )); then
    # 手工拼 JSON：不引入 jq 依赖，deploy 目录里跑的东西越少依赖越好
    local d="${detail//\\/\\\\}"
    d="${d//\"/\\\"}"
    JSON_ITEMS+=("{\"level\":\"${level}\",\"item\":\"${name}\",\"detail\":\"${d}\"}")
    return 0
  fi
  if (( QUIET == 1 )) && [[ "$level" == "PASS" ]]; then
    return 0
  fi
  if [[ -n "$detail" ]]; then
    printf '[%s] %s: %s\n' "$level" "$name" "$detail"
  else
    printf '[%s] %s\n' "$level" "$name"
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    printf 'NA'
  fi
}

# 从 <DB>_YYYYMMDD_HHMMSS.sql.gz 里取出时间戳部分
stamp_of_sql() {
  local b
  b="$(basename "$1")"
  b="${b#"${DB_NAME}"_}"
  printf '%s' "${b%.sql.gz}"
}

# 把 YYYYMMDD_HHMMSS 转成秒（跨平台：GNU date 与 busybox 都能吃 -d）
epoch_of_stamp() {
  local s="$1" y mo d h mi se
  [[ "$s" =~ ^([0-9]{4})([0-9]{2})([0-9]{2})_([0-9]{2})([0-9]{2})([0-9]{2})$ ]] || return 1
  y="${BASH_REMATCH[1]}"; mo="${BASH_REMATCH[2]}"; d="${BASH_REMATCH[3]}"
  h="${BASH_REMATCH[4]}"; mi="${BASH_REMATCH[5]}"; se="${BASH_REMATCH[6]}"
  # 10# 强制十进制，避免 "08"/"09" 被当八进制解析而报错
  date -d "${y}-${mo}-${d} ${h}:${mi}:${se}" +%s 2>/dev/null \
    || date -j -f "%Y-%m-%d %H:%M:%S" "${y}-${mo}-${d} ${h}:${mi}:${se}" +%s 2>/dev/null
}

# -------------------------------------------------------------
# 选目标备份
#   按**文件名里的时间戳**排序，不用 mtime：rsync -a / 解包 / 复制都会改 mtime，
#   按 mtime 找「最新」可能指到一个实际上更旧的档（backup.sh 的 GFS 清理也是这个理由）。
# -------------------------------------------------------------
if [[ -n "$TARGET_SQL" ]]; then
  LATEST_SQL="$TARGET_SQL"
else
  LATEST_SQL="$(ls -1 "${BACKUP_DIR}/${DB_NAME}_"*.sql.gz 2>/dev/null | sort -r | head -n1 || true)"
fi

# -------------------------------------------------------------
# 1. 备份目录与「成对」检查
# -------------------------------------------------------------
FILES_FILE=""
if [[ ! -d "$BACKUP_DIR" ]]; then
  report FAIL "备份目录" "不存在：${BACKUP_DIR}（从没跑过 backup.sh？）"
elif [[ -z "$LATEST_SQL" ]]; then
  report FAIL "最新备份" "${BACKUP_DIR} 里没有 ${DB_NAME}_*.sql.gz"
elif [[ ! -f "$LATEST_SQL" ]]; then
  report FAIL "最新备份" "文件不存在：${LATEST_SQL}"
else
  STAMP="$(stamp_of_sql "$LATEST_SQL")"
  FILES_FILE="${BACKUP_DIR}/uploads_${STAMP}.tar.gz"
  report PASS "最新备份" "$(basename "$LATEST_SQL")"

  # 附件包必须与数据库同一时刻成对存在：只有库、没有附件包，恢复后「这个人的现场照片」整屏空白，
  # 而且这种缺失在恢复前完全看不出来。
  if [[ -f "$FILES_FILE" ]]; then
    report PASS "附件包成对" "$(basename "$FILES_FILE")"
  else
    report FAIL "附件包成对" "缺少同一时刻的 $(basename "$FILES_FILE")（数据库能恢复，但现场照片/扫描件会全部丢失）"
    FILES_FILE=""
  fi
fi

# -------------------------------------------------------------
# 2. 数据库备份 gzip 完整性
#    gzip -t 会真的解压一遍并校验 CRC——能抓住截断、位翻转这类「文件在但内容坏」。
#    注意：它不能证明 SQL 能导入（那是 backup.sh --verify 的活），只证明字节是完整的一坨。
# -------------------------------------------------------------
if [[ -n "${LATEST_SQL:-}" && -f "$LATEST_SQL" ]]; then
  if gzip -t "$LATEST_SQL" 2>/dev/null; then
    report PASS "数据库 gzip 完整性" "$(basename "$LATEST_SQL")"
  else
    report FAIL "数据库 gzip 完整性" "$(basename "$LATEST_SQL") 解压校验失败（文件已损坏或被截断，这份备份不能用来恢复）"
  fi
fi

# -------------------------------------------------------------
# 3. 附件包 tar 完整性
#    tar -tzf 会完整读一遍并解压校验；同时数「文件条目」而不是「所有条目」，
#    因为包里必然有 uploads/ 这层目录，不排除目录的话空包也会数出 1。
# -------------------------------------------------------------
TAR_FILES=0
if [[ -n "$FILES_FILE" && -f "$FILES_FILE" ]]; then
  TAR_OUT="$(tar -tzf "$FILES_FILE" 2>/dev/null || true)"
  if [[ -z "$TAR_OUT" ]]; then
    report FAIL "附件包完整性" "$(basename "$FILES_FILE") 无法列出内容（tar 损坏或被截断）"
  else
    TAR_FILES="$(printf '%s\n' "$TAR_OUT" | grep -vc '/$' || true)"
    TAR_FILES="${TAR_FILES//[[:space:]]/}"
    if [[ ! "$TAR_FILES" =~ ^[0-9]+$ ]] || (( 10#$TAR_FILES == 0 )); then
      report FAIL "附件包完整性" "$(basename "$FILES_FILE") 里没有任何文件（空包，恢复后照片全丢）"
      TAR_FILES=0
    else
      report PASS "附件包完整性" "${TAR_FILES} 个文件"
    fi
  fi
fi

# -------------------------------------------------------------
# 4. manifest.txt 里的 sha256 与磁盘实际比对
#    manifest 由 backup.sh 在**写入时**记录 sha256，但从没人回头核对过。
#    这一项就是「回头核对」：文件被静默改过/截断过，这里会立刻报出来。
# -------------------------------------------------------------
manifest_sha_of() {
  # $1 = 文件名（basename）；返回 manifest 里该时间戳那一行的 sha256 列
  local fn="$1" line=""
  [[ -f "$MANIFEST" ]] || { printf ''; return 0; }
  line="$(awk -F'\t' -v s="${STAMP:-}" -v f="$fn" '$1==s && $2==f {print; exit}' "$MANIFEST" 2>/dev/null || true)"
  [[ -n "$line" ]] || { printf ''; return 0; }
  printf '%s' "$(printf '%s' "$line" | cut -f4)"
}

if [[ -n "${LATEST_SQL:-}" && -f "$LATEST_SQL" ]]; then
  if [[ ! -f "$MANIFEST" ]]; then
    report WARN "manifest 校验" "没有 ${MANIFEST}（备份可能不是用 backup.sh 做的，无法核对 sha256）"
  else
    REC_SHA="$(manifest_sha_of "$(basename "$LATEST_SQL")")"
    if [[ -z "$REC_SHA" ]]; then
      report WARN "manifest 校验" "manifest 里找不到 $(basename "$LATEST_SQL") 的记录"
    elif [[ "$REC_SHA" == "NA" ]]; then
      report WARN "manifest 校验" "manifest 记录的 sha256 是 NA（当时没算出摘要）"
    else
      ACT_SHA="$(sha256_of "$LATEST_SQL")"
      if [[ "$ACT_SHA" == "$REC_SHA" ]]; then
        report PASS "manifest 校验" "数据库备份 sha256 与写入时一致"
      else
        report FAIL "manifest 校验" "数据库备份 sha256 与写入时不一致（文件在落盘后被改动或损坏）"
      fi
    fi
  fi
fi

# -------------------------------------------------------------
# 5. 数据库与附件的交叉校验
#    这是唯一能发现「附件包是旧的、数据库是新的」这类错配的检查。
#    做法：拿现库 file_info 的行数，与包内文件数比。
#    注意这是**跨时间**比较（现库可能比备份新），所以阈值放宽：
#    包是空的而库里有记录 → FAIL；偏差超过一半 → WARN（提示备份可能过旧）。
#    容器没跑（比如在别的机器上做异地巡检）就跳过，并说明跳过了什么。
# -------------------------------------------------------------
if [[ -n "$FILES_FILE" && -f "$FILES_FILE" ]] && (( TAR_FILES > 0 )); then
  if command -v docker >/dev/null 2>&1 && docker exec "$MYSQL_CONTAINER" true >/dev/null 2>&1; then
    DB_FILES="$(docker exec -e MYSQL_PWD="$ROOT_PWD" "$MYSQL_CONTAINER" \
      mysql -uroot -N -B --default-character-set=utf8mb4 \
      -e "SELECT COUNT(*) FROM \`${DB_NAME}\`.file_info" 2>/dev/null || true)"
    DB_FILES="${DB_FILES//[[:space:]]/}"
    if [[ ! "$DB_FILES" =~ ^[0-9]+$ ]]; then
      report WARN "库与附件交叉校验" "查不到现库 file_info 行数（可能表名不同或权限不足），已跳过"
    else
      DB_N=$((10#$DB_FILES))
      TAR_N=$((10#$TAR_FILES))
      if (( DB_N == 0 && TAR_N > 0 )); then
        report WARN "库与附件交叉校验" "现库没有附件记录，但备份包里有 ${TAR_N} 个文件（包可能来自别的库）"
      elif (( TAR_N * 2 < DB_N )); then
        report WARN "库与附件交叉校验" "包内 ${TAR_N} 个文件 vs 现库 ${DB_N} 条记录，偏差过半（备份可能过旧，或附件没备份全）"
      else
        report PASS "库与附件交叉校验" "包内 ${TAR_N} 个文件 vs 现库 ${DB_N} 条记录"
      fi
    fi
  else
    report WARN "库与附件交叉校验" "MySQL 容器 ${MYSQL_CONTAINER} 未运行，跳过（这一项需要连现库比对）"
  fi
fi

# -------------------------------------------------------------
# 6. 备份年龄 + .bad 残留
#    年龄用文件名时间戳算，不用 mtime（理由同选目标那段）。
#    .bad 是 backup.sh 校验失败后留下的证据，不参与自动清理，但必须让人看见——
#    否则下次「我们有备份吗」的答案里会混进一份已知坏的档。
# -------------------------------------------------------------
if [[ -n "${STAMP:-}" ]]; then
  STAMP_EPOCH="$(epoch_of_stamp "$STAMP" || true)"
  NOW_EPOCH="$(date +%s)"
  if [[ -z "$STAMP_EPOCH" ]]; then
    report WARN "备份年龄" "无法从文件名解析时间戳：${STAMP}"
  else
    AGE_H=$(( (NOW_EPOCH - STAMP_EPOCH) / 3600 ))
    (( AGE_H < 0 )) && AGE_H=0
    if (( AGE_H >= FAIL_HOURS )); then
      report FAIL "备份年龄" "最新备份已 ${AGE_H} 小时前（阈值 ${FAIL_HOURS}）：定时任务大概率已经停了"
    elif (( AGE_H >= WARN_HOURS )); then
      report WARN "备份年龄" "最新备份已 ${AGE_H} 小时前（阈值 ${WARN_HOURS}）：确认 cron 是否还在跑"
    else
      report PASS "备份年龄" "${AGE_H} 小时前"
    fi
  fi
fi

BAD_LIST="$(ls -1 "${BACKUP_DIR}"/*.bad 2>/dev/null || true)"
if [[ -n "$BAD_LIST" ]]; then
  BAD_CNT="$(printf '%s\n' "$BAD_LIST" | wc -l | tr -d ' ')"
  report WARN "校验失败残留" "${BAD_CNT} 个 .bad 文件（已知坏的备份，请确认后手工删除）：$(printf '%s' "$BAD_LIST" | xargs -n1 basename 2>/dev/null | paste -sd' ' -)"
fi

# -------------------------------------------------------------
# 汇总
# -------------------------------------------------------------
if (( JSON == 1 )); then
  printf '{"pass":%d,"warn":%d,"fail":%d,"items":[' "$PASS_CNT" "$WARN_CNT" "$FAIL_CNT"
  for i in "${!JSON_ITEMS[@]}"; do
    (( i > 0 )) && printf ','
    printf '%s' "${JSON_ITEMS[$i]}"
  done
  printf ']}\n'
else
  printf '[guard] 汇总：PASS %d，WARN %d，FAIL %d\n' "$PASS_CNT" "$WARN_CNT" "$FAIL_CNT"
  if (( FAIL_CNT > 0 )); then
    printf '[guard] ❌ 有 %d 项失败：这份备份现在不能依赖，请先修好再谈「我们有备份」\n' "$FAIL_CNT"
  elif (( WARN_CNT > 0 )); then
    printf '[guard] ⚠️  有 %d 项提醒：备份可用，但有需要确认的地方\n' "$WARN_CNT"
  else
    printf '[guard] ✅ 全部通过：最新一对备份完整、成对、可解压\n'
  fi
fi

(( FAIL_CNT > 0 )) && exit 1
exit 0
