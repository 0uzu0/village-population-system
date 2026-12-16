import Database from 'better-sqlite3';
import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs';
import path from 'path';
import { env } from './env';
import { logger } from '../utils/logger';

/**
 * 数据库访问层（SQLite / better-sqlite3，单文件、单进程）。
 *
 * 为什么改成 SQLite（v2.9.0）：
 * - 本系统部署在村里/一台小主机上，数据量在万级，一个 SQLite 文件足够；
 *   少一个 MySQL 容器、少一套账号/卷/初始化流程，单容器即可交付；
 * - 备份/回滚变成「带一份文件」，没有 mysqldump / 字符集 / 时区这些环节。
 *
 * 并发模型（重要，改这里前先读）：
 * - better-sqlite3 是同步驱动，一个进程只开一个连接；写事务期间别的请求不能插进来，
 *   否则会混进同一个事务（和 mysql2 多连接的行为不同）。
 * - 所有顶层 query/execute 都在一条 Promise 队列上串行执行；withTransaction 独占队列
 *   直到事务提交/回滚。事务回调里再调用顶层 query/execute 时，通过 AsyncLocalStorage
 *   识别出「我在事务里」，直接复用事务连接（同一事务），不会自己等自己死锁。
 * - 因此请求处理里**不要**在 withTransaction 回调里 await 很慢的非数据库操作（文件、
 *   远程请求），否则会挡住其它请求的 SQL。本系统现有事务都是纯数据库操作。
 *
 * 与 MySQL 方言的差异（业务 SQL 已改写为 SQLite 方言，见 src/db/migrations 与各模块）：
 * - 时间函数 NOW()/CURDATE()/DATE_FORMAT()/TIMESTAMPDIFF() 由本文件注册为自定义函数，
 *   统一按北京时间（UTC+8）计算，不依赖进程 TZ；日期/时间列以 TEXT 存储
 *   （'YYYY-MM-DD' / 'YYYY-MM-DD HH:MM:SS'），读出就是字符串，不存在时区换算。
 * - MySQL 的 utf8mb4_unicode_ci 大小写不敏感：SQLite 列级用 COLLATE NOCASE（仅 ASCII），
 *   业务上的中文/全角问题仍由 searchText.ts 的归一化 + REPLACE 处理。
 */

/**
 * 慢 SQL 阈值（毫秒）。超过即在 stderr 打一条 warn 日志，便于排查「接口莫名变慢」。
 * 设 0 可关闭。默认 200ms——本系统数据量在万级，超过 200ms 的查询基本都有优化空间。
 */
const SLOW_SQL_MS = Number(process.env.SLOW_SQL_MS ?? 200);

/** 压成一行并截断，避免超长 SQL 把日志撑爆 */
function summarizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * 计时执行。注意**只记录参数个数，不记录参数值**——
 * 参数里常有身份证号、手机号等敏感信息，不能落到日志。
 */
/**
 * 把 better-sqlite3 的错误码映射回旧代码里判断的「MySQL 错误码」：
 * - SQLITE_CONSTRAINT_UNIQUE / SQLITE_CONSTRAINT_PRIMARYKEY → ER_DUP_ENTRY
 *   （person.ts / pending.ts / statusRules.ts 里靠它把唯一键冲突转成 409 或忽略）；
 * - SQLITE_ERROR 且消息是 no such table → ER_NO_SUCH_TABLE
 *   （statusRules.ts 用它兼容还没跑 V034 迁移的旧库）。
 * 原错误码保留在 err.sqliteCode，排查时仍能看到底层原因。
 */
function normalizeDbError(err: any): any {
  if (!err || typeof err !== 'object' || typeof err.code !== 'string') return err;
  if (!err.code.startsWith('SQLITE_')) return err;
  const msg = String(err.message || '');
  if (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    err.sqliteCode = err.code;
    err.code = 'ER_DUP_ENTRY';
  } else if (err.code === 'SQLITE_ERROR' && /no such table/i.test(msg)) {
    err.sqliteCode = err.code;
    err.code = 'ER_NO_SUCH_TABLE';
  }
  return err;
}

async function timed<T>(sql: string, params: any[], run: () => T | Promise<T>): Promise<T> {
  const start = Date.now();
  try {
    return await run();
  } catch (err) {
    throw normalizeDbError(err);
  } finally {
    const cost = Date.now() - start;
    if (SLOW_SQL_MS > 0 && cost >= SLOW_SQL_MS) {
      logger.warn('slow-sql', { cost, paramCount: params.length, sql: summarizeSql(sql) });
    }
  }
}

// ===== 北京时间工具（与 utils/date.ts 的 CN_OFFSET_MS 同口径，避免依赖进程 TZ） =====

const CN_OFFSET_MS = 8 * 60 * 60 * 1000;
const pad2 = (n: number): string => String(n).padStart(2, '0');

interface DateParts {
  y: number;
  m: number;
  d: number;
  H: number;
  M: number;
  S: number;
}

function cnParts(ms: number): DateParts {
  // 按 UTC 取字段等价于「把时刻平移到 UTC+8 后读墙上时间」
  const t = new Date(ms + CN_OFFSET_MS);
  return {
    y: t.getUTCFullYear(),
    m: t.getUTCMonth() + 1,
    d: t.getUTCDate(),
    H: t.getUTCHours(),
    M: t.getUTCMinutes(),
    S: t.getUTCSeconds(),
  };
}

function formatDateTimeCN(ms: number): string {
  const p = cnParts(ms);
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)} ${pad2(p.H)}:${pad2(p.M)}:${pad2(p.S)}`;
}

function formatDateCN(ms: number): string {
  const p = cnParts(ms);
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
}

/** 解析库里存的时间文本（'YYYY-MM-DD[ HH:MM[:SS]]'，按北京时间理解）或 Date 为毫秒时间戳 */
function parseDbMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(
    String(value).trim()
  );
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const H = Number(m[4] ?? 0);
  const Mi = Number(m[5] ?? 0);
  const S = Number(m[6] ?? 0);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || H > 23 || Mi > 59 || S > 59) return null;
  return Date.UTC(y, mo - 1, d, H, Mi, S) - CN_OFFSET_MS;
}

function parseDbParts(value: unknown): DateParts | null {
  const ms = parseDbMs(value);
  return ms === null ? null : cnParts(ms);
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * DATE_FORMAT(value, fmt) 的 SQLite 实现。
 * 只实现业务里用得到的占位符（%Y %y %m %c %d %e %H %k %h %I %i %s %S %M %b %p %%）；
 * 其余占位符原样输出，避免静默产出怪结果。
 */
function sqlDateFormat(value: unknown, fmt: unknown): string | null {
  const p = parseDbParts(value);
  if (!p || typeof fmt !== 'string') return null;
  let out = '';
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i];
    if (ch !== '%') {
      out += ch;
      continue;
    }
    const tok = fmt[++i] ?? '';
    switch (tok) {
      case 'Y': out += String(p.y); break;
      case 'y': out += pad2(p.y % 100); break;
      case 'm': out += pad2(p.m); break;
      case 'c': out += String(p.m); break;
      case 'd': out += pad2(p.d); break;
      case 'e': out += String(p.d); break;
      case 'H': out += pad2(p.H); break;
      case 'k': out += String(p.H); break;
      case 'h':
      case 'I': out += pad2(p.H % 12 || 12); break;
      case 'i': out += pad2(p.M); break;
      case 's':
      case 'S': out += pad2(p.S); break;
      case 'M': out += MONTH_NAMES[p.m - 1]; break;
      case 'b': out += MONTH_NAMES[p.m - 1].slice(0, 3); break;
      case 'p': out += p.H < 12 ? 'AM' : 'PM'; break;
      case '%': out += '%'; break;
      default: out += '%' + tok; break;
    }
  }
  return out;
}

function cmpDateTime(a: DateParts, b: DateParts): number {
  return (
    a.y - b.y || a.m - b.m || a.d - b.d || a.H - b.H || a.M - b.M || a.S - b.S
  );
}

/** from ≤ to 的完整月数 */
function fullMonths(from: DateParts, to: DateParts): number {
  let months = (to.y - from.y) * 12 + (to.m - from.m);
  const f = { y: 0, m: 0, d: from.d, H: from.H, M: from.M, S: from.S };
  const t = { y: 0, m: 0, d: to.d, H: to.H, M: to.M, S: to.S };
  if (cmpDateTime(t, f) < 0) months -= 1;
  return months;
}

/** from ≤ to 的完整年数 */
function fullYears(from: DateParts, to: DateParts): number {
  let years = to.y - from.y;
  const f = { ...from, y: 0 };
  const t = { ...to, y: 0 };
  if (cmpDateTime(t, f) < 0) years -= 1;
  return years;
}

/**
 * TIMESTAMPDIFF(unit, a, b) 的 SQLite 实现（MySQL 语义：b - a，按完整单位数取整、向零截断）。
 * 业务里用到 YEAR（年龄分桶、超 120 岁校验）；其余单位一并实现以防后续用到。
 */
function sqlTimestampDiff(unit: unknown, a: unknown, b: unknown): number | null {
  const pa = parseDbParts(a);
  const pb = parseDbParts(b);
  if (!pa || !pb) return null;
  const u = String(unit ?? '').toUpperCase();
  const msA = parseDbMs(a) as number;
  const msB = parseDbMs(b) as number;
  const diff = msB - msA;
  switch (u) {
    case 'SECOND': return Math.trunc(diff / 1000);
    case 'MINUTE': return Math.trunc(diff / 60000);
    case 'HOUR': return Math.trunc(diff / 3600000);
    case 'DAY': return Math.trunc(diff / 86400000);
    case 'WEEK': return Math.trunc(diff / 604800000);
    case 'MONTH': {
      const forward = cmpDateTime(pa, pb) <= 0;
      const n = forward ? fullMonths(pa, pb) : fullMonths(pb, pa);
      return forward ? n : -n;
    }
    case 'YEAR': {
      const forward = cmpDateTime(pa, pb) <= 0;
      const n = forward ? fullYears(pa, pb) : fullYears(pb, pa);
      return forward ? n : -n;
    }
    default: return null;
  }
}

/** 注册 MySQL 兼容函数，业务 SQL 里的 NOW()/CURDATE()/DATE_FORMAT()/TIMESTAMPDIFF() 直接可用 */
function registerSqlFunctions(d: Database.Database): void {
  // NOW/CURDATE 每行/每条语句都要现取值，不能标记 deterministic
  d.function('NOW', { deterministic: false }, () => formatDateTimeCN(Date.now()));
  d.function('CURDATE', { deterministic: false }, () => formatDateCN(Date.now()));
  d.function('DATE_FORMAT', { deterministic: true }, (v: unknown, fmt: unknown) =>
    sqlDateFormat(v, fmt)
  );
  d.function('TIMESTAMPDIFF', { deterministic: true }, (unit: unknown, a: unknown, b: unknown) =>
    sqlTimestampDiff(unit, a, b)
  );
}

// ===== 参数与返回值适配 =====

/**
 * 把 JS 值转成 better-sqlite3 可绑定的值：
 * - undefined → NULL（旧 mysql2 直接报错，这里宽松处理更稳）；
 * - boolean → 0/1（库里 TINYINT(1) 改成了 INTEGER）；
 * - Date → 北京时间 'YYYY-MM-DD HH:MM:SS'（旧连接 timezone +08:00 的同口径）。
 * 注意参数里不要塞裸对象（better-sqlite3 会抛 TypeError），JSON 列请先 JSON.stringify。
 */
function toBindValue(v: any): any {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return formatDateTimeCN(v.getTime());
  if (typeof v === 'bigint') return Number(v);
  return v;
}

/** 与 mysql2 的 ResultSetHeader 同形状（业务代码读 affectedRows / insertId） */
export interface ResultSetHeader {
  fieldCount: number;
  affectedRows: number;
  insertId: number;
  info: string;
  serverStatus: number;
  warningStatus: number;
  changedRows: number;
}

export interface RowDataPacket {
  [column: string]: any;
}

function makeHeader(info: Database.RunResult): ResultSetHeader {
  return {
    fieldCount: 0,
    affectedRows: info.changes,
    insertId: Number(info.lastInsertRowid),
    info: '',
    serverStatus: 0,
    warningStatus: 0,
    changedRows: info.changes,
  };
}

function emptyHeader(): ResultSetHeader {
  return { fieldCount: 0, affectedRows: 0, insertId: 0, info: '', serverStatus: 0, warningStatus: 0, changedRows: 0 };
}

/**
 * 执行一条语句，返回 mysql2 风格的二元组 [结果, 字段]：
 * - SELECT/PRAGMA 等有结果集的语句 → [rows, []]；
 * - INSERT/UPDATE/DELETE 等写语句 → [ResultSetHeader, []]。
 * 业务的事务代码里写的是 `const r = await conn.query(sql); r[0].insertId` / `const [rows] = ...`，
 * 为了少改业务代码，这里保持同样的返回形状。
 */
function runStatement(d: Database.Database, sql: string, params: any[]): [any, any] {
  const stmt = d.prepare(sql);
  const args = params.map(toBindValue);
  if (stmt.reader) {
    return [stmt.all(...args), []];
  }
  const info = stmt.run(...args);
  return [makeHeader(info), []];
}

// ===== 连接管理 =====

let db: Database.Database | null = null;
let openedFor: string | null = null;

/**
 * SQLite 打不开时，把「为什么打不开」写进日志和错误消息。
 *
 * better-sqlite3 对目录不存在/无权限/文件只读统一抛 "unable to open database file"。
 * 新部署最常见的情况是：容器以 node(uid 1000) 运行，而 Docker 自动创建的 bind 目录
 * 属主是 root——此时 mkdirSync 对已存在目录是空操作，真正的失败发生在 new Database(file)。
 * 只打一句 SQLITE_CANTOPEN 只能靠猜；这里把库路径、目录属主/权限、当前 uid 一并带出。
 */
function sqliteOpenFailureDetails(file: string): { details: string; hint: string } {
  const dir = path.dirname(file);
  const parts: string[] = [];
  let dirWritable = false;
  try {
    const st = fs.statSync(dir);
    parts.push(`dir=${dir}`, `dirUid=${st.uid}`, `dirMode=${(st.mode & 0o777).toString(8).padStart(4, '0')}`);
    try {
      fs.accessSync(dir, fs.constants.W_OK);
      dirWritable = true;
    } catch {
      dirWritable = false;
    }
    parts.push(`dirWritable=${dirWritable}`);
  } catch (err) {
    parts.push(`dir=${dir}`, `dirStatFailed=${err instanceof Error ? err.message : String(err)}`);
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'n/a';
  const gid = typeof process.getgid === 'function' ? process.getgid() : 'n/a';
  parts.push(`uid=${uid}`, `gid=${gid}`);
  try {
    const st = fs.statSync(file);
    parts.push(`fileUid=${st.uid}`, `fileMode=${(st.mode & 0o777).toString(8).padStart(4, '0')}`);
  } catch {
    /* 首次启动时文件本来就不存在，属正常情况 */
  }
  return {
    details: parts.join(' '),
    hint:
      `SQLite 无法打开数据库文件 ${file}（当前运行用户 uid=${uid}）。` +
      '请确认该文件所在目录存在且对运行用户可写：本镜像默认以 node(uid 1000) 运行，' +
      '宿主机上执行 sudo chown -R 1000:1000 <DATA_DIR_HOST> 后重启容器；' +
      '若使用 ./scripts/update.sh 部署，脚本会自动创建目录并 chown。',
  };
}

/** 惰性打开 SQLite 文件（首次使用时才建库建目录，方便单测/脚本在设置 DB_PATH 后导入） */
function openDb(): Database.Database {
  const file = env.dbPath;
  if (db && openedFor === file) return db;
  if (db) {
    try {
      db.close();
    } catch {
      /* 忽略关闭旧句柄的异常，下面会重新打开 */
    }
  }
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  let d: Database.Database;
  try {
    d = new Database(file);
  } catch (err) {
    if (file === ':memory:') throw err;
    const { details, hint } = sqliteOpenFailureDetails(file);
    logger.error('sqlite-open-failed', {
      file,
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
      details,
      hint,
    });
    throw new Error(`${err instanceof Error ? err.message : String(err)}；${hint}（诊断：${details}）`);
  }
  d.pragma('busy_timeout = 5000');
  // journal_mode=DELETE：库保持单文件（不生成 -wal/-shm 伴生文件），
  // 备份/拷贝/挂载卷的行为最直观；在线备份走 db.backup()（见 scripts/db-backup.mjs）。
  d.pragma('journal_mode = DELETE');
  registerSqlFunctions(d);
  db = d;
  openedFor = file;
  logger.info('sqlite-opened', { file });
  return d;
}

/** 关闭当前连接（优雅退出 / 脚本 / 测试清理用） */
export function closeDb(): void {
  if (!db) return;
  try {
    db.close();
  } catch (err) {
    logger.warn('sqlite-close-failed', { message: err instanceof Error ? err.message : String(err) });
  }
  db = null;
  openedFor = null;
}

/** 当前是否有打开的数据库连接（测试/脚本用） */
export function isDbOpen(): boolean {
  return db !== null;
}

// ===== 串行队列 + 事务上下文 =====

interface TxContext {
  readonly db: Database.Database;
  readonly conn: DbConnection;
  active: boolean;
}

const txStore = new AsyncLocalStorage<TxContext>();
let queue: Promise<unknown> = Promise.resolve();

/** 把任务排到队列尾部（队列本身永不 reject，失败由返回的 run 传给调用方） */
function enqueue<T>(task: () => Promise<T> | T): Promise<T> {
  const run = queue.then(() => task());
  queue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * 顶层查询/执行入口：
 * - 在事务回调（含其 await 链）里 → 直接复用事务连接（同一事务）；
 * - 否则 → 排队串行执行（事务进行中时会等事务结束）。
 */
function withDb<T>(sql: string, params: any[], fn: (d: Database.Database) => T): Promise<T> {
  const ctx = txStore.getStore();
  if (ctx && ctx.active) {
    return timed(sql, params, () => fn(ctx.db));
  }
  return enqueue(() => timed(sql, params, () => fn(openDb())));
}

/**
 * 事务连接适配器（回调参数 conn 的类型）。
 * 方法形状与旧 mysql2 的 PoolConnection 对齐：query/execute 返回 [结果, 字段]。
 */
export class DbConnection {
  constructor(private readonly d: Database.Database) {}

  async query<T = any>(sql: string, params: any[] = []): Promise<[T, any]> {
    return timed(sql, params, () => runStatement(this.d, sql, params) as [T, any]);
  }

  async execute<T = any>(sql: string, params: any[] = []): Promise<[T, any]> {
    return timed(sql, params, () => runStatement(this.d, sql, params) as [T, any]);
  }

  /** 以下三个仅用于兼容旧代码/工具调用；业务里请用 withTransaction */
  async beginTransaction(): Promise<void> {
    this.d.exec('BEGIN IMMEDIATE');
  }

  async commit(): Promise<void> {
    this.d.exec('COMMIT');
  }

  async rollback(): Promise<void> {
    this.d.exec('ROLLBACK');
  }

  release(): void {
    /* 单连接由 db 层统一持有，无连接可归还 */
  }
}

export interface QueryOptions {
  /** 是否在单连接事务中执行（保留旧接口，实际请直接用 withTransaction） */
  transaction?: boolean;
}

/** 便捷查询：返回行数组 */
export async function query<T = RowDataPacket[]>(
  sql: string,
  params: any[] = []
): Promise<T[]> {
  return withDb(sql, params, (d) => {
    const stmt = d.prepare(sql);
    const args = params.map(toBindValue);
    if (!stmt.reader) {
      // 极少数把写语句交给 query 的调用：执行掉并返回空行数组
      stmt.run(...args);
      return [] as unknown as T[];
    }
    return stmt.all(...args) as T[];
  });
}

/** 便捷查询：返回单行 */
export async function queryOne<T = RowDataPacket>(
  sql: string,
  params: any[] = []
): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return (rows[0] as T) ?? null;
}

/** 执行写操作，返回影响行数与 insertId（与旧 mysql2 ResultSetHeader 同形状） */
export async function execute(
  sql: string,
  params: any[] = []
): Promise<ResultSetHeader> {
  return withDb(sql, params, (d) => {
    const stmt = d.prepare(sql);
    const args = params.map(toBindValue);
    if (stmt.reader) {
      stmt.all(...args);
      return emptyHeader();
    }
    return makeHeader(stmt.run(...args));
  });
}

let savepointSeq = 0;

/**
 * 在事务中执行回调，自动提交/回滚。
 * 回调里的顶层 query/execute 会自动加入本事务；嵌套调用 withTransaction 时用 SAVEPOINT。
 */
export async function withTransaction<T>(fn: (conn: DbConnection) => Promise<T>): Promise<T> {
  const existing = txStore.getStore();
  if (existing && existing.active) {
    // 嵌套事务：同一连接 + SAVEPOINT，内层失败只回滚内层
    const name = `sp_${++savepointSeq}`;
    existing.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = await fn(existing.conn);
      existing.db.exec(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (err) {
      try {
        existing.db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
        existing.db.exec(`RELEASE SAVEPOINT ${name}`);
      } catch (rbErr) {
        logger.error('savepoint-rollback-failed', {
          savepoint: name,
          message: rbErr instanceof Error ? rbErr.message : String(rbErr),
        });
      }
      throw err;
    }
  }

  return enqueue(async () => {
    const d = openDb();
    const conn = new DbConnection(d);
    d.exec('BEGIN IMMEDIATE');
    const ctx: TxContext = { db: d, conn, active: true };
    try {
      const result = await txStore.run(ctx, () => fn(conn));
      d.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        if (d.inTransaction) d.exec('ROLLBACK');
      } catch (rbErr) {
        logger.error('tx-rollback-failed', {
          message: rbErr instanceof Error ? rbErr.message : String(rbErr),
        });
      }
      throw err;
    } finally {
      ctx.active = false;
    }
  });
}

/**
 * 兼容旧导出：业务里少数地方把 pool 传给按 mysql2 风格写的工具函数
 * （如 loadPopulationTagDefs(pool) / assertPopulationTagsAllowed(pool, ...)），
 * 它们按 `[rows, fields]` 解包或做了两种形状归一，所以这里保持同形状。
 * 新代码请不要再用 pool，直接用 query/queryOne/execute/withTransaction。
 */
export const pool = {
  async query<T = any>(sql: string, params: any[] = []): Promise<[T, any]> {
    return withDb(sql, params, (d) => runStatement(d, sql, params) as [T, any]);
  },
  async execute<T = any>(sql: string, params: any[] = []): Promise<[T, any]> {
    return withDb(sql, params, (d) => runStatement(d, sql, params) as [T, any]);
  },
  async end(): Promise<void> {
    closeDb();
  },
};
