import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { query, queryOne, execute } from '../../config/db';
import { requirePermission } from '../../middleware/rbac';
import { ok, AppError } from '../../utils/response';
import { buildAgeFilter, buildPersonTagFilter } from '../../utils/tagQuery';
import { buildDisabilityLevelFilter, disabilityLevelLabel } from '../../utils/disability';
import { formatDateOrEmpty } from '../../utils/date';
import { activeSql } from '../../utils/personStatus';
import { FOCUS_GROUPS } from '../../utils/focusGroups';
import { preferentialLabel } from '../../utils/preferential';
import { queryEnum } from '../../utils/schema';
import { buildKeywordFilter } from '../../services/personQuery';
import { UPLOAD_DIR } from './shared';

import path from 'path';
import fs from 'fs';
import ExcelJS from 'exceljs';
import { writeAudit } from '../../middleware/audit';

// ===== 以下内容自 modules/excel.ts 机械搬迁，未改动逻辑 =====

const router = Router();

const exportSchema = z.object({
  fields: z.array(z.string()).optional(),
  keyword: z.string().optional(),
  gridId: z.coerce.number().optional(),
  familyId: z.coerce.number().optional(),
  gender: z.string().optional(),
  /** 村庄多选（逗号分隔），与人员列表同口径 */
  villages: z.string().max(512).optional(),
  status: z.string().optional(),
  tagIds: z.string().optional(),
  tagMode: queryEnum(['ANY', 'ALL'], 'ANY'),
  minAge: z.coerce.number().optional(),
  maxAge: z.coerce.number().optional(),
  /** 只看在册（默认开启），与人员列表口径一致；传 false 可导出含已迁出/死亡的历史档案 */
  activeOnly: z.boolean().optional().default(true),
  /** 重点人群个性化筛选（V008），与 /api/keygroup/query 保持同口径 */
  extremePovertyMode: z.enum(['CENTRALIZED', 'DISPERSED']).optional(),
  minDisabilityLevel: z.enum(['LEVEL_1', 'LEVEL_2', 'LEVEL_3', 'LEVEL_4']).optional(),
  maxDisabilityLevel: z.enum(['LEVEL_1', 'LEVEL_2', 'LEVEL_3', 'LEVEL_4']).optional(),
  disabilityType: z.string().max(64).optional(),
  minSubsidy: z.coerce.number().min(0).optional(),
  maxSubsidy: z.coerce.number().min(0).optional(),
  guardian: z.enum(['YES', 'NO']).optional(),
});

/** 导出/报表共用的筛选参数（zod 推导，避免两处各声明一遍） */
export type ExportParams = z.infer<typeof exportSchema>;

/**
 * 重点人群标志列：每个标志由若干 tag_definition.code 命中（任一即视为「是」）。
 *
 * 编码与名称统一取自 utils/focusGroups.ts（唯一来源，与网格/村庄统计、工作台卡片
 * 完全同口径），此处只保留「列顺序」——导出 Excel 的列序是既有约定，不随
 * focusGroups 的定义顺序变动。
 */
const EXPORT_FLAG_ORDER = [
  'is_party',
  'is_disabled',
  'is_extreme_poverty',
  'is_low_income',
  'is_veteran',
  'is_preferential',
];
export const EXPORT_TAG_FLAGS: { key: string; label: string; codes: string[]; alsoDisabilityTable?: boolean }[] =
  EXPORT_FLAG_ORDER.map((key) => {
    const g = FOCUS_GROUPS.find((x) => x.exportFlagKey === key);
    if (!g) throw new Error(`focusGroups 缺少导出标志列 ${key} 的定义`);
    return {
      key,
      label: g.exportFlagLabel || g.label,
      codes: g.tagCodes,
      // 残疾人额外兼顾 person_disability 表（有人建了档案但未打标签也算残疾人）
      alsoDisabilityTable: g.code === 'DISABLED_PERSON',
    };
  });

/** 导出字段定义（标志列与 EXPORT_TAG_FLAGS 同源，避免键名与表头两处维护） */
export const EXPORT_FIELDS: { key: string; label: string }[] = [
  { key: 'person_no', label: '人员编号' },
  { key: 'name', label: '姓名' },
  { key: 'gender', label: '性别' },
  { key: 'birth_date', label: '出生日期' },
  { key: 'id_card', label: '身份证号' },
  { key: 'phone', label: '手机号' },
  { key: 'phone_backup', label: '备用手机号' },
  { key: 'hukou_address', label: '户籍地址' },
  { key: 'live_address', label: '实际居住地址' },
  { key: 'village', label: '所属村庄' },
  { key: 'grid_name', label: '所属网格' },
  { key: 'family_name', label: '所属家庭' },
  { key: 'status', label: '人员状态' },
  // 重点人群台账字段（V008）
  { key: 'bank_account', label: '银行账号' },
  { key: 'subsidy_amount', label: '发放金额' },
  { key: 'disability_type', label: '残疾类别' },
  { key: 'disability_level_label', label: '残疾等级' },
  { key: 'disability_card', label: '残疾证号' },
  { key: 'guardian_name', label: '监护人' },
  { key: 'guardian_phone', label: '监护人手机' },
  { key: 'family_condition', label: '家庭情况描述' },
  { key: 'health_assessment', label: '身体评估结果' },
  // 退役军人与优抚对象补充字段（V036）
  { key: 'enlist_date', label: '入伍时间' },
  { key: 'discharge_date', label: '退伍时间' },
  { key: 'preferential_identity', label: '系统内身份类别' },
  // 重点人群标志列（由 person_tag 关联得出，见 EXPORT_TAG_FLAGS）
  ...EXPORT_TAG_FLAGS.map((f) => ({ key: f.key, label: f.label })),
  { key: 'tags', label: '全部标签' },
];

// ===== 可复用部分（报表模块直接调用，避免两处各写一份导出逻辑而漂移） =====

/**
 * 实际导出字段：未指定时取全部字段；不认识的 key 静默丢弃。
 * 过滤而不是报错，是历史行为——前端旧版本可能传已删除的字段名。
 */
export function resolveExportFields(fields?: string[]): string[] {
  return (fields && fields.length ? fields : EXPORT_FIELDS.map((f) => f.key)).filter((k) =>
    EXPORT_FIELDS.some((f) => f.key === k)
  );
}

/** 字段 key → 中文表头（按传入顺序） */
export function exportFieldLabels(fields: string[]): string[] {
  return fields.map((k) => EXPORT_FIELDS.find((f) => f.key === k)!.label);
}

/** 标签编码 → 名称映射，用于「全部标签」列把编码还原成中文（报表也复用） */
export async function loadTagNameMap(): Promise<Map<string, string>> {
  const tagRows = await query<any>("SELECT code, name FROM tag_definition WHERE object_type = 'PERSON'");
  return new Map<string, string>(tagRows.map((r: any) => [r.code, r.name]));
}

/**
 * 筛选条件 → WHERE 子句 + 参数。
 * 与人员列表（/api/persons）同一搜索口径，抽出来是为了让报表导出也走这一份，
 * 避免「筛完导出是另一批人」这个历史坑再次出现。
 */
export function buildExportWhere(body: ExportParams): { whereSql: string; params: any[] } {
  const where: string[] = ['1=1'];
  const params: any[] = [];
  // 与人员列表保持同一搜索口径（含全角/半角 X 归一、拼音首字母）：共用 buildKeywordFilter，
  // 不再各写一份 OR 串——历史上就是因为两份写法不一致，导出和列表各筛出一批人。
  const keywordFilter = buildKeywordFilter(body.keyword);
  if (keywordFilter) {
    where.push(keywordFilter.sql);
    params.push(...keywordFilter.params);
  }
  if (body.villages) {
    const names = body.villages.split(',').map((s) => s.trim()).filter((s) => s !== '');
    if (names.length) {
      where.push(`p.village IN (${names.map(() => '?').join(',')})`);
      params.push(...names);
    }
  }
  if (body.gridId) {
    where.push('p.grid_id = ?');
    params.push(body.gridId);
  }
  if (body.familyId) {
    where.push('p.family_id = ?');
    params.push(body.familyId);
  }
  if (body.gender) {
    where.push('p.gender = ?');
    params.push(body.gender);
  }
  if (body.status) {
    where.push('p.status = ?');
    params.push(body.status);
  } else if (body.activeOnly !== false) {
    where.push(activeSql('p'));
  }

  // 年龄与标签筛选复用 tagQuery 的构建器，与人口档案列表保持同一口径
  // （此前这里内联了一份，maxAge 用了 >=，会把刚满 maxAge+1 周岁的人多算进来）
  const ageFilter = buildAgeFilter(body.minAge, body.maxAge, 'p');
  if (ageFilter.where) {
    where.push(ageFilter.where.replace(/^ AND /, ''));
    params.push(...ageFilter.params);
  }

  if (body.tagIds) {
    const tagIds = body.tagIds
      .split(',')
      .map((s) => parseInt(s, 10))
      .filter((n) => !isNaN(n));
    const tagFilter = buildPersonTagFilter({ tags: tagIds, mode: body.tagMode === 'ALL' ? 'ALL' : 'ANY' }, 'p');
    if (tagFilter.where) {
      where.push(tagFilter.where.replace(/^ AND /, ''));
      params.push(...tagFilter.params);
    }
  }

  // 个性化筛选（V008）：必须与 keygroup /query 同口径，否则筛完导出会是另一批人
  if (body.extremePovertyMode) {
    const code =
      body.extremePovertyMode === 'CENTRALIZED' ? 'EXTREME_POVERTY_CENTRALIZED' : 'EXTREME_POVERTY_DISPERSED';
    where.push(`EXISTS (SELECT 1 FROM person_tag pt2 JOIN tag_definition td2 ON td2.id = pt2.tag_id
      WHERE pt2.person_id = p.id AND pt2.status = 'ACTIVE' AND td2.code = ?)`);
    params.push(code);
  }
  if (body.minDisabilityLevel || body.maxDisabilityLevel || body.disabilityType || body.guardian) {
    where.push('pd.person_id IS NOT NULL');
    const lvl = buildDisabilityLevelFilter(body.minDisabilityLevel, body.maxDisabilityLevel);
    if (lvl.where) {
      where.push(lvl.where);
      params.push(...lvl.params);
    }
    if (body.disabilityType) {
      where.push('pd.disability_type = ?');
      params.push(body.disabilityType);
    }
    if (body.guardian) {
      where.push(
        body.guardian === 'YES'
          ? "pd.guardian_name IS NOT NULL AND pd.guardian_name <> ''"
          : "(pd.guardian_name IS NULL OR pd.guardian_name = '')"
      );
    }
  }
  if (body.minSubsidy != null) {
    where.push('p.subsidy_amount >= ?');
    params.push(body.minSubsidy);
  }
  if (body.maxSubsidy != null) {
    where.push('p.subsidy_amount <= ?');
    params.push(body.maxSubsidy);
  }

  return { whereSql: where.join(' AND '), params };
}

/**
 * 导出的固定 SELECT + JOIN 段。
 * 导出的可选字段包含残疾信息（残疾类别/等级/证号/监护人），无论用户是否勾选都必须
 * 能取到，因此这里始终 LEFT JOIN person_disability，而非按筛选条件决定——否则勾选
 * 残疾字段导出时会报 Unknown column。导出本身已是全表顺序扫描，多一次 LEFT JOIN
 * 的成本可忽略。
 */
const EXPORT_SELECT_SQL = `SELECT p.*, g.name AS grid_name, f.family_no AS family_name,
        pd.disability_type, pd.disability_level, pd.disability_card,
        pd.guardian_name, pd.guardian_phone,
        (SELECT GROUP_CONCAT(td.code)
           FROM person_tag pt JOIN tag_definition td ON td.id = pt.tag_id
          WHERE pt.person_id = p.id AND pt.status = 'ACTIVE') AS tag_codes
 FROM person p LEFT JOIN person_disability pd ON pd.person_id = p.id
 LEFT JOIN grid g ON g.id=p.grid_id LEFT JOIN family f ON f.id=p.family_id`;

/**
 * 单行的全部可导出取值（字段 key → 单元格值）。
 *
 * 报表模板的字段名与导出字段名不完全相同（grid / family_no / disability_level），
 * 这里一并给出别名，报表侧就不必再各自写一遍格式化规则。
 */
export function toPersonRowValues(row: any, tagNameMap: Map<string, string>): Record<string, any> {
  const tagCodes = row.tag_codes ? String(row.tag_codes).split(',') : [];
  const values: Record<string, any> = { ...row };
  values.gender = row.gender === 'MALE' ? '男' : '女';
  values.birth_date = formatDateOrEmpty(row.birth_date);
  values.grid_name = row.grid_name || '';
  values.family_name = row.family_name || '';
  values.status = row.status || '';
  // 优抚对象「系统内身份类别」存的是字典码，导出翻成中文（台账直接可读）
  values.preferential_identity = preferentialLabel(row.preferential_identity);
  // 残疾等级导出中文全称（一级（极重度）），台账直接可读
  values.disability_level_label = disabilityLevelLabel(row.disability_level);
  for (const def of EXPORT_TAG_FLAGS) {
    // 重点人群标志列：命中任一关联标签编码即为「是」
    let yes = def.codes.some((c) => tagCodes.includes(c));
    if (def.alsoDisabilityTable && row.disability_type) yes = true;
    values[def.key] = yes ? '是' : '否';
  }
  values.tags = tagCodes.map((c: string) => tagNameMap.get(c) || c).join('、');
  // 报表模板使用的字段别名（导出字段表里叫 grid_name / family_name / disability_level_label）
  values.grid = values.grid_name;
  values.family_no = values.family_name;
  values.disability_level = values.disability_level_label;
  return values;
}

/** 按字段顺序取单元格（缺失字段给空串，与重构前 `r[k] ?? ''` 一致） */
export function pickRowCells(values: Record<string, any>, fields: string[]): any[] {
  return fields.map((k) => values[k] ?? '');
}

/**
 * 逐批读取导出行（keyset 游标），每批交给 onBatch 处理，返回总行数。
 *
 * 为什么不一次查完：万级人口时把全部行读进内存再写 xlsx 会顶到内存上限；
 * 用 p.id 游标而不是 LIMIT/OFFSET，越往后翻页也不会退化——OFFSET 需要扫描并丢弃
 * 前面全部行，万级数据导出时最后几批会明显变慢。
 */
export async function streamPersonRecords(
  body: ExportParams,
  onBatch: (rows: any[]) => void | Promise<void>
): Promise<number> {
  const { whereSql, params } = buildExportWhere(body);
  const BATCH = 2000;
  let lastId = 0;
  let total = 0;
  while (true) {
    const rows = await query<any>(`${EXPORT_SELECT_SQL}
         WHERE ${whereSql} AND p.id > ? ORDER BY p.id LIMIT ?`, [...params, lastId, BATCH]);
    if (!rows.length) break;
    await onBatch(rows);
    total += rows.length;
    if (rows.length < BATCH) break;
    lastId = Number(rows[rows.length - 1].id);
  }
  return total;
}

/**
 * 逐批读取「已格式化」的导出行（字段 key → 单元格）。
 *
 * 报表模块的列名与导出字段 key 不同（年龄、人群类别等要现算），所以它直接用
 * streamPersonRecords 拿原始行；这里保留单元格版本供 /excel/export 与
 * buildPersonRows 复用，两边的筛选、分批、格式化仍然只有一份实现。
 */
export async function streamPersonRows(
  body: ExportParams,
  fields: string[],
  onBatch: (cells: any[][]) => void | Promise<void>
): Promise<number> {
  const tagNameMap = await loadTagNameMap();
  return streamPersonRecords(body, (rows) =>
    onBatch(rows.map((r: any) => pickRowCells(toPersonRowValues(r, tagNameMap), fields)))
  );
}

/**
 * 一次性取出全部行（单元格数组的数组），供需要二次加工的小数据量场景使用
 * （报表模板）。大数据量导出请直接用 streamPersonRows，避免整表进内存。
 */
export async function buildPersonRows(body: ExportParams, fields?: string[]): Promise<any[]> {
  const cols = fields ?? resolveExportFields(body.fields);
  const all: any[][] = [];
  await streamPersonRows(body, cols, (batch) => {
    for (const cells of batch) all.push(cells);
  });
  return all;
}

/**
 * 把行写成 xlsx 并直接回给客户端（报表下载用：不落盘、不建 export_task）。
 * 表头/单元格格式与 /excel/export 保持一致，前端拿到的仍是同一个 xlsx。
 */
export async function sendXlsx(
  res: Response,
  filename: string,
  rows: any[][],
  fields: string[],
  options: { sheetName?: string; headers?: string[]; asciiName?: string } = {}
): Promise<void> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(options.sheetName || '人口档案');
  ws.addRow(options.headers || exportFieldLabels(fields));
  ws.getRow(1).font = { bold: true };
  for (const row of rows) ws.addRow(row);
  const buf = await wb.xlsx.writeBuffer();
  // 中文文件名：filename* 按 RFC 5987 编码，filename 留 ASCII 兜底（老客户端只认它）
  // asciiName 用于报表中心「URL 编码的中文名」这一既有约定
  const asciiSource = options.asciiName ?? filename;
  const fallback = asciiSource.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  );
  res.send(Buffer.from(buf));
}

// ===== 路由 =====

/**
 * 导出可选字段目录。
 *
 * 为什么单独开这个接口：字段清单原先在两端各写了一份——后端 EXPORT_FIELDS、
 * 前端 person/index.vue 里的 exportFields。两边已经漂移（前端少了「所属村庄」、
 * 重点人群标志列与「全部标签」），用户勾不到这些列，而后端其实一直支持。
 * 现在前端与 MCP 都从这里取，加字段只改 EXPORT_FIELDS 一处。
 */
router.get('/export-fields', requirePermission('excel:export'), (_req: Request, res: Response) => {
  return ok(res, EXPORT_FIELDS);
});

/** 创建导出任务（同步生成文件，记录任务状态与审计） */
router.post('/export', requirePermission('excel:export'), async (req: Request, res: Response) => {
  const body = exportSchema.parse(req.body);
  const fields = resolveExportFields(body.fields);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('人口档案');
  ws.addRow(exportFieldLabels(fields));
  ws.getRow(1).font = { bold: true };

  const taskResult = await execute('INSERT INTO export_task (name, status, params, created_by) VALUES (?, ?, ?, ?)', [
    '人口档案导出',
    'RUNNING',
    JSON.stringify(body),
    req.user!.id,
  ]);
  const taskId = taskResult.insertId;

  try {
    const total = await streamPersonRows(body, fields, (batch) => {
      for (const cells of batch) ws.addRow(cells);
    });

    const fileName = `population_export_${taskId}.xlsx`;
    const filePath = path.join(UPLOAD_DIR, fileName);
    await wb.xlsx.writeFile(filePath);

    const fileResult = await execute(
      'INSERT INTO file_info (file_name, storage_name, file_type, file_size, storage_path, content_type, created_by) VALUES (?,?,?,?,?,?,?)',
      [
        fileName,
        fileName,
        'xlsx',
        fs.statSync(filePath).size,
        filePath,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        req.user!.id,
      ]
    );
    await execute("UPDATE export_task SET status = 'SUCCESS', file_id = ?, finished_at = NOW() WHERE id = ?", [
      fileResult.insertId,
      taskId,
    ]);

    await writeAudit({
      userId: req.user!.id,
      username: req.user!.username,
      action: 'excel:export',
      request: { total, fields },
      result: 'SUCCESS',
      ip: req.ip,
    });
    return ok(res, { taskId, total, fileName }, '导出完成');
  } catch (err) {
    await execute("UPDATE export_task SET status = 'FAILED', finished_at = NOW() WHERE id = ?", [taskId]);
    throw err;
  }
});

/**
 * 导出任务列表（最近 50 条）。
 * 「数据导入导出」页的导出记录表格用它填充，operator_name 走 sys_user 关联。
 */
router.get('/export-tasks', requirePermission('excel:export'), async (_req: Request, res: Response) => {
  const rows = await query<any>(
    `SELECT et.*, u.real_name AS operator_name FROM export_task et
       LEFT JOIN sys_user u ON u.id = et.created_by
      ORDER BY et.created_at DESC LIMIT 50`
  );
  return ok(res, rows);
});

/**
 * 下载导出结果。
 * 文件落盘路径记在 file_info.storage_path，此处按 export_task.file_id 反查，
 * 不做路径拼接（避免把任务 id 当文件名，也避免用户可控的路径）。
 */
router.get('/export-tasks/:id/download', requirePermission('excel:export'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const task = await queryOne<any>('SELECT * FROM export_task WHERE id = ?', [id]);
  if (!task || !task.file_id) throw new AppError('导出文件不存在', 404, 'NOT_FOUND');
  const file = await queryOne<any>('SELECT * FROM file_info WHERE id = ?', [task.file_id]);
  if (!file || !fs.existsSync(file.storage_path)) throw new AppError('导出文件已丢失', 404, 'NOT_FOUND');
  res.download(file.storage_path, file.file_name);
});

export default router;
