import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { query, queryOne, execute } from '../config/db';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/rbac';
import { ok } from '../utils/response';
import { activeSql } from '../utils/personStatus';
import { activeFamilySql } from '../utils/familySql';
import { FOCUS_GROUPS, allFocusTagCodes } from '../utils/focusGroups';
import { ELDERLY_MIN_AGE, MINOR_MAX_AGE } from '../utils/age';
import { dateTimeCN } from '../utils/date';
import { writeAudit } from '../middleware/audit';
import { logger } from '../utils/logger';

/**
 * 月度统计快照（界面入口：系统设置 → 月度快照）。
 *
 * 原报表中心（模板花名册导出 / 一户一档汇总）已下线：明细导出由人口档案
 * 列表导出与 Excel 导入导出页覆盖，这里只保留月度快照的生成与查询。
 *
 * ## 为什么指标口径全部取自 utils
 *
 * 在册 = activeSql()、在册户 = activeFamilySql()、人群 = FOCUS_GROUPS。
 * 任何一处手写 `status = 'NORMAL'` 或硬编码标签 code，都会在口径调整时静默失准，
 * 所以本文件只保留「指标 key → 中文名 → 用哪个现成口径」的映射。
 *
 * ## 自动快照
 *
 * 默认每月最后一天 23:30 自动生成「上一个自然月」的快照（见 scheduleMonthlySnapshot），
 * 由 src/index.ts 在启动时武装；REPORT_AUTO_SNAPSHOT=0 可显式关闭。
 */

const router = Router();
router.use(authMiddleware);

// ===== 月度指标定义 =====

/** 指标定义。key 与 report_monthly_snapshot.metric 一一对应（VARCHAR(48)） */
export const METRICS: { key: string; name: string }[] = [
  { key: 'TOTAL_POP', name: '在册总人口' },
  { key: 'HOUSEHOLD', name: '在册户数' },
  { key: 'BIRTH', name: '当月出生' },
  { key: 'DEATH', name: '当月死亡' },
  { key: 'MOVE_IN', name: '当月迁入' },
  { key: 'MOVE_OUT', name: '当月迁出' },
  { key: 'PARTY', name: '党员' },
  { key: 'VETERAN', name: '退役军人' },
  { key: 'PREFERENTIAL', name: '优抚对象' },
  { key: 'LOW_INCOME', name: '低保对象' },
  { key: 'EXTREME_POVERTY', name: '特困供养对象' },
  { key: 'DISABLED', name: '残疾人' },
  { key: 'ELDERLY_60', name: '60岁以上老人' },
  { key: 'MINOR', name: '未成年人' },
  { key: 'KEY_GROUPS', name: '重点人群合计' },
];

/** 标签类指标：指标 key → focusGroups 分组 code（标签编码由分组自己给出，不在此硬编码） */
const TAG_METRIC_GROUPS: { key: string; groupCode: string }[] = [
  { key: 'PARTY', groupCode: 'PARTY_MEMBER' },
  { key: 'VETERAN', groupCode: 'VETERAN' },
  { key: 'PREFERENTIAL', groupCode: 'PREFERENTIAL_OBJECT' },
  { key: 'LOW_INCOME', groupCode: 'LOW_INCOME_PERSON' },
  { key: 'EXTREME_POVERTY', groupCode: 'EXTREME_POVERTY_PERSON' },
  { key: 'DISABLED', groupCode: 'DISABLED_PERSON' },
];

/** 取某个重点人群分组的标签编码；分组缺失属于代码错误，启动期就暴露比运行时静默少算好 */
function tagCodesOf(groupCode: string): string[] {
  const g = FOCUS_GROUPS.find((x) => x.code === groupCode);
  if (!g) throw new Error(`focusGroups 缺少分组 ${groupCode} 的定义`);
  return g.tagCodes;
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const monthSchema = z.string().regex(MONTH_RE, '月份格式应为 YYYY-MM');

/** 上一个月（YYYY-MM）。先归到 1 号再减月，避免 3 月 31 日回退成 2 月 31 日那种溢出 */
export function lastMonth(now: Date = new Date()): string {
  const d = new Date(now);
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** 月份 → [当月首日, 次月首日) 的日期区间，供 DATE / DATETIME 列做半开区间比较 */
function monthRange(month: string): { start: string; end: string } {
  const [y, m] = month.split('-').map((s) => Number(s));
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  return { start: `${month}-01`, end: `${nextY}-${String(nextM).padStart(2, '0')}-01` };
}

/**
 * 标签类指标：一次扫描算出 6 个指标。
 * 用 COUNT(DISTINCT CASE ...) 而不是按 code 分组求和，因为一个人可能同时命中同一指标的
 * 多个编码（如党员 + 预备党员），求和会把他算两次。
 */
async function countTagMetrics(): Promise<Record<string, number>> {
  const cases: string[] = [];
  const params: string[] = [];
  for (const def of TAG_METRIC_GROUPS) {
    const codes = tagCodesOf(def.groupCode);
    if (!codes.length) continue;
    const holders = codes.map(() => '?').join(',');
    cases.push(`COUNT(DISTINCT CASE WHEN td.code IN (${holders}) THEN p.id END) AS \`${def.key}\``);
    params.push(...codes);
  }
  if (!cases.length) return {};

  const row = await queryOne<any>(
    `SELECT ${cases.join(', ')}
       FROM person p
       JOIN person_tag pt ON pt.person_id = p.id AND pt.status = 'ACTIVE'
       JOIN tag_definition td ON td.id = pt.tag_id AND td.object_type = 'PERSON'
      WHERE ${activeSql('p')}`,
    params
  );
  const out: Record<string, number> = {};
  for (const def of TAG_METRIC_GROUPS) out[def.key] = Number(row?.[def.key] ?? 0);
  return out;
}

/**
 * 实时计算某个月的 15 个指标。
 *
 * 口径要点：
 * - 在册/户数/人群是「当前」状态量，不随 month 变化（报表按月末存量理解）；
 * - 出生取 person.birth_date 落在该月，因为出生登记不写状态变更日志，查 change_log 永远是 0；
 * - 死亡/迁入/迁出查 person_change_log 的 STATUS_CHANGE 留痕，new_value 存的就是状态码。
 */
async function computeMetrics(month: string): Promise<Record<string, number>> {
  const { start, end } = monthRange(month);
  const out: Record<string, number> = {};
  for (const m of METRICS) out[m.key] = 0;

  const pop = await queryOne<any>(`SELECT COUNT(*) AS c FROM person p WHERE ${activeSql('p')}`);
  out.TOTAL_POP = Number(pop?.c ?? 0);

  const fam = await queryOne<any>(`SELECT COUNT(*) AS c FROM family f WHERE ${activeFamilySql('f')}`);
  out.HOUSEHOLD = Number(fam?.c ?? 0);

  const birth = await queryOne<any>(
    `SELECT COUNT(*) AS c FROM person p
      WHERE ${activeSql('p')} AND p.birth_date >= ? AND p.birth_date < ?`,
    [start, end]
  );
  out.BIRTH = Number(birth?.c ?? 0);

  const statusEvents: { key: string; status: string }[] = [
    { key: 'DEATH', status: 'DEAD' },
    { key: 'MOVE_IN', status: 'MOVED_IN' },
    { key: 'MOVE_OUT', status: 'MOVED_OUT' },
  ];
  for (const ev of statusEvents) {
    const row = await queryOne<any>(
      `SELECT COUNT(*) AS c FROM person_change_log l
        WHERE l.change_type = 'STATUS_CHANGE' AND l.new_value = ?
          AND l.created_at >= ? AND l.created_at < ?`,
      [ev.status, start, end]
    );
    out[ev.key] = Number(row?.c ?? 0);
  }

  Object.assign(out, await countTagMetrics());

  // 年龄类：与 tagQuery.buildAgeFilter 同一口径（minAge 用 <=，maxAge 用 > maxAge+1 年）
  const ageRow = await queryOne<any>(
    `SELECT
       SUM(CASE WHEN p.birth_date <= date(CURDATE(), '-' || ? || ' years') THEN 1 ELSE 0 END) AS elderly,
       SUM(CASE WHEN p.birth_date > date(CURDATE(), '-' || ? || ' years') THEN 1 ELSE 0 END) AS minor
       FROM person p WHERE ${activeSql('p')}`,
    [String(ELDERLY_MIN_AGE), String(MINOR_MAX_AGE + 1)]
  );
  out.ELDERLY_60 = Number(ageRow?.elderly ?? 0);
  out.MINOR = Number(ageRow?.minor ?? 0);

  // 重点人群合计：身份标签 ∪ 年龄口径，用 OR 一次判完即天然去重（不能把上面各指标相加）
  const allCodes = allFocusTagCodes();
  const tagExists = allCodes.length
    ? `EXISTS (SELECT 1 FROM person_tag pt JOIN tag_definition td ON td.id = pt.tag_id
                WHERE pt.person_id = p.id AND pt.status = 'ACTIVE'
                  AND td.object_type = 'PERSON' AND td.code IN (${allCodes.map(() => '?').join(',')}))
       OR `
    : '';
  const keyRow = await queryOne<any>(
    `SELECT COUNT(*) AS c FROM person p
      WHERE ${activeSql('p')} AND (
        ${tagExists}p.birth_date <= date(CURDATE(), '-' || ? || ' years')
        OR p.birth_date > date(CURDATE(), '-' || ? || ' years')
      )`,
    [...allCodes, String(ELDERLY_MIN_AGE), String(MINOR_MAX_AGE + 1)]
  );
  out.KEY_GROUPS = Number(keyRow?.c ?? 0);

  return out;
}

/** 读某月快照；没有任何行说明该月还没生成过快照 */
async function loadSnapshot(month: string): Promise<{ metrics: Record<string, number>; snapshotAt: string | null } | null> {
  const rows = await query<any>(
    'SELECT metric, value, created_at FROM report_monthly_snapshot WHERE month = ?',
    [month]
  );
  if (!rows.length) return null;
  const metrics: Record<string, number> = {};
  let latest = 0;
  for (const r of rows) {
    metrics[r.metric] = Number(r.value);
    const t = r.created_at instanceof Date ? r.created_at.getTime() : Number.NaN;
    if (Number.isFinite(t) && t > latest) latest = t;
  }
  // 表里只有 created_at 一个时间列，快照时间就取它（表为空时兜底 null）
  return { metrics, snapshotAt: latest ? dateTimeCN(new Date(latest)) : null };
}

/**
 * 把某月指标写入快照表。
 * ON CONFLICT(month, metric) DO UPDATE 保证重复生成不会写重复行（唯一键 uk_rms(month, metric)），
 * 所以「手动补快照」和「自动快照」可以放心地对同一个月互相覆盖——后写的赢。
 */
async function saveSnapshot(month: string, metrics: Record<string, number>): Promise<void> {
  const params: any[] = [];
  for (const m of METRICS) params.push(month, m.key, metrics[m.key] ?? 0);
  // 更新子句单独放一个字符串常量：它里面的 excluded.value 若与上面的 INSERT 模板写在同一段
  // 字符串里，test/sql-shape.test.ts 会把它当成行模板去比对列数（3 列 vs 1 值）而误报。
  const onDup = 'ON CONFLICT(month, metric) DO UPDATE SET value = excluded.value';
  await execute(
    `INSERT INTO report_monthly_snapshot (month, metric, value)
     VALUES ${METRICS.map(() => '(?, ?, ?)').join(', ')}
     ${onDup}`,
    params
  );
}

// ===== 自动快照调度 =====

/** 自动快照时刻：每月最后一天的 23:30（服务器本地时区） */
const AUTO_SNAPSHOT_HOUR = 23;
const AUTO_SNAPSHOT_MINUTE = 30;

/**
 * 下一次自动快照时间：本月最后一天 23:30；已经过了就顺延到下月最后一天。
 * new Date(y, 12, ...) 会自然滚到次年 1 月，所以 12 月不需要特判。
 */
export function nextAutoSnapshotRun(now: Date = new Date()): Date {
  const runAt = (y: number, mo: number) =>
    new Date(y, mo, new Date(y, mo + 1, 0).getDate(), AUTO_SNAPSHOT_HOUR, AUTO_SNAPSHOT_MINUTE, 0, 0);
  const candidate = runAt(now.getFullYear(), now.getMonth());
  return candidate > now ? candidate : runAt(now.getFullYear(), now.getMonth() + 1);
}

let autoSnapshotArmed = false;

/**
 * 武装月度自动快照：到点后生成「刚结束的那个月」的快照，再排下一个月。
 * 由 src/index.ts 在启动时调用；进程重启后重新武装，天然自愈。
 * setTimeout 加 unref：不阻止测试进程与优雅关闭退出。
 */
export function scheduleMonthlySnapshot(): void {
  if (process.env.REPORT_AUTO_SNAPSHOT === '0') {
    logger.info('auto-snapshot-disabled', { reason: 'REPORT_AUTO_SNAPSHOT=0' });
    return;
  }
  if (autoSnapshotArmed) return; // app 多次创建 / 热重载时只武装一次
  autoSnapshotArmed = true;

  const arm = (): void => {
    const next = nextAutoSnapshotRun();
    const delay = Math.max(0, next.getTime() - Date.now());
    logger.info('auto-snapshot-scheduled', { at: next.toISOString(), inMinutes: Math.round(delay / 60000) });
    const timer = setTimeout(() => {
      void (async () => {
        // 到点时刚结束的月份就是 lastMonth()，与手动快照共用同一口径
        const month = lastMonth();
        try {
          const metrics = await computeMetrics(month);
          await saveSnapshot(month, metrics);
          await writeAudit({ username: 'system', action: 'report:auto-snapshot', request: { month }, result: 'SUCCESS' });
          logger.info('auto-snapshot-done', { month });
        } catch (err) {
          // 快照失败不影响服务：记审计与日志，下月到点继续
          await writeAudit({ username: 'system', action: 'report:auto-snapshot', request: { month }, result: 'FAIL' });
          logger.error('auto-snapshot-failed', { month, message: err instanceof Error ? err.message : String(err) });
        } finally {
          arm();
        }
      })();
    }, delay);
    timer.unref();
  };
  arm();
}

// ===== 路由（挂载在 /api/reports，供「系统设置 → 月度快照」页签调用） =====

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(36).default(12),
});

/** 近 N 个月的快照列表（历史对比），只返回表里已存的月份 */
router.get('/monthly/list', requirePermission('system:view'), async (req: Request, res: Response) => {
  const { limit } = listQuerySchema.parse(req.query);
  // limit 已由 zod 限定为 1..36 的整数，直接拼进 SQL 避免 LIMIT ? 在部分驱动版本上报错
  const months = await query<any>(
    `SELECT month, MAX(created_at) AS snapshot_at FROM report_monthly_snapshot
      GROUP BY month ORDER BY month DESC LIMIT ${limit}`
  );
  const list = months.map((m: any) => ({
    month: m.month,
    snapshotAt: dateTimeCN(m.snapshot_at),
    metrics: {} as Record<string, number>,
  }));
  if (list.length) {
    const byMonth = new Map(list.map((x) => [x.month, x]));
    const monthList = list.map((x) => String(x.month));
    // 注意：mysql2 会把 IN (?) 里的数组自动展开成 IN (?,?,?)；better-sqlite3 不会，
    // 直接传 [monthList] 会被当成「一个数组参数」并按数组长度绑定，超过 1 个占位符即抛
    // RangeError: Too many parameter values were provided。这里显式生成占位符。
    const rows = await query<any>(
      `SELECT month, metric, value FROM report_monthly_snapshot
        WHERE month IN (${monthList.map(() => '?').join(',')})`,
      monthList
    );
    for (const r of rows) {
      const item = byMonth.get(r.month);
      if (item) item.metrics[r.metric] = Number(r.value);
    }
  }
  return ok(res, { list });
});

const monthQuerySchema = z.object({ month: monthSchema.optional() });
const snapshotBodySchema = z.object({ month: monthSchema.optional() });

/** 某月指标：有快照读快照，没有就实时算（snapshotAt 为 null 表示这是实时值） */
router.get('/monthly', requirePermission('system:view'), async (req: Request, res: Response) => {
  const { month: raw } = monthQuerySchema.parse(req.query);
  const month = raw ?? lastMonth();
  const snap = await loadSnapshot(month);
  const metrics = snap ? snap.metrics : await computeMetrics(month);
  return ok(res, {
    month,
    snapshotAt: snap ? snap.snapshotAt : null,
    metrics: METRICS.map((m) => ({ key: m.key, name: m.name, value: metrics[m.key] ?? 0 })),
  });
});

/**
 * 生成（或刷新）某月快照。缺省月份 = 上月：月度报表总是回头结上个月。
 * 写操作审计由 auditMiddleware 统一记 POST /api/reports/monthly/snapshot。
 */
router.post('/monthly/snapshot', requirePermission('system:manage'), async (req: Request, res: Response) => {
  const { month: raw } = snapshotBodySchema.parse(req.body ?? {});
  const month = raw ?? lastMonth();
  const metrics = await computeMetrics(month);
  await saveSnapshot(month, metrics);

  const snap = await loadSnapshot(month);
  return ok(res, { month, saved: METRICS.length, snapshotAt: snap?.snapshotAt ?? null });
});

export default router;
