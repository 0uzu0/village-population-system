#!/usr/bin/env bash
# =============================================================
# 健康检查脚本
# 用法：./healthcheck.sh
# 检查 frontend、backend、mysql 三个容器健康状态 + HTTP 探测
# HTTP 端口自动取 .env 中的 HTTP_PORT（默认 80）
# =============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$DEPLOY_DIR/.env"

# 读取 HTTP_PORT（与 docker-compose.yml 的端口映射保持一致）
HTTP_PORT="80"
if [ -f "$ENV_FILE" ]; then
  # 末尾的 `|| true` 不能省：脚本开了 set -o pipefail，而 .env 里没有 HTTP_PORT 行
  # （老部署很常见，端口默认 80）时 grep 的退出码是 1，会让整条管道返回 1，
  # 叠加 set -e 就会让脚本在没有任何输出的情况下静默 exit 1 —— update.sh 正是靠退出码
  # 判断健康与否，会把它误判成「服务不健康」并触发回滚。这里失败时必须回落到默认 80。
  HTTP_PORT="$(grep -E '^HTTP_PORT=' "$ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" || true)"
  HTTP_PORT="${HTTP_PORT:-80}"
fi

DC=(docker compose -f "$DEPLOY_DIR/docker-compose.yml")
[ -f "$ENV_FILE" ] && DC+=(--env-file "$ENV_FILE")

echo "===== 容器状态 ====="
"${DC[@]}" ps

echo ""
echo "===== 健康检查 ====="
check_container() {
  local name="$1"
  local status
  status="$(docker inspect --format='{{.State.Health.Status}}' "$name" 2>/dev/null || echo 'not-found')"
  printf "%-16s : %s\n" "$name" "$status"
  if [[ "$status" == "healthy" ]]; then return 0; else return 1; fi
}

ok=0
for c in vp-frontend vp-backend vp-mysql; do
  check_container "$c" || ok=1
done

echo ""
echo "===== HTTP 探测（端口 ${HTTP_PORT}）====="
if command -v curl >/dev/null 2>&1; then
  # 前端必须返回 200（首页可达）；后端 /api/health 必须返回成功语义
  # （当前接口返回 {"status":"UP",...}，UP 与旧版 ok/healthy 均视为健康）。
  FRONT_CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${HTTP_PORT}/" 2>/dev/null || true)"
  printf "前端 HTTP 状态码: %s\n" "${FRONT_CODE:-无法访问}"
  if [[ "$FRONT_CODE" != "200" ]]; then
    echo "❌ 前端 HTTP 探测失败：期望 200，实际为 ${FRONT_CODE:-无法访问}"
    ok=1
  fi
  BACK_BODY="$(curl -s "http://127.0.0.1:${HTTP_PORT}/api/health" 2>/dev/null || true)"
  printf "后端健康接口: %s\n" "${BACK_BODY:-无法访问}"
  # 用 grep -Ei 做子串匹配，要求和后端实际返回（status UP）及常见成功语义兼容
  if ! printf '%s' "$BACK_BODY" | grep -Eiq '"?(status|health)"?[[:space:]]*[:=][[:space:]]*"?("up"|"ok"|"healthy")"?|"?(ok|healthy)"?[[:space:]]*:[[:space:]]*true'; then
    echo "❌ 后端健康接口探测失败：响应中未找到 ok/healthy/UP 成功语义"
    ok=1
  fi
else
  echo "⚠️  未安装 curl，跳过 HTTP 探测（仅检查容器状态；建议安装 curl 以获得完整健康检查）"
fi

if [[ "$ok" -eq 0 ]]; then
  echo ""
  echo "✅ 全部服务健康"
else
  echo ""
  echo "⚠️  存在不健康服务，请检查 docker compose logs"
  exit 1
fi
