# syntax=docker/dockerfile:1
#
# 村级人口信息管理系统 —— 单镜像（前端静态资源 + 后端 API + SQLite）
# 构建上下文：仓库根目录
#   docker build -t village-population-system:local .
#
# 运行期目录约定（与 deploy/docker-compose.yml 对应）：
#   /app/data     SQLite 数据库（DB_PATH，默认 /app/data/village.db）
#   /app/uploads  上传附件（UPLOAD_DIR）
#   /app/public   前端构建产物（STATIC_DIR，由后端直接提供 SPA 与静态资源）
#
# 说明：better-sqlite3 在 node:22-alpine（musl）上有预编译二进制，
# 运行阶段 `npm ci --omit=dev` 直接下载预编译包即可；构建阶段仍装
# python3/make/g++ 作为源码编译兜底（例如预编译包暂时不可用时）。

# ---------- 1. 前端构建 ----------
FROM node:22-alpine AS frontend-build
WORKDIR /build/frontend

# 先只拷依赖清单，利用层缓存
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY frontend/ ./
RUN npm run build

# ---------- 2. 后端构建 ----------
FROM node:22-alpine AS backend-build
WORKDIR /build/backend

# better-sqlite3 源码编译兜底工具链（正常走预编译包，不会用到）
RUN apk add --no-cache python3 make g++

COPY backend/package.json backend/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY backend/ ./
# tsc 输出 dist/，并由 scripts/copy-assets.cjs 把 src/db/migrations 拷到 dist/db/migrations
RUN npm run build

# ---------- 3. 运行阶段 ----------
FROM node:22-alpine AS runtime

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    PORT=8080 \
    DB_PATH=/app/data/village.db \
    UPLOAD_DIR=/app/uploads \
    STATIC_DIR=/app/public \
    NODE_OPTIONS=--max-old-space-size=512

WORKDIR /app

# 只装生产依赖：better-sqlite3 通过 install 脚本下载 musl 预编译二进制，
# 不要加 --ignore-scripts（否则原生模块不会安装）。清掉 npm 缓存减小镜像。
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && rm -rf /root/.npm

# 后端产物、运维与冒烟脚本（db-backup.mjs / db-verify.mjs / db-info.mjs /
# mysql-to-sqlite.mjs / mcp-smoke.mjs / app-smoke.cjs 等）、前端产物
COPY --from=backend-build --chown=node:node /build/backend/dist ./dist
COPY --from=backend-build --chown=node:node /build/backend/scripts ./scripts
COPY --from=frontend-build --chown=node:node /build/frontend/dist ./public

# 数据目录与上传目录归 node 用户所有。注意：这只对镜像内路径 / named volume 生效；
# bind mount 的宿主机目录由 Docker 自动创建时属主是 root，不会继承这里的 node，
# 首次部署直接 docker compose up -d 会因写不了 village.db 而报 unable to open database file。
# 宿主机需 chown -R 1000:1000（./scripts/update.sh 会自动做），见 docs/部署文档.md 的权限说明。
RUN mkdir -p /app/data /app/uploads \
    && chown node:node /app/data /app/uploads

USER node

EXPOSE 8080

# 与后端 GET /api/health 的返回体保持一致：{"status":"UP","time":"..."}
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8080/api/health | grep -q '"status":"UP"' || exit 1

CMD ["node", "dist/index.js"]
