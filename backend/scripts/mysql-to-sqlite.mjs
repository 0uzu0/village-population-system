#!/usr/bin/env node
/**
 * 一次性数据迁移：旧 MySQL（2.8.x 三容器栈）→ 新 SQLite（2.9.0 单容器）
 *
 * 在镜像内运行：/app/scripts/mysql-to-sqlite.mjs
 * 由 deploy/scripts/migrate-mysql-to-sqlite.sh 通过一次性容器调用（--network 旧栈网络）。
 *
 * 用法：
 *   MYSQL_HOST=mysql MYSQL_PORT=3306 MYSQL_USER=... MYSQL_PASSWORD=... \
 *   MYSQL_DATABASE=village_population DB_PATH=/app/data/village.db \
 *   node /app/scripts/mysql-to-sqlite.mjs
 *   （目标库已有数据时默认拒绝；确认覆盖须以 FORCE=1 运行，由 shell 脚本先自动备份现有库再传入）
 *
 * 设计：
 *   1) 目标 SQLite 若已存在且有业务数据（除 schema_migrations 外表里有行），默认拒绝；FORCE=1 才继续
 *   2) 建表：设置 process.env.DB_PATH 后动态 import '../dist/db/migrate.js' 调 runMigrations()
 *      （目标库 schema_migrations 已有版本则跳过），再用 db.js 的 closeDb() 关闭该连接
 *   3) better-sqlite3 打开目标库；MySQL 用 mysql2/promise（dateStrings: true，避免 Date 时区偏移）
 *   4) 枚举 MySQL 基表（排除 schema_migrations），只导入 SQLite 里也存在的表；
 *      列取两侧交集；单事务内 INSERT OR REPLACE 写入；逐表报告行数以及跳过的表/列
 *   5) 提交后 integrity_check / quick_check / foreign_key_check（SQLite 默认外键关，后者只报告不阻断）
 *   6) 失败回滚事务并非零退出；不主动删除目标库，失败时原有数据保持不变
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';

const DB_PATH = path.resolve(process.env.DB_PATH || '/app/data/village.db');
const FORCE = ['1', 'true', 'yes'].includes(String(process.env.FORCE || '').toLowerCase());
const MYSQL_HOST = process.env.MYSQL_HOST || 'mysql';
const MYSQL_PORT = Number(process.env.MYSQL_PORT || 3306);
const MYSQL_USER = process.env.MYSQL_USER || '';
const MYSQL_PASSWORD = process.env.MYSQL_PASSWORD ?? '';
const MYSQL_DATABASE = process.env.MYSQL_DATABASE || 'village_population';
const EXCLUDED_TABLES = new Set(['schema_migrations']);

function usage(code = 2) {
  const out = code === 0 ? process.stdout : process.stderr;
  out.write(
    [
      '用法: node mysql-to-sqlite.mjs [--help]',
      '',
      '通过环境变量配置（由 deploy/scripts/migrate-mysql-to-sqlite.sh 注入）：',
      '  MYSQL_HOST       旧 MySQL 主机（默认 mysql，一次性容器接入旧栈网络后按服务名解析）',
      '  MYSQL_PORT       旧 MySQL 端口（默认 3306）',
      '  MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE   旧库凭据（必填/默认 village_population）',
      '  DB_PATH          目标 SQLite（默认 /app/data/village.db）',
      '  FORCE=1          目标库已有数据时仍允许迁移（务必先备份；默认拒绝）',
      '',
      '示例：docker run --rm --network village-population_internal --env-file /tmp/mig.env \\',
      '        -v /abs/deploy/data:/app/data --entrypoint node <image> /app/scripts/mysql-to-sqlite.mjs',
      '',
    ].join('\n')
  );
  process.exit(code);
}

function log(msg) {
  console.log(`[mysql-to-sqlite] ${msg}`);
}

function fail(msg) {
  console.error(`[mysql-to-sqlite] ❌ ${msg}`);
  process.exit(1);
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function mysqlIdent(name) {
  return '`' + String(name).replace(/`/g, '``') + '`';
}

const CN_OFFSET_MS = 8 * 3600 * 1000;
function formatBeijingDateTime(d) {
  const t = new Date(d.getTime() + CN_OFFSET_MS);
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ` +
    `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}`
  );
}

/** MySQL 值 → SQLite 可绑定的标量。mysql2 已配 dateStrings:true，Date 分支只是兜底。 */
function toSqliteValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return formatBeijingDateTime(v);
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number' || typeof v === 'string') return v;
  return JSON.stringify(v);
}

function tableCount(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(table)}`).get().c);
}

function listSqliteTables(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
}

/** 检测目标库是否已有业务数据；打不开时抛出（避免盲目覆盖损坏/不可读的库）。 */
function inspectTarget(dbPath) {
  if (!fs.existsSync(dbPath)) return { exists: false, hasData: false, tables: [], nonEmptyTables: [] };
  const st = fs.statSync(dbPath);
  if (!st.isFile()) throw new Error(`目标路径不是普通文件：${dbPath}`);
  if (st.size === 0) return { exists: true, hasData: false, tables: [], nonEmptyTables: [] };
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const tables = listSqliteTables(db);
    const nonEmptyTables = [];
    for (const t of tables) {
      if (t === 'schema_migrations') continue;
      const c = tableCount(db, t);
      if (c > 0) nonEmptyTables.push({ table: t, rows: c });
    }
    return { exists: true, hasData: nonEmptyTables.length > 0, tables, nonEmptyTables };
  } finally {
    db.close();
  }
}

/** 用新代码的迁移器建表；目标库已有非空 schema_migrations 时跳过。 */
async function ensureSchema(dbPath) {
  let hasSchema = false;
  if (fs.existsSync(dbPath) && fs.statSync(dbPath).isFile() && fs.statSync(dbPath).size > 0) {
    let probe;
    try {
      probe = new Database(dbPath, { readonly: true, fileMustExist: true });
      const hasTable = probe
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
        .get();
      if (hasTable) hasSchema = tableCount(probe, 'schema_migrations') > 0;
    } catch (err) {
      throw new Error(`检查目标库 schema_migrations 失败：${err.message}`);
    } finally {
      try {
        probe?.close();
      } catch {
        /* ignore */
      }
    }
  }
  if (hasSchema) {
    log('目标库 schema_migrations 已有版本，跳过建表迁移');
    return { skipped: true, applied: [], skippedMigrations: 0 };
  }

  // 迁移器读 env.ts 的 DB_PATH；必须在动态 import 之前设置
  process.env.DB_PATH = dbPath;
  let dbModule;
  try {
    const migrate = await import('../dist/db/migrate.js');
    dbModule = await import('../dist/config/db.js');
    if (typeof migrate.runMigrations !== 'function') {
      throw new Error('dist/db/migrate.js 未导出 runMigrations（镜像是否为 2.9.0+？）');
    }
    const result = (await migrate.runMigrations()) || {};
    return {
      skipped: false,
      applied: Array.isArray(result.applied) ? result.applied : [],
      skippedMigrations: Array.isArray(result.skipped) ? result.skipped.length : Number(result.skipped || 0),
    };
  } catch (err) {
    throw new Error(`建表迁移失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    try {
      dbModule?.closeDb?.();
    } catch {
      /* ignore */
    }
  }
}

function parseArgs(argv) {
  for (const a of argv) {
    if (a === '--help' || a === '-h') usage(0);
    else {
      console.error(`[mysql-to-sqlite] 未知参数：${a}`);
      usage(2);
    }
  }
}

async function main() {
  parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();

  if (!MYSQL_USER) fail('缺少 MYSQL_USER（或 MYSQL_ROOT_PASSWORD 回退）；请检查旧 .env');
  if (!MYSQL_DATABASE) fail('缺少 MYSQL_DATABASE');
  if (!Number.isFinite(MYSQL_PORT) || MYSQL_PORT <= 0) fail(`MYSQL_PORT 非法：${process.env.MYSQL_PORT}`);

  log(`目标 SQLite：${DB_PATH}`);
  log(`源 MySQL：${MYSQL_USER}@${MYSQL_HOST}:${MYSQL_PORT}/${MYSQL_DATABASE}${FORCE ? '（FORCE=1）' : ''}`);

  // 0) 目标库已有数据保护
  let targetBefore;
  try {
    targetBefore = inspectTarget(DB_PATH);
  } catch (err) {
    fail(`无法检查目标库 ${DB_PATH}：${err instanceof Error ? err.message : String(err)}（请先修复或移走该文件，脚本不会覆盖无法读取的库）`);
  }
  if (targetBefore.hasData && !FORCE) {
    fail(
      `目标库已有数据（${targetBefore.nonEmptyTables.map((x) => `${x.table}:${x.rows}`).join(', ')}）。` +
        '请先备份现有库，再以 FORCE=1 重试（deploy/scripts/migrate-mysql-to-sqlite.sh 会自动先备份现有库；确认覆盖请设 FORCE=1 或加 --force 重新运行该脚本）。'
    );
  }
  if (targetBefore.hasData) {
    log(`目标库已有数据，FORCE=1 已确认覆盖：${targetBefore.nonEmptyTables.map((x) => `${x.table}:${x.rows}`).join(', ')}`);
  }

  // 确保目标目录存在（DB_PATH 可能在挂载卷根下）
  try {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  } catch (err) {
    fail(`无法创建目标目录 ${path.dirname(DB_PATH)}：${err.message}`);
  }

  // 1) 建表
  let migrationInfo;
  try {
    migrationInfo = await ensureSchema(DB_PATH);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  log(
    migrationInfo.skipped
      ? '建表迁移：已跳过（沿用目标库现有 schema）'
      : `建表迁移：已应用 ${migrationInfo.applied.length} 个版本` +
          (migrationInfo.applied.length ? `（${migrationInfo.applied[0]} … ${migrationInfo.applied[migrationInfo.applied.length - 1]}）` : '')
  );

  // 2) 连接 MySQL
  let conn;
  try {
    conn = await mysql.createConnection({
      host: MYSQL_HOST,
      port: MYSQL_PORT,
      user: MYSQL_USER,
      password: MYSQL_PASSWORD,
      database: MYSQL_DATABASE,
      dateStrings: true,
      timezone: '+08:00',
      charset: 'utf8mb4',
      connectTimeout: 10000,
    });
  } catch (err) {
    fail(
      `连接旧 MySQL 失败（${MYSQL_USER}@${MYSQL_HOST}:${MYSQL_PORT}/${MYSQL_DATABASE}）：${err.message}\n` +
        '  - 确认旧 vp-mysql 容器仍在运行、一次性容器已接入 vp-mysql 所在网络（脚本默认自动探测，可用 MYSQL_NETWORK 覆盖）\n' +
        '  - 确认 MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE 与旧 .env 一致'
    );
  }

  let targetDb;
  let inTx = false;
  try {
    // 3) 枚举 MySQL 表（排除 schema_migrations）
    const [tableRows] = await conn.query('SHOW FULL TABLES');
    const tableNameKey = `Tables_in_${MYSQL_DATABASE}`;
    const mysqlTables = tableRows
      .filter((r) => String(r.Table_type ?? r.TABLE_TYPE ?? 'BASE TABLE').toUpperCase() === 'BASE TABLE')
      .map((r) => String(r[tableNameKey] ?? Object.values(r)[0]))
      .filter((t) => t && !EXCLUDED_TABLES.has(t))
      .sort((a, b) => a.localeCompare(b));
    log(`MySQL 基表（不含 schema_migrations）：${mysqlTables.length} 张`);

    // 4) 打开目标 SQLite
    targetDb = new Database(DB_PATH);
    targetDb.pragma('busy_timeout = 15000');
    // WAL 下读写并发更友好；迁移是一次性大批量写，用 DELETE 即可与原服务保持一致（不改变既有 journal_mode）
    const sqliteTables = new Set(listSqliteTables(targetDb));
    log(`目标 SQLite 现有表：${sqliteTables.size} 张`);

    const skippedTables = [];
    const skippedColumns = [];
    const migrated = [];
    let totalRows = 0;

    targetDb.exec('BEGIN IMMEDIATE');
    inTx = true;

    for (const table of mysqlTables) {
      if (!sqliteTables.has(table)) {
        skippedTables.push({ table, reason: '目标 SQLite 中不存在该表' });
        log(`跳过表 ${table}：目标 SQLite 中不存在`);
        continue;
      }

      const [mysqlColRows] = await conn.query(`SHOW COLUMNS FROM ${mysqlIdent(table)}`);
      const mysqlCols = mysqlColRows.map((c) => String(c.Field));
      const sqliteCols = targetDb
        .prepare(`PRAGMA table_info(${quoteIdent(table)})`)
        .all()
        .map((c) => String(c.name));
      const sqliteSet = new Set(sqliteCols);
      const mysqlSet = new Set(mysqlCols);
      const common = sqliteCols.filter((c) => mysqlSet.has(c));
      const sqliteOnly = sqliteCols.filter((c) => !mysqlSet.has(c));
      const mysqlOnly = mysqlCols.filter((c) => !sqliteSet.has(c));

      if (sqliteOnly.length || mysqlOnly.length) {
        skippedColumns.push({ table, sqliteOnly, mysqlOnly });
        if (mysqlOnly.length) log(`表 ${table}：MySQL 多余列未迁移（目标无此列）：${mysqlOnly.join(', ')}`);
        if (sqliteOnly.length) log(`表 ${table}：SQLite 新列使用默认值：${sqliteOnly.join(', ')}`);
      }
      if (common.length === 0) {
        skippedTables.push({ table, reason: '两侧没有同名列' });
        log(`跳过表 ${table}：两侧没有同名列`);
        continue;
      }

      let rows;
      try {
        const [r] = await conn.query(
          `SELECT ${common.map(mysqlIdent).join(', ')} FROM ${mysqlIdent(table)}`
        );
        rows = r;
      } catch (err) {
        throw new Error(`读取 MySQL 表 ${table} 失败：${err.message}`);
      }

      const insertSql =
        `INSERT OR REPLACE INTO ${quoteIdent(table)} (${common.map(quoteIdent).join(', ')}) ` +
        `VALUES (${common.map(() => '?').join(', ')})`;
      try {
        const stmt = targetDb.prepare(insertSql);
        for (const row of rows) {
          stmt.run(common.map((c) => toSqliteValue(row[c])));
        }
      } catch (err) {
        throw new Error(`写入 SQLite 表 ${table} 失败：${err.message}`);
      }
      migrated.push({ table, rows: rows.length });
      totalRows += rows.length;
      log(`表 ${table}：导入 ${rows.length} 行`);
    }

    targetDb.exec('COMMIT');
    inTx = false;

    // 5) 提交后校验
    const integrity = targetDb.pragma('integrity_check').map((r) => String(Object.values(r)[0]));
    const quick = targetDb.pragma('quick_check').map((r) => String(Object.values(r)[0]));
    const fkViolations = targetDb.pragma('foreign_key_check');
    const integrityOk = integrity.length === 1 && integrity[0] === 'ok';
    const quickOk = quick.length === 1 && quick[0] === 'ok';

    const summary = {
      ok: integrityOk && quickOk,
      target: DB_PATH,
      force: FORCE,
      mysql: { host: MYSQL_HOST, port: MYSQL_PORT, database: MYSQL_DATABASE, user: MYSQL_USER },
      migrations: migrationInfo,
      tables: { migrated, skipped: skippedTables, migratedCount: migrated.length, totalRows },
      skippedColumns,
      integrity_check: { ok: integrityOk, messages: integrity },
      quick_check: { ok: quickOk, messages: quick },
      foreign_key_violations: Array.isArray(fkViolations) ? fkViolations.length : 0,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - new Date(startedAt).getTime(),
    };
    console.log(JSON.stringify(summary, null, 2));

    if (skippedTables.length) {
      log(`已跳过表：${skippedTables.map((x) => `${x.table}（${x.reason}）`).join('；')}`);
    }
    if (skippedColumns.length) {
      log(`存在列差异的表：${skippedColumns.map((x) => x.table).join(', ')}（详见 JSON.skippedColumns）`);
    }
    if (!integrityOk || !quickOk) {
      fail(`导入后完整性校验失败：integrity=${integrity.join('; ')} quick=${quick.join('; ')}`);
    }
    if (summary.foreign_key_violations > 0) {
      log(`⚠️ 外键检查发现 ${summary.foreign_key_violations} 条悬空引用（SQLite 默认不启用外键约束，不阻断；请人工核对）`);
    }
    log(`完成：${migrated.length} 张表 / ${totalRows} 行，integrity_check=ok，quick_check=ok`);
  } catch (err) {
    if (inTx && targetDb) {
      try {
        targetDb.exec('ROLLBACK');
        log('已回滚本次导入事务，目标库保持导入前状态');
      } catch (rbErr) {
        console.error(`[mysql-to-sqlite] ❌ 回滚事务失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
      }
    }
    fail(err instanceof Error ? err.message : String(err));
  } finally {
    try {
      if (targetDb) targetDb.close();
    } catch {
      /* ignore */
    }
    try {
      await conn.end();
    } catch {
      /* ignore */
    }
  }
}

main().catch((err) => {
  fail(err instanceof Error ? err.stack || err.message : String(err));
});
