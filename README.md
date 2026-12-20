# 村级人口与重点人群精细化管理系统

以村民人口档案为基础、以家庭关系和网格管理为组织结构、以人口标签体系为业务核心、
以数据筛选统计和 Excel 导入导出为主要工作方式的村级人口管理系统，按约 10,000 名村民的规模设计。

一套后端，三种使用方式：**网页端**（村委办公电脑，录入与报表）、**安卓端**（网格员手机，外勤采集）、
**MCP 端点**（让 AI 客户端直接查这套数据，不用另建接口）。

---

## 功能一览

### 人口档案

- 多条件组合筛选（姓名/拼音、身份证、性别、年龄区间、网格、家庭、状态、标签交集并集），分页浏览。
- 变更历史：每一次编辑都留痕，记录改了哪个字段、旧值新值、操作人与时间，可按人追溯。
- 批量操作：批量打标签、批量改状态、批量导入导出。
- 身份证解析：自动推算出生日期、性别、年龄；15 位旧证自动升位；解析失败给出明确提示而不是静默存错。
- **退役军人与优抚对象补充字段（v2.10.0）**：退役军人档案可录「入伍时间」「退伍时间」（精确到月，YYYY-MM）；优抚对象可录「系统内身份类别」（残疾军人、烈士遗属、在乡复员人员、参战退役人员、60周岁以上农村籍退役士兵等 9 类，候选项在「系统设置 → 字典」的 `preferential_identity` 里维护）。人员详情、重点人群列表、导出与名单更新导入均展示/支持这三列：导入时「1975年01月」「13.60周岁以上农村籍退役士兵」这类写法自动归一，写「无」视为未填不覆盖，认不出的写法在预检报冲突。

### 家庭与网格

- 家庭关系维护：户主认定、成员增删、户主变更与改选。
- **户主异常提醒**：户主死亡或迁出时，系统提示必须改选，并给出建议人选（按辈分/年龄排序）。
- 跨网格转移：整户迁移时家庭成员一并转移，避免出现「人还在旧网格」的脏数据。
- 网格树：按自然村/片区组织，支持删除保护（网格下还有人或家庭时拒绝删除并说明原因）。

### 标签体系

- 三级结构：标签分类 → 标签定义 → 个人标签。
- 支持交集/并集筛选，标签变更独立留痕（`tag_change_log`），可回溯某人在什么时间被谁打了什么标签。
- 重点人群：由标签自动归集，不需要单独维护一份名单（避免两套数据打架）。
- 仅个人级口径——家庭级标签已下线，历史数据保留但不参与统计。

### 统计与报表

- 统计卡片与图表全部由真实接口驱动，每个数字都能下钻到人。
- 明确统计口径（在册/含死亡/含迁出），口径随结果一起下发，不靠使用者猜。
- 标签交叉计数不虚加：一个人命中多个标签时按人去重，而不是把标签数相加。
- 月度快照：每月自动固化一份人口与标签统计，用于对比历史变化。

### Excel 导入导出

- 新增人员模板导入：逐行校验（身份证、日期、必填、枚举值），错误行可下载回改后重传。
- **名单更新与打标签（v2.9.1，合并原「重点人群导入」与「更新导入」）**：同一份名单按身份证号匹配已有档案，可同时更新手机号、备用手机号、户籍地址、实际居住地址、所属村庄、所属网格（v2.10.0 起还可更新入伍时间、退伍时间、系统内身份类别），并按「人员类别」打重点人群标签；先预检（可更新/一致/冲突/跳过/未在系统中/标签跳过），勾选要写的字段、决定是否执行标签后再落库，30 天内可撤销。旧 9 列更新模板、5 列名单模板、14 列人员模板仍可读；标签只新增，不自动替换已有互斥标签。
- 专项台账导入：残疾人 / 特困供养 / 低保，按身份证号匹配已有档案并写入台账字段。
- 批次记录：每次导入/更新是一个批次，可查导入时间、操作人、成功/失败行数；名单更新批次可导出预检结果、30 天内撤销。
- 按字段与标签圈人导出，导出内容与页面筛选条件一致。
- 导入导出均写审计日志。

### 专项台账

- 水利/民政/卫健等条口的日常工作量录入。
- 附件留痕（照片、表格），与台账记录关联。
- 按条口、时间、人员统计工作量。

### 移动端（安卓）

- 查人、上门登记、改状态、打标签、拍照留痕、台账速记、待核查处理。
- **离线可用**：断网时写操作进入本地队列，联网自动重传（幂等键防重复，冲突按字段级 rebase）。
- **整村离线包**：可一次性下载全村档案到手机，无网也能查人（v2.8.0）；上限 2 万人，被服务端截断时会在「我的 → 离线数据」明确提示，不会假装包是完整的（v2.8.3）。
- **家庭模块**：按户浏览、看家庭成员与户主（v2.8.0）。
- **重点人群专页**：按标签快速下钻到人（v2.8.0）；专页只显示从工作台进来的那一类，分类切换回工作台（v2.8.3）。
- **走访记录**：人员详情页把照片、状态变更、标签变更合成一条时间线（v2.8.0）。
- **退役与优抚**：人员详情页显示入伍时间、退伍时间（中文年月，如「1975年01月」）与系统内身份类别；新增/编辑页可填写，格式与先后顺序按后端口径校验（v2.11.0）。
- **更新代理可配置**：APK 下载镜像地址可在「我的」里设置，默认直连 GitHub（v2.8.0）。

### 权限与审计

- 两级角色（管理员/普通用户）+ 24 个细粒度权限码，接口级校验。
- 数据范围控制：普通用户只能看自己网格内的人。
- 审计日志：登录、增删改、导入导出、权限变更全部记录。
- 乐观锁：人员编辑必须带版本号，防止两个人同时改覆盖对方（v2.8.1）。

---

## 技术栈

| 层 | 技术 |
|----|------|
| 前端 | Vue 3 · TypeScript · Vite · Element Plus · Pinia · Vue Router · ECharts · Axios |
| 移动端 | Kotlin · Jetpack Compose · Retrofit · OkHttp · kotlinx.serialization · WorkManager |
| 后端 | Node.js · Express · better-sqlite3 · JWT · zod · exceljs（模块化单体，不拆微服务） |
| 数据库 | SQLite（`better-sqlite3` 同步驱动，单文件 `/app/data/village.db`） |
| 部署 | Docker 单容器（Express 同时托管前端静态文件）· Docker Compose · GitHub Actions · GHCR（linux/amd64） |

选型说明：

- **模块化单体而非微服务**：一个村的使用量，微服务的运维成本远大于收益；模块边界靠目录和
  权限码约束，需要拆分时按 `backend/src/modules/` 切。
- **迁移脚本是唯一 schema 来源**：`backend/src/db/migrations/` 下的版本化 SQL（SQLite 方言），
  后端启动时自动执行并记入 `schema_migrations`，不手工改库、不用 ORM 的自动同步。
- **MCP 不引入 SDK**：手写 JSON-RPC 2.0 无状态实现，工具只做声明、不写 SQL，回请求既有 REST 接口。

---

## 目录结构

```
├── Dockerfile                      # 多阶段构建：frontend 构建 → backend 构建 → 单容器运行镜像
├── frontend/                      # 网页端（Vue 3 + TS）
│   └── src/
├── android/                       # 安卓端（Kotlin + Compose，网格员外勤用）
│   └── app/src/main/java/com/village/population/
│       ├── data/                  # 网络、本地缓存、离线队列、仓库层
│       ├── di/                    # 手写依赖容器（不引 Hilt）
│       ├── ui/screens/            # home / person / family / keygroup / pending / capture / profile / login
│       ├── ui/navigation/         # 单 Activity + Compose 导航
│       └── util/                  # 纯函数工具（可单测，不依赖 Android 框架）
├── backend/                       # 后端（Node.js + Express）
│   ├── src/modules/               # 按业务域分模块：person / family / grid / tag / excel / ledger / mcp …
│   ├── src/db/migrations/         # 数据库版本化迁移脚本（唯一来源，启动时自动执行）
│   └── test/                      # vitest（含大量静态守卫测试）
├── deploy/                        # 生产部署（单容器 compose、脚本、.env.example）
│   ├── docker-compose.yml         # 单服务 vp-app
│   └── scripts/                   # update / rollback / healthcheck / backup / restore / migrate-mysql-to-sqlite
├── docs/                          # 部署、回滚、数据库、架构规范、移动端设计稿、审计记录
│   └── archive/                   # 历史快照，只读
└── .github/workflows/             # CI/CD（docker-publish.yml、android.yml）
```

---

## 快速开始（本地开发）

需要 Node.js 20+。数据库为本地 SQLite 文件，由 `better-sqlite3` 内置，**无需安装或启动 MySQL**。

```bash
# 后端
cd backend
cp .env.example .env        # 可选：配置端口、JWT_SECRET、初始管理员等
npm install
npm run dev                 # 启动后自动执行数据库迁移并生成本地 SQLite 文件

# 前端（另开一个终端）
cd frontend
npm install
npm run dev                 # http://localhost:5173
```

默认账号 `admin` / `Admin@123456`，由后端首次启动自动创建，密码可在 `.env` 里改。
**上线前务必改掉。**

---

## 部署

完整步骤见 [docs/部署文档.md](docs/部署文档.md)，升级与回滚见
[docs/更新与回滚说明.md](docs/更新与回滚说明.md)，脚本清单见 [deploy/README.md](deploy/README.md)。
部署形态是**一个容器**：镜像 `ghcr.io/0uzu0/village-population-system`，容器名 `vp-app`，
Express 同时提供 `/api` 与前端静态页面，SQLite 数据库文件与上传附件分别挂在宿主机目录。

```bash
cd deploy
cp .env.example .env        # 至少改 JWT_SECRET、ADMIN_INIT_PASSWORD，按需改 DATA_DIR_HOST / UPLOAD_DIR_HOST
./scripts/update.sh         # 首次部署和升级用同一个入口：预检 .env → 建目录并 chown → 拉镜像 → 启动 → 等健康检查
```

> **首次部署请用 `./scripts/update.sh`，不要直接 `docker compose up -d`**（除非已手动准备好目录）：
> 容器以 `node`（uid 1000）运行，而 Docker 自动创建的 bind 挂载目录属主是 `root:root`（不会继承镜像里的 `node`），
> `village.db` 写不进去会报 `unable to open database file` / `SQLITE_CANTOPEN` 并反复重启。
> `update.sh` 会自动 `mkdir` + `chown -R 1000:1000`；手动启动请先执行：
> `mkdir -p data uploads backups && sudo chown -R 1000:1000 data uploads backups`。

> **升级**：先改 `.env` 里的 `VERSION`（如 `2.11.0`），再运行 `./scripts/update.sh`（也可直接 `./scripts/update.sh 2.11.0`）。
> 脚本会预检配置，已有库时自动备份，已有容器时把当前版本记到 `deploy/.previous-version`，再拉取新镜像并重建 → 等待健康检查；
> 失败按 `.previous-version` 自动回滚并报错。手动执行 `docker compose up -d` 时**必须带 `--force-recreate`**：
> `up -d` 只按镜像 tag 名判断要不要重建，同 tag 重发或 `VERSION=latest` 时它会认为「无需变更」，
> 镜像拉到了也不会重建容器，表现就是**「部署完了但功能没变」**。

> **从 2.8.x（三容器 + MySQL）升级到 2.9.0** 是架构升级，不能只换镜像：
> 需先用 `./scripts/migrate-mysql-to-sqlite.sh` 把旧 MySQL 数据导入新 SQLite，并保留旧栈 compose 文件与
> MySQL 卷以便回滚。完整步骤见 [docs/更新与回滚说明.md](docs/更新与回滚说明.md) 的 v2.9.0 一节。
> **已经完成迁移的站点可跳过这段**，后续按普通小版本升级即可（如 2.10.0 → 2.11.0 只需备份 → `update.sh`）。

### 运维脚本

| 脚本 | 作用 | 什么时候跑 |
|------|------|-----------|
| `scripts/update.sh [目标版本]` | 省略版本读 `.env` 的 `VERSION`：预检 → 已有库自动备份 → 记录旧版本 → 拉镜像 → 重建 → 等健康检查，失败自动回滚 | 每次升级 |
| `scripts/healthcheck.sh [超时秒]` | 检查 `vp-app` 容器状态并轮询 `/api/health`（默认 120 秒） | 部署后、告警时 |
| `scripts/backup.sh` | SQLite 在线热备 + 附件打包 + `SHA256SUMS`/元信息，并用 `db-verify` 校验；按 `BACKUP_KEEP` 清理（`0` 不清理） | 每日 cron、升级前 |
| `scripts/restore.sh <备份目录> [--yes]` | 校验后恢复 `village.db` 与附件（自动停/启 `vp-app`） | 灾难恢复 |
| `scripts/rollback.sh [版本]` | 回滚镜像到指定版本；省略版本时用 `.previous-version` | 升级后功能异常 |
| `scripts/migrate-mysql-to-sqlite.sh` | 一次性把旧 2.8.x 栈的 MySQL 数据导入新 SQLite | 仅 2.8.x → 2.9.0 升级时 |

备份是「**SQLite 数据库文件 + 宿主机上传目录**」两份成对，放在 `deploy/backups/<时间戳>/`（如 `backups/20261216-020000/`）
（`village.db`、`uploads.tar.gz`、`SHA256SUMS`、`manifest.txt`）：附件的归属关系在数据库里，缺一份都会导致
照片找不到主人或彻底丢失。每次备份都会生成校验清单并校验备份可读，**没有校验过的备份不算备份**。

```bash
# 建议的 cron（每日 02:00 备份并校验）
0 2 * * * cd /opt/village-population && ./scripts/backup.sh >> backups/backup.log 2>&1
```

---

## 测试

```bash
cd backend  && npm test && npm run lint              # 62 个测试文件 / 778 条
cd backend  && npm run build && npm run smoke:app    # 108 项运行时冒烟：真实 app + SQLite（需先构建）
cd frontend && npm test && npm run lint && npm run build   # 7 个测试文件 / 48 条 + 类型检查 + 生产构建
cd android  && ./gradlew testDebugUnitTest           # 24 个测试类 / 235 条
```

`smoke:app` 会临时起真实 app 与临时 SQLite，覆盖登录/改密、各模块 GET、建档与幂等重放、家庭与标签、
报表快照、MCP 工具调用、Excel 模板与 SPA 回退等运行时路径；它不替代 `npm test`，而是补上单测 mock 掉的那一层。

安卓端的测试集中在**纯函数**上：`util/` 下的文案映射（`PersonText`、`FamilyText`、`KeyGroupText`、`PersonTagText`）、
排序（`FamilyMemberOrder`）、日期与年龄（`DateText`）、身份证解析、离线缓存键名（`JsonCache`）、
离线队列与冲突重放（`SyncEngine`）。Compose 界面本身没有 UI 测试——所以「布局对不对」只能靠真机看，
而「文字写没写对」由这些测试守着。

后端以 vitest 为主，除了纯函数（身份证、年龄、关系归一），还有大量**静态守卫**：

- 路由与 MCP 工具里声明的路径必须真实存在于路由表（防止改名后工具静默 404）。
- 迁移文件必须可重入（重复执行不报错）。
- `MCP_PII_MODE` 的读取必须先归一化（否则 `FULL`/`full` 行为不一致）。
- 前端仓库里不许出现 `vite.config.js`（会静默遮蔽 `.ts` 配置）。
- 权限码必须前后端一致（前端 15 个按钮权限码逐个核对后端存在）。

这类断言的价值是**「改错了立刻报红」**，而不是验证某段业务逻辑的返回值。新增功能时别只写 happy path。

安卓端把可测逻辑尽量抽成 `util/` 下的纯函数（不依赖 Android 框架），
用 JUnit 直接跑，覆盖身份证解析、年龄计算、离线队列合并、主题令牌对比度、
本地缓存的键隔离等。

提交前请在本地跑完上述测试、lint 与构建。当前 `docker-publish.yml` 只构建并推送单镜像（Dockerfile 内执行前后端
`npm run build`，不跑 lint/单测）；官方镜像发布前请自行确认测试已通过。

---

## MCP 接入（让 AI 客户端直接查这套数据）

后端同时暴露一个标准 MCP 服务端点，Claude Desktop / Cursor 等客户端配好即可直接查人、查统计、
加标签、导名单，不需要另建一套接口。

- **端点**：`POST /api/mcp`（无状态 JSON-RPC 2.0，未引入 SDK）；工具清单 `GET /api/mcp/manifest`。
- **56 个工具**：38 个只读 + 18 个写入。工具只做声明、不写 SQL，用**调用者自己的身份**
  回请求既有 REST 接口，因此权限校验、数据范围、审计与网页端完全一致。
- **鉴权两条通道**：网页登录的 JWT，或长期令牌（`vpm_` 前缀，sha256 入库、明文只显示一次、
  可单独吊销/设过期，且**只对 `/api/mcp` 有效**）。在「系统设置 → AI 接入」页生成与管理。
- **写操作三层闸门**：工具 `scope`（read/write/danger）× `MCP_WRITE_LEVEL`（off/basic/full）×
  `MCP_ALLOW_DESTRUCTIVE`。默认 `off`——写工具**不会出现在工具列表里**，而不只是被拒绝。
- **脱敏**：身份证保留前 6 后 4、手机保留前 3 后 4；需要原值再设 `MCP_PII_MODE=full`。
  每次调用的口径（在册/含死亡等）随结果下发在 `_meta.caliber` 里。

```json
{
  "mcpServers": {
    "village-population": {
      "type": "http",
      "url": "https://<你的域名>/api/mcp",
      "headers": { "Authorization": "Bearer vpm_xxxxxxxxxxxxxxxx" }
    }
  }
}
```

改完配置可用内置脚本自检（逐个实调全部工具，输出 OK/FAIL/SKIP）：

```bash
cd backend
MCP_URL=https://<你的域名>/api/mcp MCP_TOKEN=vpm_xxx npm run mcp:smoke
```

---

## 移动端（安卓 App）

面向村级网格员的外勤作业端，复用同一套后端接口与权限体系，**未新增任何服务端接口**。

```bash
cd android
./gradlew assembleDebug                 # 产物：app/build/outputs/apk/debug/app-debug.apk
./gradlew testDebugUnitTest             # 单元测试
```

打包时注入默认服务器地址（装到手机后仍可在「我的 → 服务器地址」修改，因此同一个包可分发给多个村）：

```bash
./gradlew assembleRelease -PapiBaseUrl=http://192.168.1.100:8080/ -PversionName=1.0.0
```

版本号默认从 `backend/package.json` 读取（`unifiedVersionName`），全栈一个版本号，
不用手动同步三处。

自动打包见 `.github/workflows/android.yml`：push 到 `main`（改动涉及 `android/**`）会同时产出
`app-debug` 与 `app-release` 两个安装包（只有 PR 不出 release，省 CI）；打 `v*` 标签还会把
release 包挂到 GitHub Release，附件名为 `village-app-<版本>.apk`。

> 文件名用 ASCII 是必须的：GitHub 会把 Release 附件名里的中文字符直接删掉
> （`掌上村务-1.0.0.apk` 会变成 `-1.0.0.apk`），所以中文只出现在 Release 说明文字里。

正式签名需要把 4 个 `ANDROID_KEYSTORE_*` / `ANDROID_KEY_*` 密钥全部配齐，
缺任意一项会自动降级为 debug 签名（能装、不能上架）。

设计说明见 [docs/移动端设计说明.html](docs/移动端设计说明.html)，
**视觉基准**以 [docs/移动端改版设计稿.html](docs/移动端改版设计稿.html)（v4）为准。

---

## 安全声明与已知取舍

本项目代码中不含任何真实村民信息，演示数据均为虚构。密码使用 bcrypt 哈希。

**生产环境必须启用 HTTPS。** 唯一例外是安卓端的明文 HTTP：后端常部署在村委内网 NAS 上、
拿不到可用的 HTTPS 证书，若强制 HTTPS 则 App 无法连接。这在**内网**场景下是可接受的折中，
但**不适用于公网部署**——若要上公网，后端必须先上 HTTPS，届时同步收紧安卓网络安全配置。

审计发现的其余取舍（单人内网前提下接受、上公网前必须重审的项）逐条记录在
[docs/审计与整改记录.md](docs/审计与整改记录.md)，包括：

- 全栈 0 个 P0（SQL 注入、越权、数据范围越界、XSS 四项均核实无问题）。
- P1 级 9 条：已修 4 条，其余 5 条（接口限流、JWT 吊销、审计日志 PII、列表脱敏、
  CI 依赖固定到 SHA）在单人使用前提下判定可接受，文档里写了「什么时候必须修」。
- P2 级 29 条：已修 8 条、核实不成立 3 条、判定不修 11 条、跳过 7 条，每条都有理由。

---

## 文档索引

| 文档 | 内容 |
|------|------|
| [docs/部署文档.md](docs/部署文档.md) | 单容器从零部署、反向代理与 HTTPS、常见故障、2.8.x → 2.9.0 升级 |
| [docs/更新与回滚说明.md](docs/更新与回滚说明.md) | 升级流程、回滚、2.9.0 架构升级与 MySQL→SQLite 迁移手册、v2.9.1 名单更新与打标签合并、v2.10.0 退役军人与优抚对象补充字段 |
| [docs/数据库设计说明.md](docs/数据库设计说明.md) | SQLite 存储与方言、表结构、字段含义、关系与约束 |
| [docs/架构与设计规范.html](docs/架构与设计规范.html) | 分层、模块边界、编码规范 |
| [docs/移动端设计说明.html](docs/移动端设计说明.html) | 安卓端交互与状态机 |
| [docs/移动端改版设计稿.html](docs/移动端改版设计稿.html) | 视觉基准（v4） |
| [docs/审计与整改记录.md](docs/审计与整改记录.md) | 代码审计结论、已修项、判定不修的理由 |
| [deploy/README.md](deploy/README.md) | 部署脚本用法与 cron 配置 |
| [docs/archive/](docs/archive/) | 历史快照（早期审计报告、优化建议），只读 |

---

## 许可

内部使用项目，未附开源许可。
