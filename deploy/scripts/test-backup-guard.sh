#!/usr/bin/env bash
# backup-guard.sh 的行为测试（用假备份目录，不碰真实数据）
#
# 跑法：bash deploy/scripts/test-backup-guard.sh
#
# 为什么要这个测试：backup-guard 的全部价值是「备份坏掉时它必须报错」。
# 一个永远 PASS 的巡检脚本比没有巡检更危险——它把「没检查」伪装成「检查过且没问题」。
# 所以这里重点验失败分支，而不只是正常路径。
set -uo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/backup-guard.sh"
PASS=0
FAIL=0

ok()   { PASS=$((PASS+1)); printf '  ✅ %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  ❌ %s\n' "$1"; }
check(){ if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1（期望 $3，实际 $2）"; fi; }
has()  { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1（输出里没有「$3」）"; printf '%s\n' "$2" | sed 's/^/      /'; fi; }
hasnt(){ if printf '%s' "$2" | grep -qF -- "$3"; then bad "$1（输出里不该有「$3」）"; else ok "$1"; fi; }

# 造一套假备份：DB_NAME=village_population
STAMP="$(date +%Y%m%d_%H%M%S)"
mkfixture() {
  local dir="$1" stamp="${2:-$STAMP}"
  rm -rf "$dir"; mkdir -p "$dir"
  printf 'CREATE TABLE person (id int);\n' | gzip > "${dir}/village_population_${stamp}.sql.gz"
  # 附件包里放 2 个文件（外加目录条目，验证「数文件不数目录」）
  local tmp; tmp="$(mktemp -d)"
  mkdir -p "${tmp}/uploads"
  printf 'photo1' > "${tmp}/uploads/a.jpg"
  printf 'photo2' > "${tmp}/uploads/b.jpg"
  tar -czf "${dir}/uploads_${stamp}.tar.gz" -C "$tmp" uploads
  rm -rf "$tmp"
  local sha size
  sha="$(sha256sum "${dir}/village_population_${stamp}.sql.gz" | awk '{print $1}')"
  size="$(wc -c < "${dir}/village_population_${stamp}.sql.gz" | tr -d ' ')"
  printf '# 时间戳\t文件名\t大小(字节)\tsha256\t校验结果\n' > "${dir}/manifest.txt"
  printf '%s\t%s\t%s\t%s\tYES\n' "$stamp" "village_population_${stamp}.sql.gz" "$size" "$sha" >> "${dir}/manifest.txt"
  printf '%s\t%s\t%s\t%s\tYES\n' "$stamp" "uploads_${stamp}.tar.gz" "0" "NA" >> "${dir}/manifest.txt"
}

run() { BACKUP_DIR="$1" bash "$SCRIPT" "${@:2}" 2>&1; }

echo "=== 1. 健康的一对备份 ==="
D="$(mktemp -d)"; mkfixture "$D"
OUT="$(run "$D")"; RC=$?
check "退出码为 0" "$RC" "0"
# 测试机通常没有 docker，交叉校验会降级成 WARN，所以这里不要求「全部通过」，
# 只要求「没有 FAIL」——FAIL 为 0 才是「备份可用」的真正判据
has "汇总里 FAIL 为 0" "$OUT" "FAIL 0"
has "数出 2 个附件文件（不含目录条目）" "$OUT" "2 个文件"
has "sha256 一致" "$OUT" "与写入时一致"
has "年龄 PASS" "$OUT" "小时前"

echo "=== 2. 数据库备份损坏（gzip CRC 不过） ==="
D="$(mktemp -d)"; mkfixture "$D"
printf 'garbage-not-gzip' > "$D/village_population_${STAMP}.sql.gz"
OUT="$(run "$D")"; RC=$?
check "退出码为 1" "$RC" "1"
has "报 gzip 完整性失败" "$OUT" "解压校验失败"
has "汇总有失败" "$OUT" "不能依赖"

echo "=== 3. 附件包缺失（不成对） ==="
D="$(mktemp -d)"; mkfixture "$D"
rm -f "$D/uploads_${STAMP}.tar.gz"
OUT="$(run "$D")"; RC=$?
check "退出码为 1" "$RC" "1"
has "报成对失败" "$OUT" "缺少同一时刻"
has "说明后果" "$OUT" "现场照片"

echo "=== 4. 附件包被截断 ==="
D="$(mktemp -d)"; mkfixture "$D"
head -c 100 "$D/uploads_${STAMP}.tar.gz" > "$D/cut" && mv "$D/cut" "$D/uploads_${STAMP}.tar.gz"
OUT="$(run "$D")"; RC=$?
check "退出码为 1" "$RC" "1"
has "报 tar 无法列出" "$OUT" "无法列出内容"

echo "=== 5. manifest 里的 sha256 与实际不符（文件被改过） ==="
D="$(mktemp -d)"; mkfixture "$D"
# 追加一行合法 SQL 但改动内容，使摘要变化；gzip 仍完整
{ printf 'CREATE TABLE extra (id int);\n'; } | gzip >> "$D/village_population_${STAMP}.sql.gz" 2>/dev/null || true
# 上面的 >> 会追加第二个 gzip 流，gzip -t 仍通过（多流合法），但 sha256 变了
OUT="$(run "$D")"; RC=$?
check "退出码为 1" "$RC" "1"
has "报 sha256 不一致" "$OUT" "与写入时不一致"

echo "=== 6. 没有 manifest ==="
D="$(mktemp -d)"; mkfixture "$D"; rm -f "$D/manifest.txt"
OUT="$(run "$D")"; RC=$?
check "退出码为 0（只是 WARN）" "$RC" "0"
has "提示无法核对" "$OUT" "无法核对 sha256"

echo "=== 7. 备份过期（文件名时间戳 100 小时前） ==="
D="$(mktemp -d)"
OLD="$(date -d '100 hours ago' +%Y%m%d_%H%M%S 2>/dev/null || date -v-100H +%Y%m%d_%H%M%S)"
mkfixture "$D" "$OLD"
OUT="$(run "$D")"; RC=$?
check "退出码为 1" "$RC" "1"
has "报备份年龄失败" "$OUT" "定时任务大概率已经停了"

echo "=== 8. .bad 残留 → WARN ==="
D="$(mktemp -d)"; mkfixture "$D"
printf 'broken' > "$D/village_population_20200101_000000.sql.gz.bad"
OUT="$(run "$D")"; RC=$?
check "退出码为 0（WARN 不算失败）" "$RC" "0"
has "报 .bad 残留" "$OUT" "个 .bad 文件"

echo "=== 9. --quiet 只在有问题时说话 ==="
D="$(mktemp -d)"; mkfixture "$D"
OUT="$(run "$D" --quiet)"; RC=$?
check "退出码为 0" "$RC" "0"
hasnt "健康时不输出 PASS 行" "$OUT" "[PASS]"
has "仍有汇总" "$OUT" "汇总"
OUT="$(run "$D" --quiet --file "$D/village_population_${STAMP}.sql.gz")"; RC=$?
check "--file 指定同一个档仍通过" "$RC" "0"

echo "=== 10. --json 输出可解析 ==="
D="$(mktemp -d)"; mkfixture "$D"
OUT="$(run "$D" --json)"; RC=$?
check "退出码为 0" "$RC" "0"
has "含 fail 字段" "$OUT" '"fail":0'
has "含 items 数组" "$OUT" '"items":['
# 不依赖 jq/python（部署机上未必有），做结构自检：首尾必须是 { }，且三类计数字段齐全
FIRST="${OUT:0:1}"; LAST="${OUT: -1}"
if [[ "$FIRST" == "{" && "$LAST" == "}" ]]; then ok "首尾是花括号"; else bad "首尾不是花括号（首=$FIRST 尾=$LAST）"; fi
for k in '"pass":' '"warn":' '"fail":' '"items":['; do
  has "字段 $k 存在" "$OUT" "$k"
done
# 每条 item 必须是 {"level":...,"item":...,"detail":...} 三段结构
N_LEVEL="$(printf '%s' "$OUT" | grep -o '"level":' | wc -l | tr -d ' ')"
N_ITEM="$(printf '%s' "$OUT" | grep -o '"item":' | wc -l | tr -d ' ')"
N_DETAIL="$(printf '%s' "$OUT" | grep -o '"detail":' | wc -l | tr -d ' ')"
check "level/item/detail 三段数量一致" "$N_LEVEL/$N_ITEM/$N_DETAIL" "$N_LEVEL/$N_LEVEL/$N_LEVEL"
check "条目数与 items 长度一致（7 项检查）" "$N_LEVEL" "7"

echo "=== 11. 未知参数要报错而不是静默跑 ==="
D="$(mktemp -d)"; mkfixture "$D"
OUT="$(run "$D" --bogus)"; RC=$?
check "退出码为 2" "$RC" "2"
has "报未知参数" "$OUT" "未知参数"

echo "=== 12. 备份目录不存在 ==="
OUT="$(BACKUP_DIR="/nonexistent/$$" bash "$SCRIPT" 2>&1)"; RC=$?
check "退出码为 1" "$RC" "1"
has "报目录不存在" "$OUT" "不存在"

printf '\n[test] 结果：PASS %d，FAIL %d\n' "$PASS" "$FAIL"
(( FAIL > 0 )) && exit 1
exit 0
