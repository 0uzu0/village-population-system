import fs from 'fs';
import path from 'path';
import { queryOne, withTransaction } from '../config/db';
import { logger } from '../utils/logger';

/**
 * 数据库版本化迁移器（SQLite 版，v2.9.0 起替换 MySQL 版）
 * - 读取 src/db/migrations 下 Vxxx__*.sql，按版本号升序执行
 * - 通过 schema_migrations 表记录已应用版本，保证幂等
 * - SQLite 的 DDL 也在事务里（不像 MySQL 那样隐式提交）：单个迁移文件
 *   要么整份成功，要么整份回滚，且不会留下「半份已应用版本」的记录；
 *   文件仍按顺序逐个提交，失败时按语句序号 + 前 160 字定位。
 * - 生产环境升级前请先备份数据库文件（见部署文档）。
 */

const MIGRATIONS_DIR = path.resolve(__dirname, 'migrations');

interface MigrationFile {
  version: string;
  name: string;
  path: string;
}

function listMigrations(): MigrationFile[] {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^V\d+__.+\.sql$/.test(f))
    .map((f) => {
      const version = f.match(/^V(\d+)__/)![1];
      return { version, name: f, path: path.join(MIGRATIONS_DIR, f) };
    })
    .sort((a, b) => parseInt(a.version, 10) - parseInt(b.version, 10));
}

/**
 * 按分号拆分 SQL 文件为语句数组。
 * 正确处理：'...' 字符串字面量（含 \' 与 '' 转义）、-- 行注释、块注释。
 * 旧的实现先 split(';') 再丢弃以 -- 开头的块，导致「注释 + CREATE TABLE」
 * 组合的语句块被整体静默丢弃（V001 丢 23/25 块，sys_user 根本没建）。
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inStr = false;
  let inTrigger = false;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (inStr) {
      if (ch === '\\') {
        cur += ch + (sql[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (ch === "'") inStr = false;
      cur += ch;
      i++;
      continue;
    }
    if (!inTrigger && /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(cur)) inTrigger = true;
    if (ch === "'") {
      inStr = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++; // 跳过行注释
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === ';') {
      // 触发器体（CREATE TRIGGER ... BEGIN ...; END）内部的分号不是语句边界，
      // 只有块尾的 END 才结束触发器（SQLite 触发器体可含多条语句）。
      if (inTrigger && !/\bEND\s*$/i.test(cur)) {
        cur += ch;
        i++;
        continue;
      }
      inTrigger = false;
      const s = cur.trim();
      if (s) out.push(s);
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  const tail = cur.trim();
  if (tail) out.push(tail);
  return out;
}

async function ensureTable(): Promise<void> {
  await withTransaction(async (conn) => {
    await conn.execute(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT NOT NULL PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      )`
    );
  });
}

async function appliedVersions(): Promise<Set<string>> {
  const rows = await queryOne<any>('SELECT GROUP_CONCAT(version) AS v FROM schema_migrations');
  if (!rows || !rows.v) return new Set();
  return new Set(String(rows.v).split(','));
}

export async function runMigrations(): Promise<{ applied: string[]; skipped: string[] }> {
  await ensureTable();

  const migrations = listMigrations();
  // 防护一：迁移目录缺失/为空（镜像打包问题）时必须报错，
  // 否则会静默跳过建表、把问题推迟到业务启动时才爆
  if (migrations.length === 0) {
    throw new Error(`数据库迁移失败: ${MIGRATIONS_DIR} 下没有找到任何迁移 SQL 文件`);
  }

  const applied = await appliedVersions();
  const appliedNow: string[] = [];
  const skipped: string[] = [];

  for (const mig of migrations) {
    if (applied.has(mig.version)) {
      skipped.push(mig.version);
      continue;
    }
    const sql = fs.readFileSync(mig.path, 'utf-8');
    const statements = splitStatements(sql);
    // 防护二：解析出 0 条语句说明文件内容异常，宁可失败也不能静默标记为已应用
    if (statements.length === 0) {
      throw new Error(`数据库迁移失败: ${mig.name} 解析出 0 条语句`);
    }
    let stmtIndex = -1;
    try {
      await withTransaction(async (conn) => {
        for (let i = 0; i < statements.length; i++) {
          stmtIndex = i;
          await conn.query(statements[i]);
        }
        await conn.query('INSERT INTO schema_migrations (version) VALUES (?)', [mig.version]);
      });
      appliedNow.push(mig.version);
      logger.info('migration-applied', { name: mig.name, statements: statements.length });
    } catch (err) {
      // 定位到具体语句：把序号、前 160 字和错误码一起打出来，别只报文件名
      const failed = stmtIndex >= 0 ? statements[stmtIndex] : '';
      logger.error('migration-failed', {
        name: mig.name,
        statementIndex: stmtIndex + 1,
        statementCount: statements.length,
        statement: failed.replace(/\s+/g, ' ').trim().slice(0, 160),
        code: (err as any)?.code,
        errno: (err as any)?.errno,
        message: err instanceof Error ? err.message : String(err),
      });
      throw new Error(`数据库迁移失败: ${mig.name}（第 ${stmtIndex + 1}/${statements.length} 条语句）`);
    }
  }
  return { applied: appliedNow, skipped };
}

/** 作为独立脚本运行时执行迁移 */
if (require.main === module) {
  runMigrations()
    .then((r) => {
      logger.info('migration-done', { applied: r.applied, skipped: r.skipped });
      process.exit(0);
    })
    .catch((err) => {
      logger.error('migration-aborted', { message: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    });
}
