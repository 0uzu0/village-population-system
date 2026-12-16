#!/usr/bin/env node
/**
 * SQLite 数据库巡检信息
 *
 * 用法：
 *   node /app/scripts/db-info.mjs [db路径]
 *   node scripts/db-info.mjs ./data/village.db
 *
 * 不传路径时取环境变量 DB_PATH，再默认 /app/data/village.db。以只读方式打开，只做查询。
 * 输出（JSON）：
 *   - 文件路径、大小、SQLite 版本
 *   - page_count、page_size、page_count * page_size（库文件的理论页大小）
 *   - journal_mode
 *   - 各用户表行数（SELECT COUNT(*)，排除 sqlite_ 内部表，按表名排序）
 *   - schema_migrations 最新版本与已应用数量
 * 退出码：0 成功；1 失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import Database from 'better-sqlite3';

const DEFAULT_DB = process.env.DB_PATH || '/app/data/village.db';

function usage(code = 2) {
  const out = code === 0 ? process.stdout : process.stderr;
  out.write(
    [
      '用法: node db-info.mjs [db路径] [--help]',
      '',
      '  [db路径]   要查看的 SQLite 文件，默认取环境变量 DB_PATH，再默认 /app/data/village.db',
      '',
      '示例: node /app/scripts/db-info.mjs /app/data/village.db',
      '',
    ].join('\n')
  );
  process.exit(code);
}

function parseArgs(argv) {
  let dbPath = '';
  for (const a of argv) {
    if (a === '--help' || a === '-h') usage(0);
    else if (a.startsWith('-')) {
      console.error(`[db-info] 未知参数: ${a}`);
      usage(2);
    } else if (!dbPath) dbPath = a;
    else {
      console.error(`[db-info] 多余的参数: ${a}`);
      usage(2);
    }
  }
  return path.resolve(dbPath || DEFAULT_DB);
}

function pragmaValue(db, pragma) {
  const rows = db.pragma(pragma);
  return rows.length ? Object.values(rows[0])[0] : null;
}

function main() {
  const dbPath = parseArgs(process.argv.slice(2));
  const info = {
    ok: false,
    db: dbPath,
    exists: false,
    size: null,
    size_human: null,
    sqlite_version: null,
    page_count: null,
    page_size: null,
    page_count_times_page_size: null,
    journal_mode: null,
    schema_migrations: { table_exists: false, count: 0, latest: null },
    table_count: 0,
    tables: [],
    total_rows: 0,
    errors: [],
  };

  if (dbPath !== ':memory:') {
    info.exists = fs.existsSync(dbPath);
    if (!info.exists) {
      info.errors.push(`数据库文件不存在：${dbPath}`);
      console.log(JSON.stringify(info, null, 2));
      process.exit(1);
    }
    info.size = fs.statSync(dbPath).size;
    info.size_human = humanSize(info.size);
  }

  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    info.errors.push(`无法打开数据库：${err.message}`);
    console.log(JSON.stringify(info, null, 2));
    process.exit(1);
  }

  try {
    try {
      info.sqlite_version = db.prepare('SELECT sqlite_version() AS v').get().v;
      const pageCount = Number(pragmaValue(db, 'page_count'));
      const pageSize = Number(pragmaValue(db, 'page_size'));
      info.page_count = pageCount;
      info.page_size = pageSize;
      info.page_count_times_page_size = pageCount * pageSize;
      info.journal_mode = pragmaValue(db, 'journal_mode');
    } catch (err) {
      info.errors.push(`读取库元信息失败：${err.message}`);
    }

    let tables = [];
    try {
      tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map((r) => r.name);
    } catch (err) {
      info.errors.push(`读取 sqlite_master 失败：${err.message}`);
    }

    for (const t of tables) {
      try {
        // 表名来自 sqlite_master，仍按 SQL 标识符规则转义（双引号翻倍）后再拼接
        const row = db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(t)}`).get();
        const c = Number(row.c);
        info.tables.push({ name: t, rows: c });
        info.total_rows += c;
      } catch (err) {
        info.tables.push({ name: t, rows: null, error: err.message });
        info.errors.push(`统计表 ${t} 行数失败：${err.message}`);
      }
    }
    info.table_count = info.tables.length;

    if (tables.includes('schema_migrations')) {
      info.schema_migrations.table_exists = true;
      try {
        const rows = db
          .prepare('SELECT version FROM schema_migrations ORDER BY CAST(version AS INTEGER), version')
          .all();
        info.schema_migrations.count = rows.length;
        info.schema_migrations.latest = rows.length ? String(rows[rows.length - 1].version) : null;
      } catch (err) {
        info.errors.push(`读取 schema_migrations 失败：${err.message}`);
      }
    }
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }

  info.ok = info.errors.length === 0;
  console.log(JSON.stringify(info, null, 2));
  process.exit(info.ok ? 0 : 1);
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function humanSize(bytes) {
  if (bytes == null) return null;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(bytes);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}

try {
  main();
} catch (err) {
  console.error(`[db-info] ❌ ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exit(1);
}
