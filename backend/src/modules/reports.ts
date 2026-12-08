import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { query, queryOne, execute } from '../config/db';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/rbac';
import { ok } from '../utils/response';
import { activeSql } from '../utils/personStatus';
import { activeFamilySql, activeMemberCountSql } from '../utils/familySql';
import { FOCUS_GROUPS, allFocusTagCodes } from '../utils/focusGroups';
import { calcAge, ELDERLY_MIN_AGE, MINOR_MAX_AGE } from '../utils/age';
import { dateTimeCN, formatDateOrEmpty, today } from '../utils/date';
import { disabilityLevelLabel } from '../utils/disability';
import { streamPersonRecords, sendXlsx, ExportParams } from './excel/export';

/**
 * 报表中心：内置模板花名册导出 + 月度统计快照。
 *
 * ## 为什么筛选条件不在这里再写一遍
 *
 * 人员类报表的筛选必须与「人口档案列表 / Excel 导出」完全同口径，否则用户会遇到
 * 「筛完导出是另一批人」——这个坑在 export.ts 里已经用 buildExportWhere 统一过一次，
 * 这里直接复用 streamPersonRecords，只是把「字段 key → 单元格」换成「报表列 → 单元格」。
 *
 * ## 为什么指标口径全部取自 utils
 *
 * 在册 = activeSql()、在册户 = activeFamilySql()、人群 = FOCUS_GROUPS。
 * 任何一处手写 `status = 'NORMAL'` 或硬编码标签 code，都会在口径调整时静默失准，
 * 所以本文件只保留「指标 key → 中文名 → 用哪个现成口径」的映射。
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
function lastMonth(): string {
  const d = new Date();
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
       SUM(CASE WHEN p.birth_date <= DATE_SUB(CURDATE(), INTERVAL ? YEAR) THEN 1 ELSE 0 END) AS elderly,
       SUM(CASE WHEN p.birth_date > DATE_SUB(CURDATE(), INTERVAL ? YEAR) THEN 1 ELSE 0 END) AS minor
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
        ${tagExists}p.birth_date <= DATE_SUB(CURDATE(), INTERVAL ? YEAR)
        OR p.birth_date > DATE_SUB(CURDATE(), INTERVAL ? YEAR)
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

// ===== 报表模板 =====

type TemplateKey = 'LOW_INCOME' | 'DISABILITY' | 'ELDERLY_60' | 'FOCUS_ALL' | 'HOUSEHOLD';

interface ReportColumn {
  label: string;
  value: (row: any) => unknown;
}

interface ReportTemplate {
  key: TemplateKey;
  name: string;
  description: string;
  /** 人员类模板的人群口径：单个分组 code；FOCUS_ALL 用 allFocusTags 表示全部 */
  focusGroupCode?: string;
  allFocusTags?: boolean;
  /** 年龄类模板的年龄下限（取 utils/age 常量，与人口档案筛选同口径） */
  minAge?: number;
  columns: ReportColumn[];
}

const genderText = (v: unknown): string => (v === 'MALE' ? '男' : v === 'FEMALE' ? '女' : '');
const text = (v: unknown): string => (v == null ? '' : String(v));

/**
 * 一个人命中的重点人群中文名（按 FOCUS_GROUPS 定义顺序，用「、」连接）。
 * 年龄类分组没有标签编码，按年龄区间判断；身份类分组按 ACTIVE 标签判断。
 */
function matchedFocusLabels(row: any): string[] {
  const codes = String(row.tag_codes ?? '')
    .split(',')
    .filter((s) => s !== '');
  const age = calcAge(row.birth_date);
  const labels: string[] = [];
  for (const g of FOCUS_GROUPS) {
    const hitTag = g.tagCodes.some((c) => codes.includes(c));
    const isAge = g.minAge !== undefined || g.maxAge !== undefined;
    const hitAge =
      isAge &&
      age !== null &&
      (g.minAge === undefined || age >= g.minAge) &&
      (g.maxAge === undefined || age <= g.maxAge);
    if (hitTag || hitAge) labels.push(g.label);
  }
  return labels;
}

const TEMPLATES: ReportTemplate[] = [
  {
    key: 'LOW_INCOME',
    name: '低保人员花名册',
    description: '持有「低保对象」标签的在册人员',
    focusGroupCode: 'LOW_INCOME_PERSON',
    columns: [
      { label: '姓名', value: (r) => text(r.name) },
      { label: '性别', value: (r) => genderText(r.gender) },
      { label: '出生日期', value: (r) => formatDateOrEmpty(r.birth_date) },
      { label: '身份证号', value: (r) => text(r.id_card) },
      { label: '手机号', value: (r) => text(r.phone) },
      { label: '所属村庄', value: (r) => text(r.village) },
      { label: '所属网格', value: (r) => text(r.grid_name) },
      { label: '所属家庭', value: (r) => text(r.family_name) },
      { label: '与户主关系', value: (r) => text(r.relation) },
    ],
  },
  {
    key: 'DISABILITY',
    name: '残疾人员台账',
    description: '持有「残疾人」标签的在册人员，含残疾等级与监护人',
    focusGroupCode: 'DISABLED_PERSON',
    columns: [
      { label: '姓名', value: (r) => text(r.name) },
      { label: '性别', value: (r) => genderText(r.gender) },
      { label: '出生日期', value: (r) => formatDateOrEmpty(r.birth_date) },
      { label: '身份证号', value: (r) => text(r.id_card) },
      { label: '残疾类别', value: (r) => text(r.disability_type) },
      { label: '残疾等级', value: (r) => disabilityLevelLabel(r.disability_level) },
      { label: '残疾证号', value: (r) => text(r.disability_card) },
      { label: '监护人', value: (r) => text(r.guardian_name) },
      { label: '监护人手机', value: (r) => text(r.guardian_phone) },
      { label: '所属村庄', value: (r) => text(r.village) },
    ],
  },
  {
    key: 'ELDERLY_60',
    name: '60岁以上老人名单',
    description: '按出生日期推算年龄满 60 周岁的在册人员',
    minAge: ELDERLY_MIN_AGE,
    columns: [
      { label: '姓名', value: (r) => text(r.name) },
      { label: '性别', value: (r) => genderText(r.gender) },
      { label: '出生日期', value: (r) => formatDateOrEmpty(r.birth_date) },
      { label: '年龄', value: (r) => calcAge(r.birth_date) ?? '' },
      { label: '身份证号', value: (r) => text(r.id_card) },
      { label: '手机号', value: (r) => text(r.phone) },
      { label: '所属村庄', value: (r) => text(r.village) },
      { label: '所属网格', value: (r) => text(r.grid_name) },
    ],
  },
  {
    key: 'FOCUS_ALL',
    name: '重点人群汇总',
    description: '持有任一重点人群标签的在册人员，一人一行',
    allFocusTags: true,
    columns: [
      { label: '姓名', value: (r) => text(r.name) },
      { label: '所属村庄', value: (r) => text(r.village) },
      { label: '人群类别', value: (r) => matchedFocusLabels(r).join('、') },
    ],
  },
  {
    key: 'HOUSEHOLD',
    name: '一户一档汇总',
    description: '在册家庭一户一行，家庭人数只统计在册成员',
    // 家庭表没有户籍地址列，取户主的户籍地址，没有户主时退回家庭地址
    columns: [
      { label: '户号', value: (f) => text(f.family_no) },
      { label: '户主', value: (f) => text(f.head_name) },
      { label: '家庭人数', value: (f) => Number(f.member_count ?? 0) },
      { label: '所属村庄', value: (f) => text(f.village) },
      { label: '所属网格', value: (f) => text(f.grid_name) },
      { label: '户籍地址', value: (f) => text(f.hukou_address || f.address) },
    ],
  },
];

const TEMPLATE_MAP = new Map<string, ReportTemplate>(TEMPLATES.map((t) => [t.key, t]));

const exportBodySchema = z.object({
  template: z.enum(['LOW_INCOME', 'DISABILITY', 'ELDERLY_60', 'FOCUS_ALL', 'HOUSEHOLD']),
  keyword: z.string().optional(),
  /** 村庄多选（逗号分隔），与人员列表同口径 */
  villages: z.string().max(512).optional(),
  gridId: z.coerce.number().optional(),
  familyId: z.coerce.number().optional(),
  gender: z.string().optional(),
  status: z.string().optional(),
  activeOnly: z.boolean().optional().default(true),
});

type ExportBody = z.infer<typeof exportBodySchema>;

/** 标签编码 → tag_definition.id 列表（buildExportWhere 的 tagIds 用的是 id） */
async function resolveTagIds(codes: string[]): Promise<string | null> {
  if (!codes.length) return '';
  const rows = await query<any>('SELECT id FROM tag_definition WHERE code IN (?)', [codes]);
  // 编码一个都不存在（标签被下线）：返回 null 让调用方出空表，而不是退化成「不筛选」导出全量
  if (!rows.length) return null;
  return rows.map((r: any) => String(r.id)).join(',');
}

function templateTagCodes(tpl: ReportTemplate): string[] {
  if (tpl.allFocusTags) return allFocusTagCodes();
  if (tpl.focusGroupCode) return tagCodesOf(tpl.focusGroupCode);
  return [];
}

/** 按模板产出表头与行（家庭类查 family，人员类走 export.ts 的同一套筛选） */
async function buildTemplateRows(tpl: ReportTemplate, body: ExportBody): Promise<{ headers: string[]; rows: any[][] }> {
  const headers = tpl.columns.map((c) => c.label);
  const rows: any[][] = [];

  if (tpl.key === 'HOUSEHOLD') {
    const where: string[] = [activeFamilySql('f')];
    const params: any[] = [];
    const villages = (body.villages ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');
    if (villages.length) {
      where.push(`hp.village IN (${villages.map(() => '?').join(',')})`);
      params.push(...villages);
    }
    if (body.gridId) {
      where.push('f.grid_id = ?');
      params.push(body.gridId);
    }
    const fams = await query<any>(
      `SELECT f.family_no, f.address, g.name AS grid_name,
              hp.name AS head_name, hp.village, hp.hukou_address,
              ${activeMemberCountSql('f')} AS member_count
         FROM family f
         LEFT JOIN grid g ON g.id = f.grid_id
         LEFT JOIN person hp ON hp.id = f.head_person_id
        WHERE ${where.join(' AND ')}
        ORDER BY f.family_no`,
      params
    );
    for (const f of fams) rows.push(tpl.columns.map((c) => c.value(f)));
    return { headers, rows };
  }

  const exportParams: ExportParams = {
    keyword: body.keyword,
    villages: body.villages,
    gridId: body.gridId,
    familyId: body.familyId,
    gender: body.gender,
    status: body.status,
    activeOnly: body.activeOnly,
    tagMode: 'ANY',
  };
  if (tpl.minAge !== undefined) {
    exportParams.minAge = tpl.minAge;
  } else {
    const tagIds = await resolveTagIds(templateTagCodes(tpl));
    if (tagIds === null) return { headers, rows };
    exportParams.tagIds = tagIds;
  }

  await streamPersonRecords(exportParams, (batch) => {
    for (const r of batch) rows.push(tpl.columns.map((c) => c.value(r)));
  });
  return { headers, rows };
}

// ===== 路由（挂载在 /api/reports，路径不再带 /reports 前缀） =====

/** 模板清单：前端「报表中心」用 name + description 渲染卡片，fields 是导出表头 */
router.get('/templates', requirePermission('report:view'), async (_req: Request, res: Response) => {
  return ok(res, {
    list: TEMPLATES.map((t) => ({
      key: t.key,
      name: t.name,
      description: t.description,
      fields: t.columns.map((c) => c.label),
    })),
  });
});

/**
 * 按模板导出 xlsx。
 * 直接回二进制、不落盘也不建 export_task：报表是「当场下载」，没有异步任务的必要，
 * 也就不该在导出记录里留下一个永远没人下载的任务。
 */
router.post('/export', requirePermission('report:view'), async (req: Request, res: Response) => {
  const body = exportBodySchema.parse(req.body ?? {});
  const tpl = TEMPLATE_MAP.get(body.template)!;
  const { headers, rows } = await buildTemplateRows(tpl, body);

  const stamp = today().replace(/-/g, '');
  // 文件名沿用既有约定：ASCII 兜底名就是 URL 编码后的模板名，现代客户端再按 filename* 取中文
  const asciiName = `${encodeURIComponent(tpl.name)}-${stamp}.xlsx`;
  await sendXlsx(res, `${tpl.name}-${stamp}.xlsx`, rows, [], {
    headers,
    sheetName: tpl.name,
    asciiName,
  });
});

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(36).default(12),
});

/** 近 N 个月的快照列表（趋势图用），只返回表里已存的月份 */
router.get('/monthly/list', requirePermission('report:view'), async (req: Request, res: Response) => {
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
    const rows = await query<any>(
      'SELECT month, metric, value FROM report_monthly_snapshot WHERE month IN (?)',
      [months.map((m: any) => m.month)]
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
router.get('/monthly', requirePermission('report:view'), async (req: Request, res: Response) => {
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
 * ON DUPLICATE KEY UPDATE 保证重复点击不会写重复行（唯一键 uk_rms(month, metric)）。
 */
router.post('/monthly/snapshot', requirePermission('report:view'), async (req: Request, res: Response) => {
  const { month: raw } = snapshotBodySchema.parse(req.body ?? {});
  const month = raw ?? lastMonth();
  const metrics = await computeMetrics(month);

  const params: any[] = [];
  for (const m of METRICS) params.push(month, m.key, metrics[m.key] ?? 0);
  // 更新子句单独放一个字符串常量：它里面的 VALUES(value) 若与上面的 INSERT 模板写在同一段
  // 字符串里，test/sql-shape.test.ts 会把它当成行模板去比对列数（3 列 vs 1 值）而误报。
  const onDup = 'ON DUPLICATE KEY UPDATE value = VALUES(value)';
  await execute(
    `INSERT INTO report_monthly_snapshot (month, metric, value)
     VALUES ${METRICS.map(() => '(?, ?, ?)').join(', ')}
     ${onDup}`,
    params
  );

  const snap = await loadSnapshot(month);
  return ok(res, { month, saved: METRICS.length, snapshotAt: snap?.snapshotAt ?? null });
});

export default router;
