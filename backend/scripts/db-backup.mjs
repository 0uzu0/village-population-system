#!/usr/bin/env node
/**
 * SQLite 在线备份（v2.9.0 单容器 + SQLite 部署）
 *
 * 用法：
 *   node /app/scripts/db-backup.mjs /app/backups/20261216_020000/village.db
 *   node scripts/db-backup.mjs ./tmp/village.db --source ./data/village.db
 *
 * 环境变量：
 *   DB_PATH   源库路径（默认 /app/data/village.db；相对路径按当前工作目录解析）
 *
 * 原理：用 better-sqlite3 的在线备份 API（sqlite3_backup）把源库整页拷到目标文件，
 * 应用可以继续写入，不需要停容器，也不直接 cp 正在写的库文件。
 * 流程：先写 <目标>.tmp → 校验 tmp → 原子 rename 到目标 → 打开目标再跑一次 integrity_check。
 * 退出码：0 成功；1 失败（错误信息打到 stderr，不会留下半成品，除非删除也失败）；2 用法错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import Database from 'better-sqlite3';

const DEFAULT_SOURCE = process.env.DB_PATH || '/app/data/village.db';

function usage(code = 2) {
  const out = code === 0 ? process.stdout : process.stderr;
  out.write(
    [
      '用法: node db-backup.mjs <目标.db> [--source <源.db>] [--help]',
      '',
      '  <目标.db>          备份文件路径；先写 <目标.db>.tmp 再原子 rename',
      '  --source <源.db>   源库路径，默认取环境变量 DB_PATH，再默认 /app/data/village.db',
      '',
      '示例: DB_PATH=/app/data/village.db node /app/scripts/db-backup.mjs /app/backups/20261216_020000/village.db',
      '',
    ].join('\n')
  );
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { dest: '', source: DEFAULT_SOURCE };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') usage(0);
    else if (a === '--source') {
      const v = argv[++i];
      if (!v) {
        console.error('[db-backup] --source 缺少路径参数');
        usage(2);
      }
      opts.source = v;
    } else if (a.startsWith('--source=')) opts.source = a.slice('--source='.length);
    else if (a.startsWith('-')) {
      console.error(`[db-backup] 未知参数: ${a}`);
      usage(2);
    } else if (!opts.dest) opts.dest = a;
    else {
      console.error(`[db-backup] 多余的参数: ${a}`);
      usage(2);
    }
  }
  if (!opts.dest) {
    console.error('[db-backup] 缺少目标文件路径');
    usage(2);
  }
  return opts;
}

function fail(msg) {
  console.error(`[db-backup] ❌ ${msg}`);
  process.exit(1);
}

function removeIfExists(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* 清理失败不掩盖原始错误 */
  }
}

function checkIntegrity(file) {
  let db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const rows = db.pragma('integrity_check');
    const ok = rows.length === 1 && rows[0].integrity_check === 'ok';
    return { ok, messages: rows.map((r) => String(r.integrity_check)) };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

function countTables(file) {
  let db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const n = db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .get().c;
    return Number(n);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

async function main() {
  const { dest, source } = parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();
  const src = path.resolve(source);
  const dst = path.resolve(dest);
  const tmp = `${dst}.tmp`;

  if (src === ':memory:') fail('不支持从内存库备份（源库为 :memory:）');
  if (!fs.existsSync(src)) fail(`源库不存在：${src}（检查 DB_PATH 或 --source，容器内默认 /app/data/village.db）`);
  if (!fs.statSync(src).isFile()) fail(`源库不是普通文件：${src}`);
  if (src === dst) fail('目标文件不能与源库相同');
  if (fs.existsSync(dst)) fail(`目标文件已存在，拒绝覆盖：${dst}`);

  // 备份目录：容器内用挂载卷，若对当前用户不可写（宿主机已有目录属主是 root 等）给出明确提示
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.accessSync(path.dirname(dst), fs.constants.W_OK);
  } catch (err) {
    fail(`无法创建或写入目标目录 ${path.dirname(dst)}：${err.message}（检查目录权限：容器内用户 uid 1000 需可写）`);
  }

  removeIfExists(tmp);

  let db;
  try {
    db = new Database(src, { fileMustExist: true });
    db.pragma('busy_timeout = 10000');
    await db.backup(tmp);
  } catch (err) {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
    removeIfExists(tmp);
    fail(`在线备份失败：${err.message}`);
  }
  const sqliteVersion = (() => {
    try {
      return db.prepare('SELECT sqlite_version() AS v').get().v;
    } catch {
      return null;
    }
  })();
  try {
    db.close();
  } catch {
    /* ignore */
  }

  // 1) 校验临时文件
  const tmpCheck = checkIntegrity(tmp);
  if (!tmpCheck.ok) {
    removeIfExists(tmp);
    fail(`备份临时文件完整性校验失败：${tmpCheck.messages.join('; ')}`);
  }

  // 2) 原子落盘
  try {
    fs.renameSync(tmp, dst);
  } catch (err) {
    removeIfExists(tmp);
    fail(`重命名备份文件失败：${err.message}`);
  }

  // 3) 对最终文件再校验一次（确认 rename 后文件可读且完整）
  const finalCheck = checkIntegrity(dst);
  if (!finalCheck.ok) {
    removeIfExists(dst);
    fail(`最终备份文件完整性校验失败：${finalCheck.messages.join('; ')}`);
  }

  const stat = fs.statSync(dst);
  const summary = {
    ok: true,
    source: src,
    dest: dst,
    size: stat.size,
    integrity_check: 'ok',
    sqlite_version: sqliteVersion,
    tables: countTables(dst),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
  };
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  fail(err instanceof Error ? err.stack || err.message : String(err));
});
