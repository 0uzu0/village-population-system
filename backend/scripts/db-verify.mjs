#!/usr/bin/env node
/**
 * SQLite 数据库校验（备份校验 / 巡检）
 *
 * 用法：
 *   node /app/scripts/db-verify.mjs [db路径]
 *   node scripts/db-verify.mjs ./backups/20261216_020000/village.db
 *
 * 不传路径时取环境变量 DB_PATH，再默认 /app/data/village.db。
 * 检查项：
 *   1) 文件存在、是合法的 SQLite 库（以只读方式打开）
 *   2) PRAGMA integrity_check 必须为 ok
 *   3) PRAGMA quick_check 必须为 ok
 *   4) schema_migrations 表可读：列出已应用版本与数量
 *   5) 关键表存在：至少 person、sys_user、schema_migrations
 * 输出：一份 JSON（summary 字段 + 各项明细），失败时也打印 JSON 并以退出码 1 退出（用法错误为 2）。
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import Database from 'better-sqlite3';

const DEFAULT_DB = process.env.DB_PATH || '/app/data/village.db';
const REQUIRED_TABLES = ['person', 'sys_user', 'schema_migrations'];

function usage(code = 2) {
  const out = code === 0 ? process.stdout : process.stderr;
  out.write(
    [
      '用法: node db-verify.mjs [db路径] [--help]',
      '',
      '  [db路径]   要校验的 SQLite 文件，默认取环境变量 DB_PATH，再默认 /app/data/village.db',
      '',
      '示例: node /app/scripts/db-verify.mjs /app/backups/20261216_020000/village.db',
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
      console.error(`[db-verify] 未知参数: ${a}`);
      usage(2);
    } else if (!dbPath) dbPath = a;
    else {
      console.error(`[db-verify] 多余的参数: ${a}`);
      usage(2);
    }
  }
  return path.resolve(dbPath || DEFAULT_DB);
}

function pragmaMessages(db, pragma) {
  const rows = db.pragma(pragma);
  return rows.map((r) => String(Object.values(r)[0]));
}

function listUserTables(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
}

function main() {
  const dbPath = parseArgs(process.argv.slice(2));
  const result = {
    ok: false,
    db: dbPath,
    checked_at: new Date().toISOString(),
    exists: false,
    size: null,
    sqlite_version: null,
    integrity_check: null,
    quick_check: null,
    migrations: { table_exists: false, count: 0, versions: [] },
    required_tables: { required: REQUIRED_TABLES, missing: [] },
    tables: [],
    errors: [],
  };

  if (dbPath !== ':memory:') {
    result.exists = fs.existsSync(dbPath);
    if (!result.exists) {
      result.errors.push(`数据库文件不存在：${dbPath}`);
      console.log(JSON.stringify(result, null, 2));
      process.exit(1);
    }
    result.size = fs.statSync(dbPath).size;
  }

  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    result.errors.push(`无法打开数据库：${err.message}`);
    console.log(JSON.stringify(result, null, 2));
    process.exit(1);
  }

  try {
    try {
      result.sqlite_version = db.prepare('SELECT sqlite_version() AS v').get().v;
    } catch {
      /* ignore */
    }

    // 1) integrity_check / quick_check
    try {
      const msgs = pragmaMessages(db, 'integrity_check');
      result.integrity_check = { ok: msgs.length === 1 && msgs[0] === 'ok', messages: msgs };
      if (!result.integrity_check.ok) result.errors.push(`integrity_check 未通过：${msgs.join('; ')}`);
    } catch (err) {
      result.integrity_check = { ok: false, messages: [String(err.message)] };
      result.errors.push(`integrity_check 执行失败：${err.message}`);
    }
    try {
      const msgs = pragmaMessages(db, 'quick_check');
      result.quick_check = { ok: msgs.length === 1 && msgs[0] === 'ok', messages: msgs };
      if (!result.quick_check.ok) result.errors.push(`quick_check 未通过：${msgs.join('; ')}`);
    } catch (err) {
      result.quick_check = { ok: false, messages: [String(err.message)] };
      result.errors.push(`quick_check 执行失败：${err.message}`);
    }

    // 2) 表清单与关键表
    let tables = [];
    try {
      tables = listUserTables(db);
      result.tables = tables;
    } catch (err) {
      result.errors.push(`读取 sqlite_master 失败：${err.message}`);
    }
    if (tables.length === 0) result.errors.push('库里没有任何业务表（空库或不是本系统的数据库）');
    result.required_tables.missing = REQUIRED_TABLES.filter((t) => !tables.includes(t));
    if (result.required_tables.missing.length) {
      result.errors.push(`缺少关键表：${result.required_tables.missing.join(', ')}`);
    }

    // 3) schema_migrations：已应用版本与数量
    if (tables.includes('schema_migrations')) {
      result.migrations.table_exists = true;
      try {
        const rows = db.prepare('SELECT version FROM schema_migrations ORDER BY CAST(version AS INTEGER), version').all();
        result.migrations.versions = rows.map((r) => String(r.version));
        result.migrations.count = rows.length;
        if (rows.length === 0) result.errors.push('schema_migrations 为空：数据库尚未执行任何迁移');
      } catch (err) {
        result.errors.push(`读取 schema_migrations 失败：${err.message}`);
      }
    }
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }

  result.ok = result.errors.length === 0;
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

try {
  main();
} catch (err) {
  console.error(`[db-verify] ❌ ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exit(1);
}
