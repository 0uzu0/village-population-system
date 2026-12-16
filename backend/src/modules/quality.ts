import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { query, queryOne } from '../config/db';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/rbac';
import { ok, okPage, AppError, PageResult } from '../utils/response';
import { activeSql, PERSON_STATUSES, STATUS_LABELS } from '../utils/personStatus';
import { activeFamilySql } from '../utils/familySql';

/**
 * 数据质量中心。
 *
 * 这里只做「只读诊断」：不修数据、不改状态，只把档案里的问题按人列出来，
 * 让村干部知道该补哪一项。所以 4 个接口全部是查询/预览，写操作仍走各自的模块。
 *
 * 口径统一约定：除 ADDR_DUP 的「重复组人数」外，全部问题只看**在册人员**
 * （status IN ('NORMAL','MOVED_IN')，用 activeSql('p') 生成）。
 * 已迁出/死亡的人缺手机号是正常的，不该出现在待补录清单里；
 * 唯一例外是 STATUS_TAG_CONFLICT——它专门检查「非在册却仍挂着有效标签」。
 */

const router = Router();
router.use(authMiddleware);

// ---------------------------------------------------------------------------
// 9 类问题定义
// ---------------------------------------------------------------------------

type Severity = 'HIGH' | 'MEDIUM' | 'LOW';

/** 问题键。作为单一来源：zod 枚举、summary 顺序、list 校验都从这里取 */
const ISSUE_KEYS = [
  'NO_IDCARD',
  'NO_PHONE',
  'NO_GRID',
  'NO_FAMILY',
  'NO_BIRTH',
  'AGE_ANOMALY',
  'STATUS_TAG_CONFLICT',
  'ADDR_DUP',
  'NO_TAG',
] as const;

type QualityIssueKey = (typeof ISSUE_KEYS)[number];

/** 展示名与严重度。Record 的键受 QualityIssueKey 约束，漏写一个编译期就报错 */
const ISSUE_META: Record<QualityIssueKey, { label: string; severity: Severity }> = {
  NO_IDCARD: { label: '缺身份证号', severity: 'HIGH' },
  NO_PHONE: { label: '缺手机号', severity: 'LOW' },
  NO_GRID: { label: '未挂网格', severity: 'MEDIUM' },
  NO_FAMILY: { label: '未挂家庭', severity: 'MEDIUM' },
  NO_BIRTH: { label: '缺出生日期', severity: 'MEDIUM' },
  AGE_ANOMALY: { label: '年龄异常', severity: 'MEDIUM' },
  STATUS_TAG_CONFLICT: { label: '状态与标签矛盾', severity: 'HIGH' },
  ADDR_DUP: { label: '疑似地址重复', severity: 'LOW' },
  NO_TAG: { label: '无任何标签', severity: 'LOW' },
};

/**
 * 问题判定条件（单一口径来源）。
 *
 * 返回的是**针对别名 p 的 WHERE 片段**，/summary 的 SUM(CASE WHEN ...) 与
 * /list 的 WHERE 都拼同一份字符串——两处各抄一遍是这类模块最容易出的事故：
 * 统计说 12 人、点进去列表 9 人，然后没人再信这个页面。
 *
 * @param issue 问题键（调用方已用 zod 校验过）
 */
function issueCondition(issue: string): string {
  switch (issue) {
    case 'NO_IDCARD':
      // 空串和 NULL 都要算：历史导入把缺失写成了 ''，只判 IS NULL 会漏掉一大半
      return "(p.id_card IS NULL OR p.id_card = '')";
    case 'NO_PHONE':
      return "(p.phone IS NULL OR p.phone = '')";
    case 'NO_GRID':
      // 0 不是合法网格 ID，只判 NULL 即可
      return 'p.grid_id IS NULL';
    case 'NO_FAMILY':
      return 'p.family_id IS NULL';
    case 'NO_BIRTH':
      return 'p.birth_date IS NULL';
    case 'AGE_ANOMALY':
      // 两个方向都要卡：
      //  - birth_date > CURDATE()：录入时把 2024 敲成 2042、或把「民国年」当年份；
      //  - 年龄 > 120：本村实际最高龄在 100 上下，超过 120 基本是年份少写一位（1950→950）。
      // 卡 120 而不是 150，是因为 121~150 岁在真实人口里不存在，宁可多报也不要漏报。
      return `(p.birth_date IS NOT NULL AND (p.birth_date > CURDATE() OR TIMESTAMPDIFF('YEAR', p.birth_date, CURDATE()) > 120))`;
    case 'STATUS_TAG_CONFLICT':
      // 只看 object_type='PERSON' 的个人标签：家庭标签挂在 family_tag 上，
      // 家庭标签不该因为某个成员迁出就被判为矛盾（家庭本身还在）。
      // enabled=1 同理——标签定义已停用，历史关联只是留痕，不算「仍持有」。
      return `(p.status IN ('MOVED_OUT','DEAD') AND EXISTS (
        SELECT 1 FROM person_tag pt
        JOIN tag_definition t ON t.id = pt.tag_id
        WHERE pt.person_id = p.id
          AND pt.status = 'ACTIVE'
          AND t.object_type = 'PERSON'
          AND t.enabled = 1
      ))`;
    case 'ADDR_DUP':
      // 逐行形态：同「姓名 + 户籍地址」的另有一个在册人员。
      // 与 summary 里 SUM(COUNT(*)) 的分组聚合口径完全等价——一个 k 人的重复组，
      // 组内每个人都能找到另外 k-1 人，逐行计数正好也是 k 行，总数相同。
      // 地址为空的行必须排除，否则所有「没填地址」的人会因 '' = '' 互相判重。
      return `(p.hukou_address IS NOT NULL AND p.hukou_address <> '' AND EXISTS (
        SELECT 1 FROM person p2
        WHERE p2.name = p.name
          AND p2.hukou_address = p.hukou_address
          AND p2.id <> p.id
          AND ${activeSql('p2')}
      ))`;
    case 'NO_TAG':
      // 只数有效关联（ACTIVE）：INACTIVE 是停用/退回的，PENDING 是待审的，都不算持有
      return `NOT EXISTS (
        SELECT 1 FROM person_tag pt
        WHERE pt.person_id = p.id AND pt.status = 'ACTIVE'
      )`;
    default:
      throw new AppError('未知的数据质量问题类型', 400, 'VALIDATION_ERROR');
  }
}

// ---------------------------------------------------------------------------
// 1) 问题总览：9 类各多少人
// ---------------------------------------------------------------------------

/** 走同一条 SUM(CASE...) 的 8 项；ADDR_DUP 单独一条（见下方注释） */
const SUMMARY_KEYS = [
  'NO_IDCARD',
  'NO_PHONE',
  'NO_GRID',
  'NO_FAMILY',
  'NO_BIRTH',
  'AGE_ANOMALY',
  'STATUS_TAG_CONFLICT',
  'NO_TAG',
] as const;

router.get('/summary', requirePermission('quality:view'), async (_req: Request, res: Response) => {
  const caseSql = SUMMARY_KEYS.map(
    (k) => `SUM(CASE WHEN ${issueCondition(k)} THEN 1 ELSE 0 END) AS ${k}`
  ).join(',\n         ');

  // 为什么 ADDR_DUP 要单独一条：
  // 它是「组」维度的问题，塞进上面那条会让 9 个 CASE 各自带一层相关子查询，
  // 一条 SQL 里叠 9 层 EXISTS 既慢又难读。单独查一次，且仍然复用 issueCondition，
  // 保证与 /list 完全同口径。
  const [counts, dupRow] = await Promise.all([
    queryOne<any>(`SELECT ${caseSql} FROM person p WHERE ${activeSql('p')}`),
    queryOne<any>(
      `SELECT COUNT(*) AS cnt FROM person p WHERE ${activeSql('p')} AND ${issueCondition('ADDR_DUP')}`
    ),
  ]);

  const list = ISSUE_KEYS.map((key) => ({
    key,
    label: ISSUE_META[key].label,
    severity: ISSUE_META[key].severity,
    count: key === 'ADDR_DUP' ? Number(dupRow?.cnt || 0) : Number(counts?.[key] || 0),
  }));

  return ok(res, { list });
});

// ---------------------------------------------------------------------------
// 2) 问题明细列表（分页 + 关键词）
// ---------------------------------------------------------------------------

const listSchema = z.object({
  // 可选：不传 issue 时列出全部在册人员，与前端「未选择类别，显示全部在册人员」一致。
  // 之前这里是必填，导致质量看板首次进入（activeIssue 为空 → 前端不传 issue）直接报 Required。
  issue: z.enum(ISSUE_KEYS).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(20),
  keyword: z.string().max(64).optional(),
});

router.get('/list', requirePermission('quality:view'), async (req: Request, res: Response) => {
  const q = listSchema.parse(req.query);

  // issue 可选：未选类别时只看在册，不叠加任何问题条件
  const where: string[] = [activeSql('p')];
  if (q.issue) where.push(issueCondition(q.issue));
  const params: any[] = [];

  const kw = (q.keyword || '').trim();
  if (kw) {
    where.push('(p.name LIKE ? OR p.id_card LIKE ? OR p.phone LIKE ?)');
    const like = `%${kw}%`;
    params.push(like, like, like);
  }
  const whereSql = where.join(' AND ');

  const [totalRow, rows] = await Promise.all([
    queryOne<any>(`SELECT COUNT(*) AS cnt FROM person p WHERE ${whereSql}`, params),
    query<any>(
      `SELECT p.id, p.person_no, p.name, p.gender, p.birth_date, p.id_card, p.phone,
              p.status, p.village, g.name AS grid_name, p.family_id, p.updated_at
       FROM person p
       LEFT JOIN grid g ON g.id = p.grid_id
       WHERE ${whereSql}
       ORDER BY p.updated_at DESC
       LIMIT ? OFFSET ?`,
      [...params, q.pageSize, (q.page - 1) * q.pageSize]
    ),
  ]);

  const list = rows.map((r: any) => ({
    id: r.id,
    personNo: r.person_no,
    name: r.name,
    gender: r.gender,
    birthDate: r.birth_date,
    idCard: r.id_card,
    phone: r.phone,
    status: r.status,
    village: r.village,
    gridName: r.grid_name,
    familyId: r.family_id,
    updatedAt: r.updated_at,
  }));

  const result: PageResult<any> = {
    list,
    total: Number(totalRow?.cnt || 0),
    page: q.page,
    pageSize: q.pageSize,
  };
  return okPage(res, result);
});

// ---------------------------------------------------------------------------
// 3) 查重：新增档案前先看看是不是已经录过
// ---------------------------------------------------------------------------

const dupSchema = z
  .object({
    name: z.string().trim().min(1).max(64).optional(),
    birthDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, '出生日期格式应为 YYYY-MM-DD')
      .optional(),
    familyId: z.coerce.number().int().positive().optional(),
    idCard: z.string().trim().min(6).max(18).optional(),
  })
  .refine((v) => !!(v.name || v.birthDate || v.familyId || v.idCard), {
    message: '请至少提供一个查询条件',
  });

type DupQuery = z.infer<typeof dupSchema>;

/** 身份证脱敏：保留前 6 位（地区码）与后 4 位，中间打码 */
function maskIdCard(value: string | null): string | null {
  if (!value) return null;
  const s = String(value);
  if (s.length <= 10) return `${s.slice(0, 1)}${'*'.repeat(Math.max(s.length - 1, 0))}`;
  return `${s.slice(0, 6)}${'*'.repeat(s.length - 10)}${s.slice(-4)}`;
}

/** 手机号脱敏：保留前 3 后 4 */
function maskPhone(value: string | null): string | null {
  if (!value) return null;
  const s = String(value);
  if (s.length <= 7) return `${s.slice(0, 1)}${'*'.repeat(Math.max(s.length - 1, 0))}`;
  return `${s.slice(0, 3)}${'*'.repeat(s.length - 7)}${s.slice(-4)}`;
}

/** 说明这一行为什么被判为疑似重复——按「最能定性」的顺序拼，最多两句 */
function dupReason(row: any, q: DupQuery): string {
  const sameIdCard = !!q.idCard && row.id_card === q.idCard;
  const sameBirth = !!q.birthDate && row.birth_date === q.birthDate;
  const sameFamily = q.familyId != null && Number(row.family_id) === Number(q.familyId);
  const sameName = !!q.name && row.name === q.name;

  const parts: string[] = [];
  if (sameIdCard) parts.push('身份证号完全相同');
  if (sameName && sameBirth) parts.push('同名且出生日期相同');
  else if (sameName && sameFamily) parts.push('同名且同属一个家庭');
  else if (sameName) parts.push('同名');
  if (!sameName && sameBirth) parts.push('出生日期相同');
  if (!sameName && sameFamily) parts.push('同属一个家庭');
  if (!parts.length) parts.push('命中查询条件');
  return parts.join('、');
}

router.post('/duplicates', requirePermission('quality:view'), async (req: Request, res: Response) => {
  const q = dupSchema.parse(req.body ?? {});

  const conds: string[] = [activeSql('p')];
  const params: any[] = [];

  // 姓名之外的三个条件彼此是「或」：同名的人只要有一项对得上就值得人工确认
  const ors: string[] = [];
  if (q.birthDate) {
    ors.push('p.birth_date = ?');
    params.push(q.birthDate);
  }
  if (q.familyId) {
    ors.push('p.family_id = ?');
    params.push(q.familyId);
  }
  if (q.idCard) {
    ors.push('p.id_card = ?');
    params.push(q.idCard);
  }

  if (q.name) {
    // 姓名条件要放在最前，参数顺序必须与 SQL 里的 ? 顺序一致
    conds.unshift('p.name = ?');
    params.unshift(q.name);
    if (ors.length) conds.push(`(${ors.join(' OR ')})`);
  } else if (ors.length) {
    conds.push(`(${ors.join(' OR ')})`);
  }

  const rows = await query<any>(
    `SELECT p.id, p.name, p.gender, p.birth_date, p.id_card, p.phone, p.village, p.family_id
     FROM person p
     WHERE ${conds.join(' AND ')}
     ORDER BY p.updated_at DESC
     LIMIT 20`,
    params
  );

  const list = rows.map((r: any) => ({
    id: r.id,
    name: r.name,
    gender: r.gender,
    birthDate: r.birth_date,
    // 查重只用于人工比对，绝不把完整证件号/手机号回传给前端
    idCardMasked: maskIdCard(r.id_card),
    phoneMasked: maskPhone(r.phone),
    village: r.village,
    familyId: r.family_id,
    reason: dupReason(r, q),
  }));

  return ok(res, { list });
});

// ---------------------------------------------------------------------------
// 4) 批量操作预览：动 1000 条之前先让人看清会发生什么
// ---------------------------------------------------------------------------

const previewSchema = z.object({
  action: z.enum(['STATUS', 'TAGS', 'TRANSFER', 'DELETE']),
  ids: z.array(z.number().int().positive()).min(1).max(1000),
  targetStatus: z.string().optional(),
  tagIds: z.array(z.number()).optional(),
});

type BreakdownItem = { key: string; label: string; count: number };

/** 状态类动作的目标状态里，这两个会让人员退出在册口径 */
const INACTIVE_TARGETS = ['MOVED_OUT', 'DEAD'];

router.post('/batch-preview', requirePermission('person:view'), async (req: Request, res: Response) => {
  const body = previewSchema.parse(req.body ?? {});

  // 前端多选可能带重复 ID，去重后再算 total 才对得上 found
  const ids = Array.from(new Set(body.ids));
  const ph = ids.map(() => '?').join(',');

  const persons = await query<any>(
    `SELECT p.id, p.name, p.village, p.status, p.family_id, p.subsidy_amount
     FROM person p
     WHERE p.id IN (${ph}) AND ${activeSql('p')}
     ORDER BY p.updated_at DESC`,
    ids
  );

  const found = persons.length;
  const activeIds = persons.map((r: any) => Number(r.id));
  const activePh = activeIds.map(() => '?').join(',');
  const warnings: string[] = [];

  if (ids.length > found) {
    warnings.push(`有 ${ids.length - found} 个 ID 不存在或已不在册，预览与执行都会跳过`);
  }

  let breakdown: BreakdownItem[] = [];

  if (body.action === 'STATUS') {
    // 按当前状态分布给出，顺序固定为 正常/迁入/迁出/死亡，避免每次请求顺序不同
    const counts = new Map<string, number>();
    for (const r of persons) counts.set(String(r.status), (counts.get(String(r.status)) || 0) + 1);
    // 顺序取 PERSON_STATUSES 的声明顺序（正常/迁入/迁出/死亡），
    // 不再手写一份状态字面量——状态枚举只有一个来源，见 utils/personStatus.ts
    breakdown = PERSON_STATUSES.filter((s) => counts.has(s))
      .map((s) => ({ key: s, label: STATUS_LABELS[s] || s, count: counts.get(s) || 0 }));

    if (!body.targetStatus) {
      warnings.push('未指定目标状态，本次仅预览当前状态分布');
    } else if (INACTIVE_TARGETS.includes(body.targetStatus)) {
      const headCount = await countHouseholders(activePh, activeIds);
      if (headCount > 0) warnings.push(`有 ${headCount} 人是户主，改状态不会自动改户主`);
    }
  } else if (body.action === 'TAGS') {
    const tagIds = Array.from(new Set((body.tagIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
    if (!tagIds.length) {
      warnings.push('未选择目标标签，无法预览标签变更');
      breakdown = [
        { key: 'HELD', label: '已持有目标标签', count: 0 },
        { key: 'TO_ADD', label: '本次将新增', count: 0 },
      ];
    } else {
      // 已持有 = 目标标签**全部**都已有效持有；其余人都至少会新增一条关联。
      // 两类互斥且相加等于 found，正好对上「将新增」的直觉。
      // activeIds 为空时不能拼 IN ()（MySQL 语法错误），直接按 0 处理。
      let heldAll = 0;
      if (activeIds.length) {
        const tagPh = tagIds.map(() => '?').join(',');
        const heldRows = await query<any>(
          `SELECT pt.person_id AS person_id, COUNT(DISTINCT pt.tag_id) AS cnt
           FROM person_tag pt
           WHERE pt.status = 'ACTIVE' AND pt.person_id IN (${activePh}) AND pt.tag_id IN (${tagPh})
           GROUP BY pt.person_id`,
          [...activeIds, ...tagIds]
        );
        heldAll = heldRows.filter((r: any) => Number(r.cnt) === tagIds.length).length;
      }
      breakdown = [
        { key: 'HELD', label: '已持有目标标签', count: heldAll },
        { key: 'TO_ADD', label: '本次将新增', count: found - heldAll },
      ];
    }
  } else if (body.action === 'TRANSFER') {
    const withFamily = persons.filter((r: any) => r.family_id != null).length;
    breakdown = [
      { key: 'WITH_FAMILY', label: '已有家庭（将被改派）', count: withFamily },
      { key: 'NO_FAMILY', label: '无家庭', count: found - withFamily },
    ];

    const headCount = await countHouseholders(activePh, activeIds);
    if (headCount > 0) warnings.push(`有 ${headCount} 人是户主，改派家庭不会自动改户主`);
  } else {
    // DELETE：三类「删了就找不回来」的东西。附件是现场照片，最不可逆，所以排在最前。
    let subsidyCount = 0;
    let tagCount = 0;
    let fileCount = 0;
    if (activeIds.length) {
      const [subsidyRow, tagRow, fileRow] = await Promise.all([
        queryOne<any>(
          `SELECT COUNT(*) AS cnt FROM person p
           WHERE p.id IN (${activePh}) AND p.subsidy_amount IS NOT NULL AND p.subsidy_amount > 0`,
          activeIds
        ),
        queryOne<any>(
          `SELECT COUNT(DISTINCT pt.person_id) AS cnt FROM person_tag pt
           WHERE pt.status = 'ACTIVE' AND pt.person_id IN (${activePh})`,
          activeIds
        ),
        queryOne<any>(
          `SELECT COUNT(DISTINCT f.biz_id) AS cnt FROM file_info f
           WHERE f.biz_type = 'PERSON' AND f.biz_id IN (${activePh})`,
          activeIds
        ),
      ]);
      subsidyCount = Number(subsidyRow?.cnt || 0);
      tagCount = Number(tagRow?.cnt || 0);
      fileCount = Number(fileRow?.cnt || 0);
    }

    breakdown = [
      { key: 'WITH_SUBSIDY', label: '有补贴金额', count: subsidyCount },
      { key: 'WITH_TAG', label: '有标签', count: tagCount },
      { key: 'WITH_FILE', label: '有附件', count: fileCount },
    ];

    if (fileCount > 0) warnings.push(`有 ${fileCount} 人带现场照片，删除后附件将一并不可见`);
    if (tagCount > 0) warnings.push(`有 ${tagCount} 人带标签，删除后标签关联一并清除`);
    if (subsidyCount > 0) {
      warnings.push(`有 ${subsidyCount} 人有补贴发放金额，删除后发放记录无法追溯，建议改用迁出/死亡状态`);
    }
  }

  const samples = persons.slice(0, 5).map((r: any) => ({
    id: r.id,
    name: r.name,
    village: r.village,
  }));

  return ok(res, {
    action: body.action,
    total: body.ids.length,
    found,
    breakdown,
    samples,
    warnings,
  });
});

/**
 * 户主人数。
 *
 * 户主在两个地方有痕迹：family.head_person_id（家庭主档）与
 * family_member.is_householder（成员关系）。历史上两者并不总是同步，
 * 只查一处会漏——而这里正是要提醒「改了状态/家庭，户主还挂着这个人」，
 * 漏报比多报更危险，所以两处都算。
 */
async function countHouseholders(activePh: string, activeIds: number[]): Promise<number> {
  if (!activeIds.length) return 0;
  // 「在册家庭」口径统一走 activeFamilySql（家庭未停用 + 至少一名在册成员）：
  // 已灭户的家庭不该再算作「这户还挂着这个人」，否则提醒会全是噪音。
  const row = await queryOne<any>(
    `SELECT COUNT(*) AS cnt FROM person p
     WHERE p.id IN (${activePh}) AND (
       EXISTS (SELECT 1 FROM family f
                WHERE f.head_person_id = p.id AND ${activeFamilySql('f')})
       OR EXISTS (SELECT 1 FROM family_member fm
                    JOIN family f2 ON f2.id = fm.family_id
                   WHERE fm.person_id = p.id AND fm.is_householder = 1 AND fm.status = 1
                     AND ${activeFamilySql('f2')})
     )`,
    activeIds
  );
  return Number(row?.cnt || 0);
}

export default router;
