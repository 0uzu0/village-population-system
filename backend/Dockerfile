# ============ 构建阶段 ============
FROM node:22-alpine AS builder
WORKDIR /app

# 先复制依赖清单，利用 Docker 层缓存
COPY package*.json ./
RUN npm ci || npm install

# 复制源码并构建
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

# ============ 运行阶段 ============
FROM node:22-alpine AS runner
WORKDIR /app

# 以非 root 用户运行（alpine node 镜像内置 node 用户）
ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=512" \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

# 仅复制生产依赖与构建产物。
#
# 三条「体积纪律」，都是拿镜像层实测换来的：
#
# 1) 用 COPY --chown 而不是 `RUN chown -R node:node /app`。
#    后者会把整棵 node_modules 按 copy-up 规则重写进新的一层，实测 +30.3MB，
#    内容与上一层完全相同，纯粹是重复数据（镜像 153MB 里有 30MB 是这么来的）。
# 2) 装完立刻清 npm 缓存。`npm ci` 会把每个 tarball 留在 /root/.npm（实测约 20MB），
#    运行期一个字节都用不到。
# 3) 删掉 node_modules 里的 *.map 与 *.md。exceljs 的 dist 里有 14.1MB source map，
#    只有调试压缩后的堆栈时才用得上；线上要看堆栈，用同一镜像临时装 dev 依赖即可。
COPY --chown=node:node package*.json ./
RUN npm ci --omit=dev \
 && npm cache clean --force \
 && rm -rf /root/.npm /tmp/* \
 && find node_modules -name '*.map' -delete \
 && find node_modules -name '*.md' -delete

COPY --chown=node:node --from=builder /app/dist ./dist

# 只给上传目录写权限：应用启动时会 mkdirSync(uploadDir, { recursive: true })，
# 目录必须预先存在且归 node 所有，否则 USER node 下建目录直接 EACCES。
# 注意别图省事写 chown -R /app（见上面第 1 条）。
RUN mkdir -p /app/uploads && chown node:node /app/uploads

USER node

EXPOSE 8080

# 健康检查接口由应用内 /api/health 提供
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1

CMD ["node", "dist/index.js"]
