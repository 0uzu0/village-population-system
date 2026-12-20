# deploy 部署目录

本目录包含生产部署所需的全部文件。完整部署步骤见项目根目录 `docs/部署文档.md`，
升级/回滚与 2.8.x → 2.9.0 迁移手册见 `docs/更新与回滚说明.md`。

> **v2.9.0 起是单容器 + SQLite**：不再有 `mysql` 容器、`nginx` 容器或 `mysql_data` 数据卷。
> 旧版（2.8.x 及更早）的 `deploy/` 目录请先整份备份——回滚到旧栈时还要用旧的 `docker-compose.yml`。
> 路径约定：文中 `deploy/` 指仓库里的本目录；部署到服务器后它就是部署目录（如 `/opt/village-population`），
> `.env` 里的 `./data`、`./uploads`、`./backups` 都相对该目录。

## 单容器结构

镜像 `ghcr.io/0uzu0/village-population-system`（根目录 `Dockerfile` 多阶段构建：frontend 构建 → backend 构建 → 运行镜像），
只跑一个容器 `vp-app`；容器内工作目录 `/app`，以非 root 用户 `node` 运行 `node dist/index.js`，监听 8080。

```
浏览器 / 安卓 App
        │  HTTP :${HTTP_PORT}（默认 80）
        ▼
┌───────────────────── vp-app（单容器，镜像 ghcr.io/0uzu0/village-population-system）─────────────────────┐
│  Express :8080（node dist/index.js，非 root 用户 node）                                                   │
│   ├─ 前端静态文件  /app/public（STATIC_DIR，SPA 回退 + 静态缓存头）                                      │
│   ├─ REST API /api/*、MCP /api/mcp、健康检查 /api/health（不鉴权）                                       │
│   ├─ 附件上传下载  /api/files/* → /app/uploads（宿主机 UPLOAD_DIR_HOST 绑定）                            │
│   └─ SQLite 单文件 /app/data/village.db（DB_PATH，宿主机 DATA_DIR_HOST 绑定；better-sqlite3 同步驱动）    │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **前端由后端托管**：`/api` 与页面同源同端口，不再需要前端 nginx 反向代理；`frontend/nginx.conf`、
  `frontend/Dockerfile`、`backend/Dockerfile` 已删除。可选在容器前面再加一层 Caddy/Nginx 做 HTTPS 终止。
- **SQLite 单文件**：没有 MySQL 服务与连接配置；启动时自动执行内置迁移（SQLite 方言，`schema_migrations` 记录版本）。
- **单写入者**：写事务由进程内串行队列串行化，不与其他请求交错。**不支持多实例/多副本共享同一个
  `DATA_DIR_HOST`**；村庄级数据量（约 1 万村民）单容器 SQLite 足够。

## 目录结构

```
deploy/
├── docker-compose.yml      # 单服务编排（vp-app）
├── .env.example            # 环境变量示例（复制为 .env 后填写）
├── data/                   # 默认 DATA_DIR_HOST：SQLite 数据库文件 village.db（首次启动自动创建）
├── uploads/                # 默认 UPLOAD_DIR_HOST：附件（现场照片 / 台账扫描件），绑到 /app/uploads
├── backups/                # 默认 BACKUP_DIR_HOST：每次备份一个 <时间戳>/ 子目录（SQLite 备份 + uploads.tar.gz + SHA256SUMS + manifest.txt）
├── scripts/
│   ├── update.sh           # 读 .env 的 VERSION；已有库时自动备份 → 记录 .previous-version → 拉镜像 → 重建 → 等健康检查，失败自动回滚
│   ├── rollback.sh         # 回滚到指定版本；省略版本时取 .previous-version 记录的上一版本
│   ├── healthcheck.sh      # 容器状态 + /api/health 探测
│   ├── backup.sh           # SQLite 在线热备 + uploads 打包 + sha256 清单 + db-verify 校验 + 按 BACKUP_KEEP 清理
│   ├── restore.sh          # 从备份目录恢复 SQLite 与该次备份的 uploads.tar.gz（自动停/启 vp-app）
│   └── migrate-mysql-to-sqlite.sh  # 2.8.x 旧栈 MySQL → 2.9.0 SQLite 一次性数据迁移
└── README.md
```

容器内另有辅助脚本 `/app/scripts/`（由脚本或 `docker exec vp-app node /app/scripts/<脚本>` 调用）：

| 脚本 | 作用 |
|------|------|
| `db-backup.mjs` | SQLite 在线热备（不直接拷正在写入的库文件） |
| `db-verify.mjs` | 校验备份库可打开、完整性/表结构可用 |
| `db-info.mjs` | 输出当前库的版本、表数量、关键计数等信息，便于巡检核对 |
| `mysql-to-sqlite.mjs` | 一次性把旧 `vp-mysql` 的库导入新 SQLite（由 `migrate-mysql-to-sqlite.sh` 以新镜像一次性容器运行） |

已删除：`backup-guard.sh`、`test-backup-guard.sh`、`doctor.sh`、`fix-mysql-auth.sh`、`diag-system-tags.sql`。

## 环境变量（`.env`）

`.env` 只填**宿主机侧**参数；容器内的 `NODE_ENV=production`、`TZ=Asia/Shanghai`、`PORT=8080`、
`DB_PATH=/app/data/village.db`、`UPLOAD_DIR=/app/uploads`、`STATIC_DIR=/app/public` 已由 compose 固定，无需配置。

| 变量 | 默认 / 示例 | 说明 |
|------|-------------|------|
| `APP_IMAGE` | `ghcr.io/0uzu0/village-population-system` | 可选；覆盖镜像仓库地址时填 |
| `VERSION` | 如 `2.11.0` | 镜像标签（不是 git 标签 `v2.11.0`）；生产固定为具体版本，不要长期用 `latest` |
| `HTTP_PORT` | `80` | 宿主机对外端口，映射到容器 8080 |
| `DATA_DIR_HOST` | `./data` | 宿主机数据目录，挂到 `/app/data`，存放 `village.db` |
| `UPLOAD_DIR_HOST` | `./uploads` | 宿主机上传目录，挂到 `/app/uploads`；升级时指向原附件目录就不会丢附件 |
| `BACKUP_DIR_HOST` | `./backups` | 宿主机备份根目录，挂到 `/app/backups`；`backup.sh` 每次在此建 `<时间戳>/` 子目录 |
| `BACKUP_KEEP` | `7` | `backup.sh` 保留最近多少份有效 `<时间戳>/` 备份（以含 `manifest.txt` 为准），更早的自动清理；`0` 表示不清理 |
| `JWT_SECRET` | 必填，`openssl rand -hex 32` 生成 | 登录令牌签名密钥；升级时保留原值可避免所有人被登出 |
| `JWT_EXPIRES_IN` | `7d` | 登录令牌有效期 |
| `ADMIN_INIT_USERNAME` | `admin` | 首次启动自动创建的管理员账号 |
| `ADMIN_INIT_PASSWORD` | 必填 | 首次启动自动创建的管理员密码；上线前务必改掉 |
| `ADMIN_INIT_NAME` | `系统管理员` | 管理员姓名 |
| `CORS_ORIGIN` | 留空 | 允许的跨域来源；留空＝同源部署，前后端同端口时无需填写 |

> 已移除的旧变量：`DB_HOST`、`DB_PORT`、`DB_NAME`、`DB_USER`、`DB_PASSWORD`、所有 `MYSQL_*`、
> `FRONTEND_IMAGE`、`BACKEND_IMAGE`、`FRONTEND_PORT` 等。旧 `.env` 里残留这些项不会报错，但已不再生效。

脚本还会读取少量**可选**环境变量（可写在 `.env` 或命令前 export，不属于 compose 透传）：
`UPDATE_WAIT_SECONDS`（`update.sh` / `rollback.sh` / `restore.sh` / 迁移脚本等待容器 healthy 的最长秒数，默认 `120`）、
`BACKUP_DIR`（仅 `backup.sh` 覆盖输出根目录，默认 `BACKUP_DIR_HOST`；相对路径按 `deploy/` 解析，不在 `/app/backups` 挂载内时脚本会用一次性容器挂载执行）、
`BACKUP_KEEP=0`（不清理旧备份）、
仅供 `migrate-mysql-to-sqlite.sh` 覆盖旧库连接信息（平时不要写进新 `.env`）：
`MYSQL_USER`/`MYSQL_PASSWORD`/`MYSQL_DATABASE`、`MYSQL_NETWORK`、`MYSQL_CONTAINER`、`MYSQL_HOST`、`MYSQL_PORT`、`OLD_ENV_FILE`、`FORCE`；迁移时默认自动探测旧 `vp-mysql` 所在网络并读旧 `.env`（或部署目录的 `.env.old` / `--old-env`）。
具体以各脚本头部注释 / `--help` 输出为准。

## 数据放在哪

### 1. SQLite 数据库：宿主机 `DATA_DIR_HOST` 下的 `village.db`

- 容器内路径固定为 `/app/data/village.db`（`DB_PATH`），宿主机默认 `./data/village.db`（`DATA_DIR_HOST` 可改）。
- 库默认使用 `journal_mode=DELETE`：静止时目录里就是单个 `village.db`（事务进行中会短暂出现回滚日志文件，提交后自动消失，不生成常驻 `-wal`/`-shm`）。
  仍建议**整个 `DATA_DIR_HOST` 一起备份或迁移**；不要在 `vp-app` 运行时手工 `cp` 或编辑 `village.db`。
- 单文件、单写入者，容器内进程内串行队列保证事务原子性；升级镜像不会清空它。
- 容器以非 root 用户 `node`（uid 1000）运行，`DATA_DIR_HOST`、`UPLOAD_DIR_HOST`、`BACKUP_DIR_HOST` 必须对 uid 1000 可写。
  **注意：Docker 自动创建缺失的 bind 目录时属主是 `root:root`，不会继承镜像里的 `node`**（只有 named volume 才会继承），
  所以**首次部署直接 `docker compose up -d` 会因写不了 `village.db` 而报 `unable to open database file` / `SQLITE_CANTOPEN`**。
  用 `./scripts/update.sh` 首次部署会自动建目录并 `chown -R 1000:1000`；手动启动前请先执行
  `mkdir -p data uploads backups && sudo chown -R 1000:1000 data uploads backups`。
  已有目录属主是 root 时同理。报 `SQLITE_CANTOPEN` / 上传失败时先看 `docker compose logs vp-app`，并核对目录属主与权限。

### 2. 附件（现场照片 / 合同扫描件）：宿主机 `UPLOAD_DIR_HOST`

**存在宿主机上，就是一个普通目录**，默认 `deploy/uploads/`，由 `.env` 的 `UPLOAD_DIR_HOST` 决定
（容器内固定为 `/app/uploads`）：

> 旧附件若由 root 从旧栈复制过来，必须执行 `sudo chown -R 1000:1000 <UPLOAD_DIR_HOST>`：容器以 uid 1000 运行，
> 目录要**可读**才能显示照片、**可写**才能继续上传；权限不足时详情页照片加载失败，日志会出现
> `file-stream-failed`（`EACCES`）。单张照片失败不会阻断人员详情页，但照片会缺失。

```bash
ls -lh uploads | head                 # 直接翻目录就能看到照片
ls -lh uploads/张三 | head            # 某个人的照片就在他自己的目录里
docker exec vp-app ls /app/uploads | head   # 容器里看是同一批文件
```

#### 目录形状：人名文件夹 / 日期-详细时间

```
uploads/
├── 张三/
│   ├── 2026-10-16-13-00-05.jpg      ← 10 月 16 日 13:00:05 拍的
│   └── 2026-10-16-13-12-40.jpg
├── 李四/
│   └── 2026-10-16-14-02-11.jpg
├── 台账9/
│   └── 2026-10-16-15-30-00.pdf
└── 未关联/
    └── 2026-10-16-16-00-00.png      ← PC 端「先传后认领」的附件
```

- **第一层目录就是人名**（台账用编号，还没认领的单独一层）。
  要导出某个人的全部留痕照片，`cp -r uploads/张三 ~/` 就够了——不用查数据库。
- **文件名就是「日期-详细时间」**，精确到秒，且用的是**北京时间**。
  秒要写全是为了区分同一分钟里连拍的多张。
- 时刻之间用 `-` 而不是 `:`：`:` 在 Windows / NTFS 上是非法字符，
  从服务器拷下来的照片在村委的办公机上得能直接双击打开。
- 按文件名排序 = 按拍照时间排序，在服务器上翻目录就能顺着时间往下看。
- 「姓名 / 编号」这些**给人看的信息**另存在数据库 `file_info` 表的 `file_name` 里
  （例：`2026-10-16-13-00-05-张三-P000123.jpg`）——照片在 PC 和手机上会被单独展示，
  那里没有「目录」这层上下文，名字里不带人就只剩一串时间。`storage_name` 存的是
  上图的相对路径。

拍照时间是**手机在按下快门那一刻**上报的（`captured_at`）。这条很重要：
走访常常是走完一圈回到村委才有信号，离线几天后补传时，
「上传时间」会全部挤在同一分钟，只有拍摄时间能回答「哪天去的谁家」。

> **升级上来的老部署会看到两种形态并存。**
> v1.0.2 之前传的文件是**平铺**在 `uploads/` 根目录的
> （如 `20261016-193012-P123-a1b2.jpg`），它们照旧能用——数据库里记的是绝对路径，
> 不受这份命名改动影响。只有**新上传**的才会进「人名目录」。
> 若希望统一成新形态，可以停机后按 `file_info` 的 `storage_name` 逐个重排，
> 但没有必要：按人查照片走的是数据库，不是目录。

### 为什么绑宿主机目录而不是 docker named volume

附件是这套系统里**唯一无法靠重新部署恢复的东西**：数据库有迁移脚本与备份，
代码有镜像，照片丢了就是丢了。named volume 的文件藏在
`/var/lib/docker/volumes/<项目>_uploads_data/_data` 下面（root 权限、哈希目录名），
想用文件管理器看一眼、或 `rsync` 到 NAS，都得先绕一圈找路径；
绑到宿主机目录后，备份就是复制一个普通文件夹。

> **2.8.x 旧栈升级到 2.9.0**：旧栈默认附件在 `data/uploads/`（仓库中为 `deploy/data/uploads/`），或旧 `.env` 的 `UPLOAD_DIR_HOST`。
> 新 `.env` 的 `UPLOAD_DIR_HOST` 要指向**原附件目录**（可以就把旧目录挪/指过去），不要指向空目录，
> 否则前台会显示「照片全部消失」。
> 如果老部署的附件还在命名卷里，先在旧栈停止时把文件拷到宿主机目录：
>
> ```bash
> docker run --rm \
>   -v village-population_uploads_data:/from \
>   -v "$PWD/uploads":/to \
>   alpine sh -c "cp -av /from/. /to/"
> ls -l uploads | head
> ```
>
> 卷名以 `docker volume ls | grep uploads` 的实际结果为准；确认新栈能正常看照片后再删旧卷。

## 快速开始

```bash
cd deploy
cp .env.example .env        # 编辑 .env：JWT_SECRET、ADMIN_INIT_PASSWORD、按需改目录与端口
./scripts/update.sh         # 首次部署/升级同一个入口：预检 .env → 建目录并 chown → 拉镜像 → 启动 → 等健康检查
docker compose ps
./scripts/healthcheck.sh    # 容器状态 + GET /api/health
```

浏览器访问 `http://<服务器IP>:${HTTP_PORT}/`（默认 80）。

## 重要说明

- **数据库初始化**：由后端在启动时通过版本化迁移脚本（`backend/src/db/migrations/`）自动完成，
  无需手动建库、导 SQL 或准备 MySQL。
- **持久化**：数据库在宿主机 `DATA_DIR_HOST`（默认 `./data/village.db`）；**附件在 `UPLOAD_DIR_HOST`**
  （默认 `./uploads`）。升级镜像**不会**清空这两处。
- **镜像版本**：生产环境请在 `.env` 中将 `VERSION` 固定为具体版本号（如 `2.11.0`），不要长期使用 `latest`。
- **备份**：`scripts/backup.sh` 会同时备份 **SQLite 数据库与附件**，两份必须成对保存、成对恢复
  （附件的归属关系在数据库里，缺一份都会导致照片找不到主人或彻底丢失）。
  请把 `backups/` 同步到独立存储（另一台机器 / NAS / 移动硬盘）。
- **备份目录权限**：若 `backup.sh` 报 `uid 1000` 无法写入备份目录，先 `sudo chown -R 1000:1000 <BACKUP_DIR_HOST>`；
  再确认 `docker inspect vp-app --format '{{range .Mounts}}{{.Destination}} <- {{.Source}}{{"\n"}}{{end}}'`
  里能看到 `/app/backups` 的挂载（没有就说明容器不是当前 compose 创建的，需 `docker compose up -d --force-recreate`）。
  以 root 运行 `backup.sh` 会自动把备份根目录与新时间戳子目录交给 uid 1000。
- **健康检查**：`GET /api/health` 返回 `{"status":"UP","time":"..."}`，不鉴权；`healthcheck.sh` 同时检查容器状态与 HTTP 探测。
- **数据迁移脚本**：`migrate-mysql-to-sqlite.sh` 只在 2.8.x 旧栈升级时用一次；普通版本升级不要运行。

## 运维脚本

| 脚本 | 作用 | 什么时候跑 |
|------|------|-----------|
| `./scripts/update.sh [目标版本]` | 省略版本读 `.env` 的 `VERSION`：预检 `.env` → 已有库时自动 `backup.sh` → 已有旧容器时记录当前版本到 `.previous-version` → `docker compose pull` → `up -d --force-recreate` → 等 healthy/健康检查；失败自动按 `.previous-version` 回滚并非零退出 | 每次升级 |
| `./scripts/rollback.sh [版本]` | 回滚到指定镜像版本（同一单容器结构内）；省略版本时用 `.previous-version`；本地无该镜像会先拉取；只切镜像台账与容器，不回退数据 | 升级后功能异常 |
| `./scripts/healthcheck.sh [超时秒]` | 检查 `vp-app` 容器状态并轮询 `GET /api/health`（默认取 `UPDATE_WAIT_SECONDS`，再默认 `120` 秒） | 部署后、告警时 |
| `./scripts/backup.sh` | SQLite 在线热备 + uploads 打包 + sha256 清单 + `db-verify` 校验 + 按 `BACKUP_KEEP` 清理 | 每日 cron、升级前 |
| `./scripts/restore.sh <备份目录> [--yes]` | 校验 `SHA256SUMS` 与库 → 停容器 → 当前库/附件另存 `.bak-<时间戳>` → 恢复 `village.db` 与附件 → 启动并健康检查 | 灾难恢复 |
| `./scripts/migrate-mysql-to-sqlite.sh` | 用新镜像一次性容器把旧 `vp-mysql` 数据导入新 SQLite；导入前备份现有库，完成后健康检查 | 仅 2.8.x → 2.9.0 升级 |

脚本的具体参数、保留份数与环境变量以各脚本头部注释 / `--help` 输出为准。
从 `deploy/` 目录运行脚本（脚本内部会自动切到 `deploy/` 并读取 `.env`；相对路径按 `deploy/` 解析）。

## 备份与恢复

```bash
cd deploy

# 手工备份（cron 同样调用它）
./scripts/backup.sh

# 备份产物在宿主机备份根目录（默认 deploy/backups/）下的 <时间戳>/ 子目录，包含：
#   village.db        ← SQLite 在线热备文件
#   uploads.tar.gz    ← 附件包（UPLOAD_DIR_HOST 存在时才生成）
#   SHA256SUMS        ← 校验清单
#   manifest.txt      ← 本次备份的元信息/校验结果
```

`backup.sh` 的流程是：在容器内用 `/app/scripts/db-backup.mjs` 对 SQLite 做**在线热备**（应用可继续运行）→
把宿主机 `UPLOAD_DIR_HOST` 附件打包为 `uploads.tar.gz`（目录存在才打）→ 生成 `SHA256SUMS` 与 `manifest.txt` →
用 `/app/scripts/db-verify.mjs` 校验备份库可读可用 → 按 `BACKUP_KEEP`（默认 7；`0` 不清理）清理更早的有效备份目录。
备份目录名是 `YYYYMMDD-HHMMSS` 格式的时间戳（同一秒冲突时追加 `-1`、`-2`…），例如 `backups/20261216-020000/`。
备份失败或校验失败时脚本会报错并非零退出，请把它接到告警；此时会保留未完成目录（**没有 `manifest.txt`**），
它不算有效备份，也不会被保留策略清理，确认后可手动删除。

建议的 cron（每日 02:00 备份并校验）：

```bash
0 2 * * * cd /opt/village-population && ./scripts/backup.sh >> backups/backup.log 2>&1
```

> 备份文件在磁盘上静默损坏、被截断、或被误删一半，只有回头校验才发现。
> 因此 `backup.sh` 每次都会校验刚写出的备份；也建议每月在测试环境**真的恢复一次**演练。
> 备份完成后把 `backups/` 同步到独立存储，避免与数据同机丢失；`backups/` 已在 `.gitignore` 中，切勿提交或公开。

### 恢复

```bash
cd deploy

# 参数是备份目录（不是单个 .db 文件）；加 --yes 可跳过交互确认
./scripts/restore.sh backups/<时间戳>
```

- `restore.sh` 会先按 `SHA256SUMS` 校验备份文件并用 `db-verify` 检查备份库 → **自动停止 `vp-app`** →
  把当前库另存为 `village.db.bak-<时间戳>`（并清理 `-wal`/`-shm`）、现有上传目录改名为 `uploads.bak-<时间戳>` →
  恢复备份中的 `village.db` 与 `uploads.tar.gz` 附件 → `docker compose up -d` → 健康检查。
- 备份若不含 `uploads.tar.gz`（备份时上传目录不存在），恢复**不会改动**现有上传目录并给出警告——此时数据库与附件可能不同步，请先确认。
  恢复失败时脚本会保留 `.bak-<时间戳>` 并打印回退命令。
- **数据库与附件必须来自同一次备份**：备份目录里 `village.db` 与 `uploads.tar.gz` 是一对；只恢复数据库不恢复附件，
  「现场照片」会是空的；只恢复附件不恢复数据库，照片文件在但没有归属记录，前台同样看不到。
- 恢复前：确认备份目录完整、当前数据已另做备份；脚本会自行处理停/启容器，不必手工 `docker compose stop`。
- 恢复后：脚本会跑健康检查；再登录核对总人口、家庭数、标签与统计，并抽查附件能否打开。

### 只导出附件 / 按人归档

目录就是普通文件夹，直接复制即可；按人归档不需要碰数据库：

```bash
cp -r uploads/张三 ~/照片存档_张三
cp -r uploads ~/照片存档_$(date +%Y%m%d)

# 按时间筛：2026 年 10 月 16 日拍的那些（文件名以拍照时间开头）
find uploads -name '2026-10-16-*' -exec cp {} ~/照片存档/ \;
```

## 升级与回滚

### 同一部署结构内（2.9.x → 2.9.y，单容器 ↔ 单容器）

> 2.9.0 → 2.9.1 是普通小版本：V035 只给更新导入批次/快照表加两列（自动迁移），无需重跑 MySQL 迁移；已完成 2.9.0 迁移的站点直接升级即可。
>
> 2.9.1 → 2.10.0 是普通小版本：V036 只给 `person` 加三列（入伍时间/退伍时间/系统内身份类别，均可空）并写入字典 9 项（自动迁移），不改历史数据，回滚 2.9.x 兼容；已完成 2.9.0 迁移的站点直接升级即可。
>
> 2.10.x → 2.11.0 是普通小版本：只改安卓端（人员详情页显示退役与优抚三项，新增/编辑页可填写），后端、网页端、数据库均无改动，无迁移、无接口变化，直接升级即可，回滚 2.10.x 兼容；已装的旧 APK 仍可继续用，要看到新卡片需更新 APK。
>
> 2.10.0 → 2.10.1 是普通小版本（历史）：无迁移、无接口变化（前端 `el-link` 弃用写法、站点图标 favicon 与 `/favicon.ico` 跳转修复），直接升级即可，回滚 2.10.0 兼容。

```bash
cd deploy
sed -i 's/^VERSION=.*/VERSION=2.11.0/' .env   # 目标版本写在 .env（不要带 v）
./scripts/update.sh                          # 读 .env 的 VERSION：预检 → 自动备份 → 记录旧版本 → 拉镜像 → 重建 → 等 healthy/健康检查
# 等价写法：./scripts/update.sh 2.11.0         # 直接传目标版本；脚本会把 .env 的 VERSION 改为该版本
./scripts/healthcheck.sh
```

`update.sh` 省略版本参数时读取 `.env` 的 `VERSION`，也可以直接传目标版本（`v` 前缀会自动去掉）。
脚本先预检 `.env`（`JWT_SECRET`、`ADMIN_INIT_PASSWORD` 必填且不得是开发默认值），
已有数据库时先自动执行 `backup.sh`（备份失败则中止）；检测到已有 `vp-app` 容器时把当前运行版本写入
`deploy/.previous-version`，然后 `docker compose pull` → `docker compose up -d --force-recreate`，
等待 `vp-app` 健康（`UPDATE_WAIT_SECONDS` 可调，默认 `120` 秒）。健康检查失败时会按 `.previous-version`
自动回滚并**非零退出**。首次部署（还没有旧容器/旧库）自动跳过备份与回滚；
脚本同样会创建 `DATA_DIR_HOST` / `UPLOAD_DIR_HOST` / `BACKUP_DIR_HOST` 并以 root 运行时 `chown -R 1000:1000`，
所以**首次部署也建议直接用 `update.sh`**，不要绕过它手动 `docker compose up -d`。

手动等价操作（**必须带 `--force-recreate`**，否则同 tag 重建/`VERSION=latest` 时可能不重建容器）：

```bash
./scripts/backup.sh                          # 首次部署可跳过（尚无数据库）
sudo chown -R 1000:1000 data uploads backups # bind 目录若由 Docker 自动创建，属主是 root
sed -i 's/^VERSION=.*/VERSION=2.11.0/' .env
docker compose pull
docker compose up -d --force-recreate
./scripts/healthcheck.sh
```

`up -d` 只按镜像 tag 名判断要不要重建：同 tag 重发、或用 `VERSION=latest` 时，它会认为「无需变更」，
镜像拉到了也不会重建容器——表现就是**「部署完成但功能没变」**。用 `update.sh` 或手动加 `--force-recreate` 可避免。

回滚（只回退镜像版本；不回退数据库。SQLite 迁移不可逆，涉及迁移时需配合 `restore.sh` 恢复升级前备份）：

```bash
./scripts/rollback.sh            # 省略版本：自动回到 deploy/.previous-version 记录的版本
./scripts/rollback.sh 2.9.0      # 也可显式指定版本（不带 v）
./scripts/healthcheck.sh
```

`rollback.sh` 会把 `.env` 的 `VERSION` 改回目标版本并重建容器；本地没有该镜像标签时会先 `docker compose pull`。
它**只回退镜像，不动 `DATA_DIR_HOST` / `UPLOAD_DIR_HOST` 里的数据**：如果新版本已经执行过数据库迁移，
还要用升级前备份配合 `./scripts/restore.sh <备份目录>` 恢复 SQLite 与附件。升级前的备份目录在 `backups/<时间戳>/`。

### 从 2.8.x（三容器 + MySQL）升级到 2.9.0（单容器 + SQLite）

> **已完成迁移的站点可跳过本节**：只要服务已由 `vp-app` 单容器提供、`village.db` 正常、旧 MySQL 已停，后续直接按普通小版本升级即可。

这是**架构升级**，不能只换镜像；完整步骤、校验与回滚见 `docs/更新与回滚说明.md` 的 v2.9.0 小节。
要点：

1. 升级前备份整个旧 `deploy/` 目录（旧 `docker-compose.yml`/脚本/`.env` 是回滚旧栈的唯一入口），
   并用旧栈备份脚本/卷备份 MySQL 与附件；停止旧前端/后端写入（**保持旧 `vp-mysql` 运行**）。
2. 部署新 `deploy/`，按新 `.env.example` 写 `.env`：保留原 `JWT_SECRET`、管理员口令；
    **`UPLOAD_DIR_HOST` 必须指向原附件目录**（旧栈默认在 `data/uploads/`，仓库中为 `deploy/data/uploads/`，或旧 `.env` 的 `UPLOAD_DIR_HOST`；
   新默认 `./uploads` 是另一个空目录，不指过去会丢照片）；`DATA_DIR_HOST` 指向新的空数据目录。
   旧 `.env` 被新 `.env` 覆盖前先留一份（在部署目录中执行 `cp .env .env.old`，或记住旧备份目录的路径供 `--old-env` 使用）。
3. `./scripts/update.sh` 启动新 `vp-app`（首次部署同样适用：预检 `.env`、创建并 chown 三个目录、拉镜像、启动、等健康检查；自动建 SQLite 库与表）。
   若手动 `docker compose up -d`，先 `mkdir -p` 三个目录并 `sudo chown -R 1000:1000 <DATA_DIR_HOST> <UPLOAD_DIR_HOST> <BACKUP_DIR_HOST>`。
   **只复制 `scripts/` 不够**：必须把 `docker-compose.yml` 也换成 v2.9.0 单容器版本（旧 compose 仍是 `frontend/backend/mysql`，
   `docker compose up -d` 会启动旧三容器而不是 `vp-app`，迁移会在 `db-verify` 处失败）。替换后先确认
   `docker compose config --services` 只输出 `app`。
4. 执行 `./scripts/migrate-mysql-to-sqlite.sh`：用新镜像起一次性容器跑 `/app/scripts/mysql-to-sqlite.mjs`，
   把仍在运行的旧 `vp-mysql` 导入新 SQLite。前提：旧 `vp-mysql` 在跑、新 `vp-app` 已启动并建好空库；
   脚本默认自动探测旧 `vp-mysql` 所在网络（旧栈为 `village-population_internal`）与库地址，凭据依次取环境变量、
   `.env`（若仍含 `MYSQL_*`）、`.env.old` 或 `--old-env <旧 .env>`；连不上时用
   `--network`/`--old-env`/`--mysql-container` 等选项或同名 `MYSQL_*` 环境变量覆盖。
   导入前会先在备份根目录生成 `pre-migration-<时间戳>/village.db`（`db-verify` 校验）再导入，目标库已有数据时需 `--force`（或 `FORCE=1`）才覆盖；
   完成后自动校验并健康检查。脚本不删除旧容器/卷/.env；细节以脚本头注释 / `--help` 为准。
5. 校验（`./scripts/healthcheck.sh`、登录、人数/家庭/标签/统计、附件抽查）后，停删旧栈容器；
   **保留旧 MySQL 数据卷**一段时间以便回滚。

## 常见问题

### 数据文件在哪？怎么备份？

- SQLite：宿主机 `DATA_DIR_HOST` 下的 `village.db`（容器内 `/app/data/village.db`）。
- 附件：宿主机 `UPLOAD_DIR_HOST`（容器内 `/app/uploads`）。
- 不要直接 `cp` 正在运行的 `village.db`，用 `./scripts/backup.sh` 做在线热备；
  备份结果在宿主机备份根目录 `BACKUP_DIR_HOST`（默认 `deploy/backups/`）的 `<时间戳>/` 子目录里。

### 能同时跑多个容器 / 多个实例吗？

**不支持。** SQLite 是单文件、单写入者，写事务靠进程内串行队列保证不交错；多个容器共享同一个
`DATA_DIR_HOST` 会破坏这一前提。本系统按单村单实例设计，村级数据量下 SQLite 足够；
需要多实例/高并发写入时再评估迁移数据库。

### 数据库锁 / 写入失败 / 启动报 `SQLITE_CANTOPEN`

- 先看 `docker compose logs vp-app`：是目录不可写、磁盘满、还是迁移失败。
- 目录权限：容器以非 root 用户 `node`（uid 1000）运行，确认 `DATA_DIR_HOST`、`UPLOAD_DIR_HOST`、`BACKUP_DIR_HOST`
  对该用户可写（容器内备份脚本要写 `/app/backups`）；已有目录用 `sudo chown -R 1000:1000 <目录>` 处理。
  **新部署最常见的原因**是 Docker 自动创建了 bind 目录（属主 `root`），直接 `docker compose up -d` 就会报
  `unable to open database file`：执行 `sudo chown -R 1000:1000 <三个目录>` 后
  `docker compose up -d --force-recreate`；用 `./scripts/update.sh` 部署会自动处理。
- 磁盘：`df -h`、`docker system df`；备份目录长期不清理也会占满磁盘。
- 不要手工删 `village.db` 或 `schema_migrations` 记录。

### 升级后页面没变 / 功能不见了

现在是单容器镜像，前后端不会「只更新一半」；先排除浏览器缓存与镜像未重建：

1. **硬刷新**：`Ctrl+Shift+R`，或开无痕窗口。只有硬刷新后才变新，就是浏览器缓存。
2. **核对容器创建时间与镜像**——确认新容器确实启动了：
   ```bash
   docker inspect vp-app --format 'vp-app 创建于 {{.Created}}  镜像 {{.Config.Image}}'
   ```
   应看到本次升级时间与目标镜像标签。
3. **确认没有旧栈容器还占着端口/仍在提供服务**：旧 `vp-frontend` 若还运行在 80 端口，
   浏览器访问到的可能仍是旧页面，且新 `vp-app` 会因端口冲突起不来（`docker compose ps`、`ss -lntp | grep :80`）。
4. **强制重建**：`VERSION=2.9.x docker compose pull && VERSION=2.9.x docker compose up -d --force-recreate`。
5. **直接问服务端要的是哪一版**（入口 HTML 的资源哈希变了，说明静态前端换了）：
   ```bash
   curl -s "http://127.0.0.1:${HTTP_PORT:-80}/" | grep -o 'assets/index-[A-Za-z0-9_-]*\.js'
   ```
6. 前端静态文件已打进镜像（`STATIC_DIR=/app/public`），改前端构建产物/缓存策略必须**重新构建镜像**；
   不再有 `frontend/nginx.conf` 或独立 nginx 容器可改。

### 附件上传了但打不开 / 显示 404

- 确认 `UPLOAD_DIR_HOST` 指向的目录里有对应文件，且新容器能读到（`docker exec vp-app ls /app/uploads`）。
- 从旧栈升级时，`UPLOAD_DIR_HOST` 没指向原附件目录是最常见原因（见上文「2.8.x 旧栈升级」）。
- 检查 `DATA_DIR_HOST` 是否用了旧库/恢复过数据库：附件归属记录在 `file_info` 表里，库与附件目录必须配套。
