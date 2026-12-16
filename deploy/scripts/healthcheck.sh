#!/usr/bin/env bash
# =============================================================
# 健康检查 / 就绪等待脚本（v2.9.0 单容器）
#
# 用法：
#   ./healthcheck.sh              # 最多等待 UPDATE_WAIT_SECONDS（默认 120）秒
#   ./healthcheck.sh 180          # 位置参数：自定义最长等待秒数
#
# 判定：容器 vp-app 的 Docker 健康状态为 healthy，或
#       GET http://127.0.0.1:${HTTP_PORT}/api/health 返回含 "status":"UP"。
#       （HTTP 端口取 .env 的 HTTP_PORT，默认 80；宿主机无 curl/wget 时退到容器内探测。）
# 退出码：0 健康；1 超时/不健康；2 用法错误。
# =============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$DEPLOY_DIR/.env"
cd "$DEPLOY_DIR"

usage() {
  cat >&2 <<'EOF'
用法: ./healthcheck.sh [超时秒数]

  超时秒数    最长等待 vp-app 就绪的秒数；省略时取 .env/环境变量 UPDATE_WAIT_SECONDS，默认 120
  -h, --help  显示本帮助

示例: ./healthcheck.sh 180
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

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi

WAIT_SECONDS="$(read_env UPDATE_WAIT_SECONDS 120)"
if [ $# -gt 0 ]; then
  WAIT_SECONDS="$1"
  if [ $# -gt 1 ]; then
    echo "[healthcheck] ❌ 参数过多" >&2
    usage
    exit 2
  fi
fi
if ! [[ "$WAIT_SECONDS" =~ ^[0-9]+$ ]] || [ "$WAIT_SECONDS" -lt 1 ]; then
  echo "[healthcheck] ❌ 超时秒数必须是正整数：${WAIT_SECONDS}" >&2
  usage
  exit 2
fi

HTTP_PORT="$(read_env HTTP_PORT 80)"
HTTP_PORT="$(printf '%s' "$HTTP_PORT" | tr -d '[:space:]')"
HTTP_PORT="${HTTP_PORT:-80}"

if ! command -v docker >/dev/null 2>&1; then
  echo "[healthcheck] ❌ 未找到 docker 命令，请先安装 Docker 并确认当前用户可执行 docker。" >&2
  exit 1
fi

# 探测 /api/health，输出响应体（失败时为空字符串）
probe_health() {
  local url="http://127.0.0.1:${HTTP_PORT}/api/health" body=""
  if command -v curl >/dev/null 2>&1; then
    body="$(curl -fsS --connect-timeout 2 --max-time 3 "$url" 2>/dev/null || true)"
  elif command -v wget >/dev/null 2>&1; then
    body="$(wget -qO- --timeout=3 --tries=1 "$url" 2>/dev/null || true)"
  else
    # 宿主机没有 curl/wget：退到容器内探测（镜像内置 node，Node 22 自带 fetch）
    body="$(docker exec vp-app node -e 'fetch("http://127.0.0.1:8080/api/health",{signal:AbortSignal.timeout(3000)}).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.exit(1))' 2>/dev/null || true)"
  fi
  printf '%s' "$body"
}

echo "[healthcheck] 等待 vp-app 就绪（最多 ${WAIT_SECONDS}s，HTTP 端口 ${HTTP_PORT}）..."

START_TS="$(date +%s)"
LAST_STATE="__init__"
STATE=""
BODY=""
HTTP_OK=0

while :; do
  NOW_TS="$(date +%s)"
  ELAPSED=$((NOW_TS - START_TS))

  STATE="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' vp-app 2>/dev/null || true)"
  BODY="$(probe_health)"
  HTTP_OK=0
  if printf '%s' "$BODY" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"UP"'; then
    HTTP_OK=1
  fi

  # 判定：容器存在，且（Docker 健康状态 healthy 或 接口返回 UP）
  if [ -n "$STATE" ] && { [ "$STATE" = "healthy" ] || [ "$HTTP_OK" -eq 1 ]; }; then
    echo "[healthcheck] 容器状态: ${STATE}；/api/health: ${BODY:-无响应}"
    echo "[healthcheck] ✅ 全部服务健康（vp-app=${STATE}，耗时 ${ELAPSED}s）"
    exit 0
  fi

  if [ "$ELAPSED" -ge "$WAIT_SECONDS" ]; then
    break
  fi

  # 控制输出频率：首次、状态变化、每 10 秒提示一次
  if [ "$STATE" != "$LAST_STATE" ] || [ $((ELAPSED % 10)) -eq 0 ]; then
    if [ "$HTTP_OK" -eq 1 ]; then HTTP_DESC="UP"; else HTTP_DESC="未就绪"; fi
    echo "[healthcheck] 等待中 ${ELAPSED}/${WAIT_SECONDS}s（容器: ${STATE:-未找到}，HTTP: ${HTTP_DESC}）"
    LAST_STATE="$STATE"
  fi
  sleep 2
done

echo "[healthcheck] ❌ 等待 ${WAIT_SECONDS}s 后服务仍未健康（容器状态: ${STATE:-未找到}，/api/health: ${BODY:-无响应}）" >&2
echo "[healthcheck] 最近容器日志（docker logs --tail 50 vp-app）：" >&2
docker logs --tail 50 vp-app 2>&1 | sed 's/^/    /' >&2 || true
echo "[healthcheck] 排查建议：" >&2
echo "[healthcheck]   1) docker compose ps；docker compose logs vp-app" >&2
echo "[healthcheck]   2) 确认 .env 的 JWT_SECRET、ADMIN_INIT_PASSWORD 已填且不是开发默认值" >&2
echo "[healthcheck]   3) 确认 DATA_DIR_HOST / UPLOAD_DIR_HOST / BACKUP_DIR_HOST 对容器用户 uid 1000 可写（sudo chown -R 1000:1000 <目录>）" >&2
exit 1
