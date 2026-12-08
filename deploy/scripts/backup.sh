#!/usr/bin/env bash
# =============================================================
# 备份脚本（数据库 + 附件，两份必须成对）
#
# 用法：
#   ./backup.sh              # 备份（与老版本行为一致），并按 GFS 策略清理旧备份
#   ./backup.sh --verify     # 备份后立刻把 SQL 恢复到临时库自检（升级前/定时任务建议加）
#   ./backup.sh --help
#
# 输出：
#   backups/<MYSQL_DATABASE>_YYYYMMDD_HHMMSS.sql.gz   —— 数据库
#   backups/uploads_YYYYMMDD_HHMMSS.tar.gz            —— 附件（现场照片/合同扫描件）
#   backups/manifest.txt                              —— 每次备份追加一行（时间戳/文件名/大小/sha256/校验结果）
#
# 为什么必须一起备份：附件的**归属信息在数据库里**（file_info 的 biz_type/biz_id
# 决定这张照片是谁的）。只备份图片，恢复到别的机器上就只剩下一堆文件，
# 「这个人的现场照片」这一屏会是空的；只备份数据库，则照片文件全部丢失、找不回来。
#
# 本次改造的四个约定（每条都对应一个曾经踩过/迟早会踩的坑）：
#   1) 原子落盘：先写 <最终文件名>.tmp，成功后再 mv 成正式名字。中途失败就删掉 .tmp
#      并非零退出——半个 gzip 文件看起来也是「一个备份」，只有真去恢复时才会发现坏了。
#   2) --verify：把刚写好的 SQL 导入临时库 _verify_<时间戳>，数表数量 + 查 person，
#      验证失败就把该文件改名成 .bad 并以非零退出，避免「备份存在但不可恢复」。
#   3) GFS 保留：最近 7 天 + 4 周 + 12 月，用**文件名里的时间戳**判断，不用 mtime
#      （rsync -a / 解包 / 复制到别处都会改 mtime，按 mtime 删会误删或误留）。
#   4) 异地副本可选：配了 BACKUP_RCLONE_REMOTE 就 rclone 推一份；没配或没装 rclone
#      只打印一行提示并继续——备份本身成功，不应该因为异地链路抖一下就整体失败
#      （update.sh 会把 backup.sh 的非零退出当成「不能升级」）。
#
# 建议通过 crontab 定期执行，并把 backups 目录同步到独立存储（另一台机器/NAS/移动硬盘）。
# =============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# 允许用环境变量覆盖备份目录（默认 deploy/backups）；doctor.sh 读的是同一个默认值
BACKUP_DIR="${BACKUP_DIR:-${DEPLOY_DIR}/backups}"
# 与 docker-compose.yml 的 container_name 一致（改 compose 时这里要一起改）
CONTAINER="vp-mysql"

ENV_FILE="${DEPLOY_DIR}/.env"

usage() {
  cat <<'USAGE'
用法: ./backup.sh [--verify]
  （不带参数 = 备份数据库 + 附件，并按 GFS 策略清理旧备份）
  --verify  备份完成后把 SQL 恢复到临时库自检，失败则把备份改名 .bad 并以非零退出
  --help    显示本帮助
USAGE
}

# ---- 参数解析：只认 --verify / --help，其余一律报错退出（避免拼错参数却静默按老行为跑）----
DO_VERIFY=0
for arg in "$@"; do
  case "$arg" in
    --verify) DO_VERIFY=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "[backup] ❌ 未知参数：$arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# 从 .env 读取数据库名、root 密码与附件目录
if [[ -f "$ENV_FILE" ]]; then
  set -a; source "$ENV_FILE"; set +a
fi
DB_NAME="${MYSQL_DATABASE:-village_population}"
ROOT_PWD="${MYSQL_ROOT_PASSWORD:?缺少 MYSQL_ROOT_PASSWORD，请在 .env 中配置}"

# 附件目录：宿主机上的真实路径，与 docker-compose.yml 里的绑载保持一致。
# 相对路径按 deploy/ 解析（compose 的相对路径也是这个基准）。
UPLOAD_HOST_DIR="${UPLOAD_DIR_HOST:-./data/uploads}"
if [[ "$UPLOAD_HOST_DIR" != /* ]]; then
  # ${...#./} 只是把 "./data/uploads" 拼成 "deploy/data/uploads" 而不是 "deploy/./data/uploads"，
  # 纯为了日志和 manifest 里的路径好看、好复制
  UPLOAD_HOST_DIR="${DEPLOY_DIR}/${UPLOAD_HOST_DIR#./}"
fi

# ---- 保留策略参数（GFS）----
# 都做成可覆盖，且做一次整数校验：这些值会进 (( )) 算术，写错会让脚本直接报语法错。
GFS_DAILY="${BACKUP_GFS_DAILY:-7}"
GFS_WEEKLY="${BACKUP_GFS_WEEKLY:-4}"
GFS_MONTHLY="${BACKUP_GFS_MONTHLY:-12}"
# 24 小时内的备份一律保留：update.sh 会在升级前调一次 backup.sh，
# 若同一天连跑两次升级，纯 GFS 会把「上一次升级前」那份当成「当天较早的备份」删掉，
# 而那恰恰是最该留的一份。多留一天的成本远小于丢一份升级前快照。
GFS_MIN_AGE_HOURS="${BACKUP_GFS_MIN_AGE_HOURS:-24}"
for _v in GFS_DAILY GFS_WEEKLY GFS_MONTHLY GFS_MIN_AGE_HOURS; do
  if [[ ! "${!_v}" =~ ^[0-9]+$ ]]; then
    echo "[backup] ⚠️  ${_v}=${!_v} 不是整数，已回退默认值" >&2
    case "$_v" in
      GFS_DAILY) GFS_DAILY=7 ;;
      GFS_WEEKLY) GFS_WEEKLY=4 ;;
      GFS_MONTHLY) GFS_MONTHLY=12 ;;
      GFS_MIN_AGE_HOURS) GFS_MIN_AGE_HOURS=24 ;;
    esac
  fi
done

# BACKUP_KEEP_DAYS 是旧版本的「按天数删」，已废弃；这里显式提示，避免以为它还在生效
if [[ -n "${BACKUP_KEEP_DAYS:-}" ]]; then
  echo "[backup] ⚠️  BACKUP_KEEP_DAYS=${BACKUP_KEEP_DAYS} 已不再使用（改为 GFS：天/周/月），该变量可以删掉"
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y%m%d_%H%M%S)"
OUT_FILE="${BACKUP_DIR}/${DB_NAME}_${STAMP}.sql.gz"
FILES_FILE="${BACKUP_DIR}/uploads_${STAMP}.tar.gz"
# 先写同目录临时文件，成功后再 mv 原子落盘：中途失败不会留下半截的“备份”。
# 注意 .tmp 后缀不会被 GFS 清理和 manifest 认成备份（它们的文件名模式都以 .gz 结尾），
# 所以万一被 kill -9 留下一个 .tmp，也只是个垃圾文件，不会被误当成有效备份。
DB_TMP="${OUT_FILE}.tmp"
FILES_TMP="${FILES_FILE}.tmp"

# ---- docker compose 调用方式（与 healthcheck.sh 保持一致）----
DC=(docker compose -f "${DEPLOY_DIR}/docker-compose.yml")
if [[ -f "$ENV_FILE" ]]; then
  DC+=(--env-file "$ENV_FILE")
fi

# 临时校验库：非空表示「可能已建出来」，退出时必须 DROP
VERIFY_DB=""

# 在 mysql 服务里执行一条 SQL（-T 关掉伪终端，管道/脚本里必须）
verify_sql() {
  "${DC[@]}" exec -T -e MYSQL_PWD="$ROOT_PWD" mysql \
    mysql -uroot -N -B --default-character-set=utf8mb4 -e "$1"
}

# 把备份流式导入指定库
verify_import() {
  gunzip -c "$OUT_FILE" \
    | "${DC[@]}" exec -T -e MYSQL_PWD="$ROOT_PWD" mysql \
        mysql -uroot --default-character-set=utf8mb4 "$1"
}

# 删除临时校验库。trap 里也会调，所以先清空 VERIFY_DB 再 DROP，避免重复/递归触发。
drop_verify_db() {
  local db="$VERIFY_DB"
  [[ -n "$db" ]] || return 0
  VERIFY_DB=""
  if ! verify_sql "DROP DATABASE IF EXISTS \`${db}\`" >/dev/null 2>&1; then
    echo "[backup] ⚠️  临时校验库 ${db} 删除失败，请手动执行：DROP DATABASE \`${db}\`;" >&2
  fi
}

cleanup_tmp() {
  rm -f "$DB_TMP" "$FILES_TMP"
}

# EXIT trap 统一收尾：无论成功、失败、set -e 触发还是 Ctrl-C，都会走到这里。
# （bash 在收到 INT/TERM 时也会执行 EXIT trap，所以临时库不会残留。）
# 注意 trap 里不要 exit，否则会覆盖真实的退出码。
on_exit() {
  drop_verify_db
  cleanup_tmp
}
trap on_exit EXIT

# 清理上次被 kill -9 留下的 .tmp（只清 1 天以前的，绝不会碰到正在跑的那份）
find "$BACKUP_DIR" -maxdepth 1 -name '*.tmp' -mtime +1 -delete 2>/dev/null || true

echo "[backup] 1/2 备份数据库 ${DB_NAME} ..."
# 通过 MYSQL_PWD 环境变量传密码，避免密码出现在进程命令行（ps 可见）
if ! docker exec -e MYSQL_PWD="$ROOT_PWD" "$CONTAINER" \
  mysqldump -uroot --single-transaction --quick --routines --triggers "$DB_NAME" \
  | gzip > "$DB_TMP"; then
  echo "[backup] ❌ 数据库备份失败（mysqldump/gzip 非零退出），已删除半成品 $DB_TMP" >&2
  exit 1
fi
# mv 是同目录 rename，原子：要么看到旧名字，要么看到完整的新文件，不会看到半截
mv -f "$DB_TMP" "$OUT_FILE"
echo "[backup]     完成：$OUT_FILE ($(du -h "$OUT_FILE" | cut -f1))"

echo "[backup] 2/2 备份附件目录 $UPLOAD_HOST_DIR ..."
if [[ -d "$UPLOAD_HOST_DIR" ]]; then
  # -C 到父目录再打包，包里就是 uploads/ 这一层，恢复时解到哪都不会散落一地
  if ! tar -czf "$FILES_TMP" -C "$(dirname "$UPLOAD_HOST_DIR")" "$(basename "$UPLOAD_HOST_DIR")"; then
    echo "[backup] ❌ 附件打包失败，已删除半成品 $FILES_TMP" >&2
    exit 1
  fi
  mv -f "$FILES_TMP" "$FILES_FILE"
  COUNT="$(find "$UPLOAD_HOST_DIR" -type f | wc -l | tr -d ' ')"
  echo "[backup]     完成：$FILES_FILE（$COUNT 个文件，$(du -h "$FILES_FILE" | cut -f1)）"
else
  echo "[backup]     跳过：目录还不存在（还没上传过附件），绑载路径：$UPLOAD_HOST_DIR"
fi

# =============================================================
# manifest.txt：每次备份追加两行（数据库 + 附件），方便日后核对
# 「这个文件是不是当初那份」——sha256 是唯一能证明的办法。
# 列：时间戳 <TAB> 文件名 <TAB> 大小(字节) <TAB> sha256 <TAB> 校验结果(YES/NO/SKIP)
# 定义放在这里（--verify 之前），因为校验失败分支也要写一行 verified=NO 再退出。
# =============================================================
MANIFEST="${BACKUP_DIR}/manifest.txt"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "NA"
  fi
}

manifest_add() {
  local f="$1" result="$2" size sha
  [[ -f "$f" ]] || return 0
  size="$(wc -c < "$f" | tr -d ' ')"
  sha="$(sha256_of "$f")"
  if [[ ! -f "$MANIFEST" ]]; then
    printf '# 时间戳\t文件名\t大小(字节)\tsha256\t校验结果\n' >> "$MANIFEST"
  fi
  printf '%s\t%s\t%s\t%s\t%s\n' "$STAMP" "$(basename "$f")" "$size" "${sha:-NA}" "$result" >> "$MANIFEST"
}

# =============================================================
# --verify：把刚写好的 SQL 恢复到临时库，实测「这份文件真的能恢复」
# 校验点：临时库里至少 10 张表（V001 就建了 20+ 张，明显少于这个数说明导入被截断）
#         + person 表能查出 COUNT(*)（核心业务表存在且可读）
# 临时库名带时间戳，绝不碰业务库；无论成功失败都由 trap 保证 DROP。
# 前提：MySQL 未开 GTID（compose 里的 mysql:8.0 没设 gtid_mode，默认 OFF）。
#       若将来开了 GTID，dump 里会带 SET @@GLOBAL.GTID_PURGED，导入会报错而误判备份为坏，
#       那时要给 mysqldump 加 --set-gtid-purged=OFF。
# =============================================================
VERIFY_RESULT="SKIP"
if [[ "$DO_VERIFY" -eq 1 ]]; then
  VERIFY_DB="_verify_${STAMP}"
  echo "[backup] 校验：把 $(basename "$OUT_FILE") 导入临时库 ${VERIFY_DB} ..."
  VERIFY_RESULT="NO"
  if ! verify_sql "CREATE DATABASE \`${VERIFY_DB}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"; then
    # 建库都没成功，没有东西可 DROP，清空标记避免 trap 打无关告警
    VERIFY_DB=""
    echo "[backup] ❌ 临时库创建失败（检查 mysql 服务是否在跑、root 密码是否正确）" >&2
  elif ! verify_import "$VERIFY_DB"; then
    echo "[backup] ❌ 导入临时库失败（备份文件可能被截断/损坏）" >&2
  else
    TBL_CNT="$(verify_sql "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${VERIFY_DB}'" 2>/dev/null || true)"
    TBL_CNT="${TBL_CNT//[[:space:]]/}"
    PERSON_CNT="$(verify_sql "SELECT COUNT(*) FROM \`${VERIFY_DB}\`.person" 2>/dev/null || true)"
    PERSON_CNT="${PERSON_CNT//[[:space:]]/}"
    if [[ ! "$TBL_CNT" =~ ^[0-9]+$ ]]; then
      echo "[backup] ❌ 校验失败：查不到临时库的表数量（输出：${TBL_CNT:-空}）" >&2
    elif (( 10#$TBL_CNT < 10 )); then
      # 10# 强制十进制：[[ "08" -lt 10 ]] 会按八进制解析而报 "value too great for base"
      echo "[backup] ❌ 校验失败：临时库只有 ${TBL_CNT} 张表（期望 >= 10），导入可能不完整" >&2
    elif [[ ! "$PERSON_CNT" =~ ^[0-9]+$ ]]; then
      echo "[backup] ❌ 校验失败：person 表 COUNT(*) 查不出来（输出：${PERSON_CNT:-空}）" >&2
    else
      VERIFY_RESULT="YES"
      echo "[backup]     校验通过：${TBL_CNT} 张表，person ${PERSON_CNT} 行"
    fi
  fi
  # 校验完立刻删临时库（trap 只是兜底）
  drop_verify_db
  if [[ "$VERIFY_RESULT" != "YES" ]]; then
    BAD_FILE="${OUT_FILE}.bad"
    if mv -f "$OUT_FILE" "$BAD_FILE"; then
      echo "[backup] ❌ 已把本次数据库备份标记为 .bad：$(basename "$BAD_FILE")（不会被当成有效备份）" >&2
    else
      BAD_FILE="$OUT_FILE"
      echo "[backup] ❌ 标记 .bad 失败，请手动处理：$OUT_FILE" >&2
    fi
    # 附件包不删：照片本身没坏，留着还能人工抢救；但要明确告警「这一对不成对」
    echo "[backup] ⚠️  附件包 $(basename "$FILES_FILE") 已保留，但数据库备份不可用，请勿把这一对当作有效备份" >&2
    manifest_add "$BAD_FILE" "NO"
    manifest_add "$FILES_FILE" "SKIP"
    echo "[backup] ❌ 本次备份校验未通过，退出码 1（旧备份与清理逻辑都没有执行）" >&2
    exit 1
  fi
fi

# manifest 追加两行（数据库 + 附件）。函数定义在上方「manifest.txt」小节，
# 之所以提前定义：--verify 失败的分支里也要写一行 verified=NO，而那条路径在 exit 之前。
manifest_add "$OUT_FILE" "$VERIFY_RESULT"
manifest_add "$FILES_FILE" "SKIP"
echo "[backup] manifest 已追加：$MANIFEST"

# =============================================================
# 异地副本（可选）
# 未配置 / 没装 rclone → 只打印一行提示并继续，绝不因此失败：
# 本地备份已经落盘，而 update.sh 把 backup.sh 的非零退出当作「禁止升级」，
# 让异地链路抖动去阻塞升级是更糟的选择。
# 想「异地失败就失败」的话设 BACKUP_RCLONE_STRICT=1。
# =============================================================
RCLONE_OK=1
# 区分「跳过」和「推送成功」：两者退出码都是 0（不能因为没配异地备份就阻塞升级），
# 但收尾提示必须说清楚，否则运维会以为备份已经异地冗余了
RCLONE_SKIPPED=0
remote_copy() {
  local remote="${BACKUP_RCLONE_REMOTE:-}" f failed=0
  if [[ -z "$remote" ]]; then
    echo "[backup] 未配置异地备份（BACKUP_RCLONE_REMOTE），跳过"
    RCLONE_SKIPPED=1
    return 0
  fi
  if ! command -v rclone >/dev/null 2>&1; then
    echo "[backup] 未配置异地备份（BACKUP_RCLONE_REMOTE=${remote}），跳过：本机没有 rclone 命令" >&2
    RCLONE_SKIPPED=1
    return 0
  fi
  for f in "$OUT_FILE" "$FILES_FILE"; do
    [[ -f "$f" ]] || continue
    if rclone copy "$f" "$remote" 2>/dev/null; then
      echo "[backup]     异地副本已推送：$(basename "$f") → ${remote}"
    else
      echo "[backup] ⚠️  异地副本推送失败：$(basename "$f") → ${remote}（本地备份仍然有效）" >&2
      failed=1
    fi
  done
  return "$failed"
}

if ! remote_copy; then
  RCLONE_OK=0
  if [[ "${BACKUP_RCLONE_STRICT:-0}" == "1" ]]; then
    echo "[backup] ❌ BACKUP_RCLONE_STRICT=1 且异地副本失败，按失败退出" >&2
    exit 1
  fi
fi

# 旧的「远端目录校验」仍然保留（老部署可能已经配了挂载好的独立存储）：
# 配了 BACKUP_REMOTE_DIR 就要求本次两份文件都在里面，否则中止清理，
# 避免「本地删了、远端其实没有」。
if [[ -n "${BACKUP_REMOTE_DIR:-}" ]]; then
  if [[ ! -d "$BACKUP_REMOTE_DIR" || ! -r "$BACKUP_REMOTE_DIR" ]]; then
    echo "[backup] ❌ BACKUP_REMOTE_DIR 不可读：${BACKUP_REMOTE_DIR}；已中止清理旧备份" >&2
    exit 1
  fi
  if [[ ! -f "${BACKUP_REMOTE_DIR%/}/$(basename "$OUT_FILE")" || ! -f "${BACKUP_REMOTE_DIR%/}/$(basename "$FILES_FILE")" ]]; then
    echo "[backup] ❌ 远端缺少本次时间戳文件 $(basename "$OUT_FILE") / $(basename "$FILES_FILE")；已中止清理旧备份" >&2
    exit 1
  fi
  echo "[backup] 远端校验通过：${BACKUP_REMOTE_DIR}，将继续清理本地旧备份"
else
  echo "[backup] ⚠️  未配置 BACKUP_REMOTE_DIR：无法校验远端副本，以下仅按本地保留策略清理"
fi

# =============================================================
# GFS 保留策略（替代原来的 find -mtime 简单删除）
#
# 为什么按文件名时间戳而不按 mtime：备份目录会被 rsync/scp/解包/复制，
# 这些操作都会把 mtime 改成「复制那一刻」，按 mtime 判断就会出现
# 「刚复制过来的半年前的备份被当成新的留下、真正新的被删」。
#
# 保留集合 = 下面三者的并集（每组备份以时间戳为单位，数据库与附件同生同灭）：
#   日：最近 GFS_DAILY(7) 个「有备份的日期」，每天保留最新的那一个
#   周：最近 GFS_WEEKLY(4) 个 ISO 周，每周保留最后一个（周备份）
#   月：最近 GFS_MONTHLY(12) 个月，每月保留最后一个（月备份）
# 额外安全网：GFS_MIN_AGE_HOURS(24) 小时内的备份一律不删（见上面 update.sh 的说明）。
# =============================================================

# 从文件名解析时间戳：<DB>_YYYYMMDD_HHMMSS.sql.gz / uploads_YYYYMMDD_HHMMSS.tar.gz
stamp_of() {
  local b
  b="$(basename "$1")"
  if [[ "$b" =~ ^uploads_([0-9]{8}_[0-9]{6})\.tar\.gz$ ]]; then
    echo "${BASH_REMATCH[1]}"
    return 0
  fi
  if [[ "$b" =~ _([0-9]{8}_[0-9]{6})\.sql\.gz$ ]]; then
    echo "${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

# 输出「所有备份时间戳」，升序去重（数据库与附件共用同一时间戳集合）
collect_stamps() {
  local f s
  for f in "$BACKUP_DIR/${DB_NAME}_"*.sql.gz "$BACKUP_DIR"/uploads_*.tar.gz; do
    [[ -e "$f" ]] || continue
    s="$(stamp_of "$f" || true)"
    [[ -n "$s" ]] || continue
    echo "$s"
  done | sort -u
}

# YYYYMMDD → ISO 年-周（2026-W50）。date 不支持 -d 时返回非零，调用方降级处理。
week_key_of() {
  local d="$1" out
  out="$(date -d "${d:0:4}-${d:4:2}-${d:6:2}" +%G-W%V 2>/dev/null)" || return 1
  [[ -n "$out" ]] || return 1
  echo "$out"
}

# 取数组末尾 N 个元素的下标（「最近 N 天/周/月」）
tail_indices() {
  local total="$1" n="$2" i start
  start=$(( total > n ? total - n : 0 ))
  for (( i = start; i < total; i++ )); do
    echo "$i"
  done
}

apply_gfs_retention() {
  local -a STAMPS=()
  local s d wk mk
  mapfile -t STAMPS < <(collect_stamps)
  if [[ "${#STAMPS[@]}" -eq 0 ]]; then
    echo "[backup] GFS：备份目录里还没有可统计的历史备份，跳过清理"
    return 0
  fi

  # 按「天 / 周 / 月」聚合，只记每组最新（最后）一个时间戳。
  # STAMPS 已升序，所以后写的覆盖先写的 = 该组最后一个。
  # 这里用 `declare -A A B` 而不是 `declare -A A=()`：后者在 bash 4.2（CentOS 7 默认）
  # 会报 "empty compound assignment"，而函数内的 declare 本身就是局部变量，够用了。
  declare -A DAY_NEWEST WEEK_NEWEST MONTH_NEWEST KEEP
  local -a DAYS=() WEEKS=() MONTHS=()
  local week_broken=0
  for s in "${STAMPS[@]}"; do
    d="${s:0:8}"
    if [[ -z "${DAY_NEWEST[$d]:-}" ]]; then DAYS+=("$d"); fi
    DAY_NEWEST[$d]="$s"
    if wk="$(week_key_of "$d")"; then
      if [[ -z "${WEEK_NEWEST[$wk]:-}" ]]; then WEEKS+=("$wk"); fi
      WEEK_NEWEST[$wk]="$s"
    else
      week_broken=1
    fi
    mk="${d:0:6}"
    if [[ -z "${MONTH_NEWEST[$mk]:-}" ]]; then MONTHS+=("$mk"); fi
    MONTH_NEWEST[$mk]="$s"
  done

  local i
  while read -r i; do
    [[ -n "$i" ]] || continue
    KEEP["${DAY_NEWEST[${DAYS[$i]}]}"]=1
  done < <(tail_indices "${#DAYS[@]}" "$GFS_DAILY")
  while read -r i; do
    [[ -n "$i" ]] || continue
    KEEP["${WEEK_NEWEST[${WEEKS[$i]}]}"]=1
  done < <(tail_indices "${#WEEKS[@]}" "$GFS_WEEKLY")
  while read -r i; do
    [[ -n "$i" ]] || continue
    KEEP["${MONTH_NEWEST[${MONTHS[$i]}]}"]=1
  done < <(tail_indices "${#MONTHS[@]}" "$GFS_MONTHLY")

  if [[ "$week_broken" -eq 1 ]]; then
    echo "[backup] ⚠️  有备份时间戳解析不出 ISO 周（或本机 date 不支持 -d）：周备份一档降级（仅按天/月保留）" >&2
  fi

  # 24 小时安全网：低于这个时间戳的一律不删
  local cutoff=""
  cutoff="$(date -d "-${GFS_MIN_AGE_HOURS} hours" +%Y%m%d_%H%M%S 2>/dev/null || true)"
  if [[ -z "$cutoff" ]]; then
    echo "[backup] ⚠️  取不到 ${GFS_MIN_AGE_HOURS} 小时前的时间戳，本次不做 24 小时保护（仍按 GFS 保留）" >&2
  fi

  local -a TO_DELETE=()
  for s in "${STAMPS[@]}"; do
    if [[ -n "${KEEP[$s]:-}" ]]; then
      continue
    fi
    # 时间戳同为 YYYYMMDD_HHMMSS 定长格式，字符串比较即时间先后
    if [[ -n "$cutoff" && ! "$s" < "$cutoff" ]]; then
      continue
    fi
    TO_DELETE+=("$s")
  done

  if [[ "${#TO_DELETE[@]}" -eq 0 ]]; then
    echo "[backup] GFS：无需清理（保留 ${#STAMPS[@]} 组备份，规则：最近 ${GFS_DAILY} 天 / ${GFS_WEEKLY} 周 / ${GFS_MONTHLY} 月 + ${GFS_MIN_AGE_HOURS} 小时内全留）"
    return 0
  fi

  # 先列清单再删：删备份是不可逆操作，日志里必须能看出「删了哪些」
  echo "[backup] GFS 将删除以下 ${#TO_DELETE[@]} 组旧备份（保留最近 ${GFS_DAILY} 天 / ${GFS_WEEKLY} 周 / ${GFS_MONTHLY} 月）："
  local f
  for s in "${TO_DELETE[@]}"; do
    for f in "$BACKUP_DIR/${DB_NAME}_${s}.sql.gz" "$BACKUP_DIR/uploads_${s}.tar.gz"; do
      if [[ -f "$f" ]]; then
        echo "[backup]     - $(basename "$f")"
      fi
    done
  done

  local deleted=0
  for s in "${TO_DELETE[@]}"; do
    for f in "$BACKUP_DIR/${DB_NAME}_${s}.sql.gz" "$BACKUP_DIR/uploads_${s}.tar.gz"; do
      if [[ -f "$f" ]]; then
        if rm -f "$f"; then
          deleted=$((deleted + 1))
        else
          echo "[backup] ⚠️  删除失败：$f（清理不影响本次备份结果）" >&2
        fi
      fi
    done
  done
  echo "[backup] GFS 清理完成：删除 ${deleted} 个文件"

  # .bad 文件是「校验失败」的证据，不参与自动清理，但要让运维看到
  local bads
  bads="$(ls -1 "$BACKUP_DIR"/*.bad 2>/dev/null || true)"
  if [[ -n "$bads" ]]; then
    echo "[backup] ⚠️  备份目录里有校验失败的 .bad 文件（不会自动删除，请人工确认后处理）：" >&2
    printf '%s\n' "$bads" | while read -r f; do echo "[backup]     - $(basename "$f")" >&2; done
  fi
  return 0
}

apply_gfs_retention

# 异地副本结果先说清楚：推成功了就不必再吓人；没配/没装 rclone 才强调「本地不是异地」
if [[ "$RCLONE_OK" -ne 1 ]]; then
  echo "[backup] ⚠️  异地副本：本次推送失败，请手动补一次（本地备份仍然有效）"
elif [[ "$RCLONE_SKIPPED" -eq 1 ]]; then
  echo "[backup] ⚠️  异地副本：未配置 BACKUP_RCLONE_REMOTE 或本机没有 rclone，本次没有异地副本"
else
  echo "[backup] ✅ 异地副本：已推送到 ${BACKUP_RCLONE_REMOTE:-}"
fi

ls -lh "$OUT_FILE" 2>/dev/null || true
ls -lh "$FILES_FILE" 2>/dev/null || true

if [[ "$RCLONE_SKIPPED" -eq 1 ]]; then
  echo "[backup] ⚠️  警告：本地备份不是异地备份！请务必立即把本次两份文件复制到独立存储"
  echo "[backup]       （另一台机器/NAS/移动硬盘），或配置 BACKUP_RCLONE_REMOTE 让脚本自动推送"
fi

# 显式 exit 0：脚本最后一条命令若是失败的 && 列表，退出码会变成 1，
# 而 update.sh 会把 backup.sh 的非零退出当成「备份失败，禁止升级」。
exit 0
