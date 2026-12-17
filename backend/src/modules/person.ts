import { Router, Request, Response } from 'express';
import { randomBytes } from 'crypto';
import { query, queryOne, execute, withTransaction, pool } from '../config/db';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/rbac';
import { idempotent } from '../middleware/idempotency';
import { ok, okPage, AppError, PageResult } from '../utils/response';
import { writeAudit } from '../middleware/audit';
import { formatDate, today } from '../utils/date';
import { genPersonNo } from '../utils/id';
import { DISABILITY_LEVELS } from '../utils/disability';
import { PERSON_STATUSES, STATUS_LABELS, isActiveStatus, isInactiveStatus } from '../utils/personStatus';
import { normalizeRelation } from '../utils/relation';
import { toPinyinInitials } from '../utils/pinyin';
import { z } from 'zod';
import { prepareIdentity, toPersonVO, listQuerySchema, buildPersonListQuery } from '../services/personQuery';
import { syncPersonTags, resolveTagExclusivity } from '../services/personTags';
import { saveDisability } from '../services/personDisability';
import { deactivateGroupPeers } from '../utils/tagExclusive';
import {
  assertPopulationTagsAllowed,
  loadPopulationTagDefs,
  syncPopulationTagsOnStatusChange,
} from '../utils/populationTags';
import {
  countEmptiedFamilies,
  findFamiliesOfPersons,
  findVacatedHeads,
  markFamilyMemberOnStatusChange,
  syncFamilyMemberOnStatusChange,
  syncPersonFamilyOnEdit,
  updateMemberRelation,
  type VacatedHeadFamily,
} from '../utils/familyMembership';

const router = Router();
router.use(authMiddleware);

/** 人员列表（分页 + 多条件筛选 + 标签筛选） */
router.get('/', requirePermission('person:view'), async (req: Request, res: Response) => {
  const q = listQuerySchema.parse(req.query);
  const { page, pageSize } = q;

  // 条件拼装与排序白名单都在 services/personQuery.ts（读侧服务），
  // 路由这里只需要拿到 where / 排序，专注在「取数 + 组装响应」上。
  const { whereSql, params, orderBy, direction } = buildPersonListQuery(q);

  // 计数与取页互不依赖，并行发出（原先串行，列表接口要等两次往返）
  const [totalRow, rows] = await Promise.all([
    queryOne<any>(`SELECT COUNT(*) AS cnt FROM person p WHERE ${whereSql}`, params),
    query<any>(
      `SELECT p.*, g.name AS grid_name, f.family_no AS family_name
       FROM person p
       LEFT JOIN grid g ON g.id = p.grid_id
       LEFT JOIN family f ON f.id = p.family_id
       WHERE ${whereSql}
       ORDER BY ${orderBy} ${direction}
       LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize]
    ),
  ]);
  const total = Number(totalRow?.cnt || 0);

  // 批量取标签，避免 N+1
  const personIds = rows.map((r: any) => r.id);
  const tagMap: Map<number, any[]> = new Map();
  if (personIds.length) {
    const tags = await query<any>(
      `SELECT pt.person_id, td.id, td.name, td.code, td.color
       FROM person_tag pt
       JOIN tag_definition td ON td.id = pt.tag_id
       WHERE pt.person_id IN (${personIds.map(() => '?').join(',')}) AND pt.status = 'ACTIVE'
       ORDER BY td.category_id, td.id`,
      personIds
    );
    for (const t of tags) {
      if (!tagMap.has(t.person_id)) tagMap.set(t.person_id, []);
      tagMap.get(t.person_id)!.push({ id: t.id, name: t.name, code: t.code, color: t.color });
    }
  }

  const list = rows.map((r: any) => toPersonVO({ ...r, tags: tagMap.get(r.id) || [] }));
  const result: PageResult<any> = { list, total, page, pageSize };
  return okPage(res, result);
});

/**
 * 离线整村包（安卓端）：一次拉全量人员（含标签），供 App 落盘缓存、
 * 断网时离线查询。复用列表的读侧查询（buildPersonListQuery）保证筛选口径一致：
 * 支持 villages 多选、status、keyword 等；默认 activeOnly=false——下村走访
 * 时死者/迁出者也可能被问起，整村包应包含全部档案而不是只发在册。
 *
 * 为什么要专门端点而不是让 App 翻页调 /persons：翻页取全量在数据增长后
 * 要来回几十次请求，且中间数据变更会导致页间口径漂移；单请求快照一致，
 * App 缓存也只缓存一个文件。
 *
 * 安全上限：BUNDLE_LIMIT 硬顶 20000 人，防止误用把全表拖到移动端。
 * 这个数字不是拍脑袋的：本村实际在册约 7600 人（App 侧翻页兜底路径的注释
 * 里写着「7600 人按 200/页约 39 个来回」），早期设 5000 时整村包会被**静默截断**
 * 约 2600 人——App 只会显示「共 5000 人」，干部无从知道少了谁，比拿不到包更危险。
 * 因此这里留了 2.6 倍余量，并且多查一条来判断是否真的被截断（见下方 truncated）。
 *
 * 响应带 generatedAt，App 据此展示「离线数据截至」；带 truncated，App 据此
 * 明确告诉用户「这份包不完整」，而不是把截断当成全部。
 */
const BUNDLE_LIMIT = 20000;
router.get('/offline-bundle', requirePermission('person:view'), async (req: Request, res: Response) => {
  // 复用列表 schema 校验筛选参数；page/pageSize 在这里无意义（下方 SQL 自己 LIMIT），
  // 不传即走默认值，buildPersonListQuery 也不消费它们。
  //
  // activeOnly 必须显式兜成 'false'：listQuerySchema 的默认值是 'true'（列表页在册口径），
  // 直接透传会让整村包悄悄丢掉死亡/迁出档案——而走访时最常被问起的恰恰是「那谁谁还在不在了」。
  // App 仍可用 ?activeOnly=true 主动要「只在册」的包。
  const q = listQuerySchema.parse({ ...req.query, activeOnly: req.query.activeOnly ?? 'false' });
  const { whereSql, params } = buildPersonListQuery(q);

  // 多查一条：拿满 BUNDLE_LIMIT + 1 条就说明库里还有，返回时切掉那条并置 truncated。
  // 少了这个标记，截断后的包在 App 上看起来和完整包一模一样（都是「共 N 人」）。
  const fetched = await query<any>(
    `SELECT p.*, g.name AS grid_name, f.family_no AS family_name
     FROM person p
     LEFT JOIN grid g ON g.id = p.grid_id
     LEFT JOIN family f ON f.id = p.family_id
     WHERE ${whereSql}
     ORDER BY p.id ASC
     LIMIT ${BUNDLE_LIMIT + 1}`,
    params
  );
  const truncated = fetched.length > BUNDLE_LIMIT;
  const rows = truncated ? fetched.slice(0, BUNDLE_LIMIT) : fetched;

  // 批量取标签（与列表同口径：只挂 ACTIVE 标签），避免 N+1
  const personIds = rows.map((r: any) => r.id);
  const tagMap: Map<number, any[]> = new Map();
  if (personIds.length) {
    const tags = await query<any>(
      `SELECT pt.person_id, td.id, td.name, td.code, td.color
       FROM person_tag pt
       JOIN tag_definition td ON td.id = pt.tag_id
       WHERE pt.person_id IN (${personIds.map(() => '?').join(',')}) AND pt.status = 'ACTIVE'
       ORDER BY td.category_id, td.id`,
      personIds
    );
    for (const t of tags) {
      if (!tagMap.has(t.person_id)) tagMap.set(t.person_id, []);
      tagMap.get(t.person_id)!.push({ id: t.id, name: t.name, code: t.code, color: t.color });
    }
  }

  const persons = rows.map((r: any) => toPersonVO({ ...r, tags: tagMap.get(r.id) || [] }));
  return ok(res, { total: persons.length, generatedAt: new Date().toISOString(), truncated, persons });
});

/** 详情（含标签、标签历史、变更历史） */
router.get('/:id', requirePermission('person:view'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const row = await queryOne<any>(
    // disability_person_id 用于判断有无残疾档案；pd.remark 与 person.remark 同名，
    // 必须显式取别名，否则 p.* 的 remark 会覆盖它（连接查询中同名列后者优先）。
    // 残疾类别/等级/证号/监护人等列必须逐一显式 SELECT——此前只取了 pd.remark，
    // 其余列全为 undefined，导致「已建档」但详情页残疾类别/等级一片空白。
    `SELECT p.*, g.name AS grid_name, f.family_no AS family_name,
            pd.person_id AS disability_person_id,
            pd.disability_type, pd.disability_level, pd.disability_card,
            pd.guardian_name, pd.guardian_phone, pd.remark AS disability_remark
     FROM person p
     LEFT JOIN grid g ON g.id = p.grid_id
     LEFT JOIN family f ON f.id = p.family_id
     LEFT JOIN person_disability pd ON pd.person_id = p.id
     WHERE p.id = ?`,
    [id]
  );
  if (!row) throw new AppError('人员不存在', 404, 'NOT_FOUND');

  const vo = toPersonVO(row);

  // 标签与变更历史互不依赖，并行取回（原先串行执行，详情页要等三次往返）
  const [tags, changes] = await Promise.all([
    query<any>(
      `SELECT pt.id AS linkId, td.id, td.name, td.code, td.color, td.object_type,
              pt.effect_date, pt.expire_date, pt.status, pt.basis, pt.created_by, pt.audited_by, pt.created_at
       FROM person_tag pt JOIN tag_definition td ON td.id = pt.tag_id
       WHERE pt.person_id = ? ORDER BY pt.created_at DESC`,
      [id]
    ),
    query<any>(
      `SELECT field_name, old_value, new_value, change_type, reason, operator_id, created_at
       FROM person_change_log WHERE person_id = ? ORDER BY created_at DESC LIMIT 50`,
      [id]
    ),
  ]);

  vo.tags = tags.map((t: any) => ({
    linkId: t.linkId,
    id: t.id,
    name: t.name,
    code: t.code,
    color: t.color,
    effectDate: formatDate(t.effect_date),
    expireDate: formatDate(t.expire_date),
    status: t.status,
    basis: t.basis,
    createdAt: t.created_at,
  }));

  vo.changes = changes;

  return ok(res, vo);
});



/**
 * 建档 / 编辑人员请求体。**导出给契约测试**（test/androidContract.test.ts）：
 * 移动端的请求体样本要拿它跑一遍，才能保证「APP 提交的字段」与「后端接受的字段」
 * 是同一份口径，而不是两边各写一遍注释。
 */
export const personSchema = z.object({
  name: z.string().min(1, '姓名必填').max(64),
  formerName: z.string().max(64).nullable().optional(),
  gender: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['MALE', 'FEMALE'], { message: '性别不正确' }).optional()),
  // 空串按「未填」处理（v2.1.0）：表单只填姓名保存时其余字段都是 ''，
  // 不做这一步会先被格式校验拦下，走不到「无身份证转待核查」的分支
  birthDate: z.preprocess(
    (v) => (v === '' ? null : v),
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '出生日期格式应为 YYYY-MM-DD').nullable().optional()
  ),
  idCard: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  phoneBackup: z.string().nullable().optional(),
  hukouAddress: z.string().max(255).nullable().optional(),
  liveAddress: z.string().max(255).nullable().optional(),
  village: z.string().max(128).nullable().optional(),
  gridId: z.coerce.number().nullable().optional(),
  familyId: z.coerce.number().nullable().optional(),
  // 与户主关系：网页下拉传枚举码，导入补偿 / MCP 可能传「配偶」「长女」。
  // 在 schema 这一层收口，三个落库点（person 主表、family_member、import_pending）
  // 就都不会再各写各的写法
  relation: z
    .string()
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : normalizeRelation(v))),
  /**
   * 必须是合法状态枚举。此前用 z.string() 可写入任意脏值（含 V007 已废弃的
   * CANCELLED），这类值不在在册白名单里，该人会静默从所有人口统计中消失。
   * 日常变更状态请走 POST /persons/:id/status（带留痕），这里仅用于建档时初始状态。
   */
status: z.enum(PERSON_STATUSES).optional(),
  remark: z.string().max(500).nullable().optional(),
  changeReason: z.string().max(255).nullable().optional(),
  /** 重点人群服务台账：银行账号 / 当前应发金额 / 家庭情况 / 身体评估 */
  bankAccount: z.string().max(32).nullable().optional(),
  subsidyAmount: z.coerce.number().min(0, '发放金额不能为负').max(999999.99, '发放金额过大').nullable().optional(),
  familyCondition: z.string().max(1000).nullable().optional(),
  healthAssessment: z.string().max(1000).nullable().optional(),
  /**
   * 退役军人补充：入伍时间 / 退伍时间，按填表说明精确到月（YYYY-MM）。
   * 空串按「未填」处理（表单留空时提交 ''）。
   */
  enlistDate: z.preprocess(
    (v) => (v === '' ? null : v),
    z.string().regex(/^\d{4}-\d{2}$/, '入伍时间格式应为 YYYY-MM').nullable().optional()
  ),
  dischargeDate: z.preprocess(
    (v) => (v === '' ? null : v),
    z.string().regex(/^\d{4}-\d{2}$/, '退伍时间格式应为 YYYY-MM').nullable().optional()
  ),
  /** 优抚对象补充：系统内身份类别（优抚系统里的身份分类，如伤残人员、三属、参战参试人员） */
  preferentialIdentity: z.string().max(64).nullable().optional(),
    /** 残疾专项档案（person_disability，与人员一对一） */
  disability: z.object({
    disabilityType: z.string().max(64).nullable().optional(),
    // PC 表单未选择等级时提交的是空串而非 null，z.enum 会直接拒绝
    // （Invalid enum value ... received ''）。空串按「未填」语义转 null。
    disabilityLevel: z.preprocess(
      (v) => (v === '' ? null : v),
      z.enum(DISABILITY_LEVELS).nullable().optional(),
    ),
    disabilityCard: z.string().max(64).nullable().optional(),
    guardianName: z.string().max(64).nullable().optional(),
    guardianPhone: z.string().max(20).nullable().optional(),
    remark: z.string().max(500).nullable().optional(),
  }).optional(),
  /**
   * 建档/编辑时一并维护的标签 id 列表。
   *
   * 语义是「全量覆盖」：传什么就以什么为准（传 [] 表示清空标签），
   * 未传该字段才表示不动标签。这样前端直接把多选框的值原样提交即可，
   * 不需要自己算增量。写入放在人员主表同一事务里，不会出现
   * 「人建好了但标签没挂上」的中间态。
   */
  tagIds: z.array(z.coerce.number().int().positive()).max(50, '标签数量过多').optional(),
  /**
   * 乐观锁版本号（V022）：编辑时带回打开表单时读到的值。
   * 可选是为了向后兼容——老客户端不带就不校验；新客户端一律带。
   */
  rowVersion: z.coerce.number().int().min(0).optional(),
});

/** 新增人员 */
router.post('/', requirePermission('person:create'), idempotent('CREATE_PERSON'), async (req: Request, res: Response) => {
  const body = personSchema.parse(req.body);
  assertVeteranDates(body.enlistDate, body.dischargeDate);
  const identity = prepareIdentity({ idCard: body.idCard || undefined, phone: body.phone || undefined, phoneBackup: body.phoneBackup || undefined });

  if (identity.id_card) {
    const dup = await queryOne<any>('SELECT id FROM person WHERE id_card = ?', [identity.id_card]);
    if (dup) throw new AppError('该身份证号已存在于档案中', 409, 'DUPLICATE_ID_CARD');
  }

  // 未填身份证：不进正式档案，转入待核查（与 Excel 导入同一口径——身份证是
  // 确认身份的唯一凭证，缺失即「待核查」，补录后经「确认入库」正式建档）。
  // 这样正式档案里不会出现一份没有身份证、出生日期性别都只能靠猜的记录。
  if (!identity.id_card) {
    const batchNo = `MANUAL-${Date.now().toString(36).toUpperCase()}`;
    // 表单里拿的是网格/家庭 id，待核查表存的是编号原样（与导入对齐），先换算
    let gridNo: string | null = null;
    if (body.gridId) {
      const g = await queryOne<any>('SELECT grid_no FROM grid WHERE id = ?', [body.gridId]);
      gridNo = g?.grid_no || null;
    }
    let familyNo: string | null = null;
    if (body.familyId) {
      const f = await queryOne<any>('SELECT family_no FROM family WHERE id = ?', [body.familyId]);
      familyNo = f?.family_no || null;
    }
    const pendingId = await withTransaction(async (conn) => {
      const r: any = await conn.query(
        `INSERT INTO import_pending (batch_no, row_no, reason, reason_text, name, gender, birth_date,
           id_card, phone, phone_backup, hukou_address, live_address, village, grid_no, family_no, relation, tag_ids,
           person_status, raw_data, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          batchNo, null, 'ID_CARD_MISSING', '人工新增人口未填写身份证号，需补录后确认入库',
          body.name, body.gender || null, body.birthDate || null, null,
          identity.phone || null, identity.phone_backup || null,
            body.hukouAddress || null, body.liveAddress || null, body.village || null,
          gridNo, familyNo, body.relation || null,
          // 建档时选择的标签存下来，确认入库时回挂（此前直接丢弃，
          // 入库后「流动人口」等标签在前端消失）
          (body.tagIds && body.tagIds.length ? body.tagIds.join(',') : null),
          // 建档时填的人员状态一并带过去（V024）：此前这张表只认默认值 NORMAL，
          // 于是「新增一位已迁出/已死亡的人」在补录身份证后会被复活成正常人口。
          // 确认入库时按这一列写 person.status，与 Excel 导入同一口径。
            body.status || 'NORMAL',
          JSON.stringify({ source: 'MANUAL', form: req.body }),
          req.user!.id,
        ]
      );
      return Number((r as any).insertId);
    });
    await writeAudit({ userId: req.user!.id, username: req.user!.username, action: 'person:create_pending', request: { pendingId, name: body.name }, result: 'SUCCESS', ip: req.ip });
    return ok(res, { pending: true, pendingId }, '未填写身份证号，已转入待核查人员');
  }

  const personNo = genPersonNo();
  // 人员主表、家庭成员关联、残疾档案三处写入放进同一事务：
  // 中途失败会留下「人员已建档但没归户/没有残疾档案」的残缺档案
  const newId = await withTransaction(async (conn) => {
    let r: any;
    try {
        [r] = (await conn.query(
          `INSERT INTO person (person_no, name, name_pinyin, former_name, gender, birth_date, id_card, phone, phone_backup,
          hukou_address, live_address, bank_account, subsidy_amount, village, grid_id, family_id, relation,
          status, remark, family_condition, health_assessment, enlist_date, discharge_date, preferential_identity,
          data_source, change_reason, created_by, updated_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        personNo, body.name, toPinyinInitials(body.name), body.formerName || null, body.gender || identity.gender || 'MALE',
        // 出生日期以身份证为准（年龄口径），无身份证时才用表单填写的值
        identity.birth_date || body.birthDate || null,
        identity.id_card || null, identity.phone || null, identity.phone_backup || null,
        body.hukouAddress || null, body.liveAddress || null,
        body.bankAccount || null, body.subsidyAmount ?? null, body.village || null,
        body.gridId || null, body.familyId || null, body.relation || null,
        body.status || 'NORMAL', body.remark || null,
        body.familyCondition || null, body.healthAssessment || null,
        body.enlistDate || null, body.dischargeDate || null, body.preferentialIdentity || null,
        'MANUAL', body.changeReason || null,
        req.user!.id, req.user!.id,
        ]
      )) as any[];
    } catch (err: any) {
      if (err?.code === 'ER_DUP_ENTRY') throw new AppError('该身份证号已存在于档案中', 409, 'DUPLICATE_ID_CARD');
      throw err;
    }
    const pid = Number((r as any).insertId);

    // 若关联家庭，写入家庭成员关联。
    // 建档时若直接选了「迁出/死亡」，关联必须同时记为离开——否则这个人
    // 在家庭详情里是「在户成员」，在人口统计里却不存在，家庭人数也对不上。
    if (body.familyId) {
      const memberStatus = isInactiveStatus(body.status || 'NORMAL') ? 0 : 1;
      await conn.query(
        `INSERT INTO family_member (family_id, person_id, relation, is_householder, status) VALUES (?,?,?,?,?)`,
        [body.familyId, pid, body.relation || 'OTHER', body.relation === 'HEAD' ? 1 : 0, memberStatus]
      );
    }

    // 残疾专项档案（有内容才建记录；全空即视为非残疾人）
    if (body.disability) await saveDisability(conn, pid, body.disability);

    // 标签：建档时一并挂上，与主表同事务（未传表示不打标签，传 [] 则是空集合，
    // 二者结果一致，这里只在显式传了时才写，保持「不动标签」的语义）
    if (body.tagIds !== undefined) await syncPersonTags(conn, pid, body.tagIds, req.user!.id);

    // 新增动作写进变更流水（v2.1.0：工作台「近期人口档案变更」要求
    // 新增/删除都有记录；原先只有编辑与状态变更留痕）
    await conn.query(
      `INSERT INTO person_change_log (person_id, change_type, reason, operator_id)
       VALUES (?, 'CREATE', ?, ?)`,
      [pid, '新增人口档案', req.user!.id]
    );

    return pid;
  });

  await writeAudit({ userId: req.user!.id, username: req.user!.username, action: 'person:create', request: { personNo, name: body.name }, result: 'SUCCESS', ip: req.ip });
  return ok(res, { id: newId, personNo }, '新增成功');
});

/**
 * 标签变更同时落一条 person_change_log（change_type='TAG'）。
 *
 * 此前标签增删只写 tag_change_log，工作台「近期人口档案变更」直查
 * person_change_log，所以打标/移标在首页完全看不到（用户反馈）。
 * 一次动作落一条汇总行，避免批量操作把首页 10 条额度刷爆。
 */
async function logTagChangeToPerson(
  db: { query: (sql: string, params?: any[]) => Promise<any> },
  personId: number,
  action: 'ADD' | 'REMOVE' | 'BATCH_ADD' | 'BATCH_REMOVE',
  tagNames: string[],
  userId: number,
) {
  if (!tagNames.length) return;
  const names = tagNames.join('、').slice(0, 200);
  const prefix = { ADD: '添加标签', REMOVE: '移除标签', BATCH_ADD: '批量添加标签', BATCH_REMOVE: '批量移除标签' }[action];
  await db.query(
    `INSERT INTO person_change_log (person_id, field_name, new_value, change_type, reason, operator_id)
     VALUES (?, 'tags', ?, 'TAG', ?, ?)`,
    [personId, names, `${prefix}「${names}」`, userId]
  );
}

/** 编辑自动生成变更原因：字段 → 中文名（changeReason 是用户手填的，不参与） */
const EDIT_FIELDS: Array<{ key: string; col: string; label: string }> = [
  { key: 'name', col: 'name', label: '姓名' },
  { key: 'formerName', col: 'former_name', label: '曾用名' },
  { key: 'gender', col: 'gender', label: '性别' },
  { key: 'phone', col: 'phone', label: '电话号码' },
  { key: 'phoneBackup', col: 'phone_backup', label: '备用电话' },
  { key: 'idCard', col: 'id_card', label: '身份证号' },
  { key: 'hukouAddress', col: 'hukou_address', label: '户籍地址' },
  { key: 'liveAddress', col: 'live_address', label: '居住地址' },
  { key: 'village', col: 'village', label: '所属村' },
  { key: 'gridId', col: 'grid_id', label: '网格' },
  { key: 'familyId', col: 'family_id', label: '家庭归属' },
  { key: 'relation', col: 'relation', label: '与户主关系' },
  { key: 'remark', col: 'remark', label: '备注' },
  { key: 'bankAccount', col: 'bank_account', label: '银行账户' },
  { key: 'familyCondition', col: 'family_condition', label: '家庭情况' },
  { key: 'healthAssessment', col: 'health_assessment', label: '健康评估' },
  { key: 'birthDate', col: 'birth_date', label: '出生日期' },
  { key: 'subsidyAmount', col: 'subsidy_amount', label: '发放金额' },
  { key: 'enlistDate', col: 'enlist_date', label: '入伍时间' },
  { key: 'dischargeDate', col: 'discharge_date', label: '退伍时间' },
  { key: 'preferentialIdentity', col: 'preferential_identity', label: '系统内身份类别' },
];

const normVal = (v: any) => (v === '' || v === undefined ? null : v === null ? null : String(v));

/**
 * 入伍时间不得晚于退伍时间。
 *
 * 不写成 personSchema.superRefine：编辑接口把 personSchema 包了一层 .partial() 复用，
 * 而 ZodEffects 没有 partial；况且编辑时可能只提交其中一个字段，
 * 需要与库里已有的另一个值合并后再比较。
 */
function assertVeteranDates(enlist: string | null | undefined, discharge: string | null | undefined): void {
  if (enlist && discharge && enlist > discharge) {
    throw new AppError('退伍时间不能早于入伍时间', 400, 'INVALID_VETERAN_DATES');
  }
}

/** DATE 列（mysql2 返回本地时区 Date）格式化成 YYYY-MM-DD 再比较，避免时区偏移差一天 */
const fmtDateVal = (v: any): string | null => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return String(v).slice(0, 10);
};

/**
 * 编辑人员自动生成变更原因（用户反馈：变更原因应随改动数据生成，
 * 比如「家庭住址变更、电话号码变更」）。用户自己填了 changeReason 时
 * 仍以用户的为准；没填才用自动描述。
 */
function buildEditChangeReason(
  body: any,
  existing: any,
  identity: { gender?: string | null },
  existingDisability: any,
): { reason: string; fields: string } {
  const changedLabels: string[] = [];
  const changedCols: string[] = [];
  for (const f of EDIT_FIELDS) {
    if (body[f.key] === undefined) continue;
    let changed: boolean;
    if (f.key === 'birthDate') {
      changed = fmtDateVal(body.birthDate) !== fmtDateVal(existing.birth_date);
    } else {
      changed = normVal(body[f.key]) !== normVal(existing[f.col]);
    }
    if (!changed) continue;
    changedLabels.push(f.label);
    changedCols.push(f.col);
  }
  // 身份证能解析出性别而表单没显式传时，prepareIdentity 派生的性别也可能变
  if (body.gender === undefined && identity.gender !== undefined && identity.gender !== existing.gender) {
    changedLabels.push('性别');
    changedCols.push('gender');
  }
  // 残疾专项档案：逐字段对比，全空=无档案
  if (body.disability !== undefined) {
    const d = body.disability || {};
    const dVal = [d.disabilityType, d.disabilityLevel, d.disabilityCard, d.guardianName, d.guardianPhone, d.remark];
    const hasValue = dVal.some((v: any) => v !== null && v !== undefined && v !== '');
    const old = existingDisability;
    const disabilityChanged = hasValue
      ? !old || dVal.some((v: any, i: number) => {
          const cols = ['disability_type', 'disability_level', 'disability_card', 'guardian_name', 'guardian_phone', 'remark'];
          return normVal(v) !== normVal(old[cols[i]]);
        })
      : !!old;
    if (disabilityChanged) {
      changedLabels.push('残疾信息');
      changedCols.push('disability');
    }
  }
  return {
    reason: changedLabels.map((l) => `${l}变更`).join('、') || '资料更新',
    fields: changedCols.join(',').slice(0, 64) || 'multiple',
  };
}

/** 编辑人员 */
router.put('/:id', requirePermission('person:edit'), idempotent('UPDATE_PERSON'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const existing = await queryOne<any>('SELECT * FROM person WHERE id = ?', [id]);
  if (!existing) throw new AppError('人员不存在', 404, 'NOT_FOUND');

  const body = personSchema.partial().parse(req.body);
  assertVeteranDates(
    body.enlistDate !== undefined ? body.enlistDate : existing.enlist_date,
    body.dischargeDate !== undefined ? body.dischargeDate : existing.discharge_date,
  );

  /**
   * 乐观锁前置检查（V022）：版本对不上说明打开表单之后有人改过这行，
   * 这时连一个字段都不该写——真正的兜底在同一事务的 UPDATE 条件里。
   * 客户端不传 rowVersion 时不再「跳过校验」（早期为了兼容老 App 留的口子），
   * 而是退回服务端刚读到的版本：单人单机用起来毫无差别，
   * 但两条并发写撞车时后到的那条会拿到 409，而不是悄悄盖掉别人刚存进去的电话。
   */
  const expectedVersion = body.rowVersion ?? Number(existing.row_version ?? 0);
  if (Number(existing.row_version ?? 0) !== expectedVersion) {
    throw new AppError('该人员档案已被他人修改，请刷新后重试', 409, 'VERSION_CONFLICT');
  }
  /**
   * 只把「非空」的身份证/手机号交给 prepareIdentity 做校验与派生。
   * 注意必须区分 undefined（未提交，保持原值）与 ''（用户清空）：
   * 早期写法 `body.idCard || undefined` 会把清空意图也吞成 undefined，
   * 导致界面上删掉手机号后保存又变回原值。
   */
  const identity = prepareIdentity({
    idCard: body.idCard ? body.idCard : undefined,
    phone: body.phone ? body.phone : undefined,
    phoneBackup: body.phoneBackup ? body.phoneBackup : undefined,
  });

  // 自动变更原因要对比残疾档案新旧值：只在表单带了 disability 时才查这一行
  const existingDisability = body.disability !== undefined
    ? await queryOne<any>('SELECT * FROM person_disability WHERE person_id = ?', [id])
    : null;

  if (identity.id_card) {
    const dup = await queryOne<any>('SELECT id FROM person WHERE id_card = ? AND id <> ?', [identity.id_card, id]);
    if (dup) throw new AppError('该身份证号已被其他档案使用', 409, 'DUPLICATE_ID_CARD');
  }

  // 构建动态更新
  const sets: string[] = [];
  const params: any[] = [];
  const fieldMap: Record<string, string> = {
    name: 'name', formerName: 'former_name', gender: 'gender',
    phone: 'phone', phoneBackup: 'phone_backup', idCard: 'id_card',
    hukouAddress: 'hukou_address', liveAddress: 'live_address', village: 'village',
    gridId: 'grid_id', familyId: 'family_id', relation: 'relation', remark: 'remark', changeReason: 'change_reason',
    bankAccount: 'bank_account', familyCondition: 'family_condition', healthAssessment: 'health_assessment',
    enlistDate: 'enlist_date', dischargeDate: 'discharge_date', preferentialIdentity: 'preferential_identity',
  };
  for (const [key, col] of Object.entries(fieldMap)) {
    if ((body as any)[key] !== undefined) {
      sets.push(`${col} = ?`);
      params.push((body as any)[key] === '' ? null : (body as any)[key]);
    }
  }
  // 姓名变更时同步维护拼音索引（拼音检索用）：与 name 同一条 UPDATE 写入，
  // 否则改了名字的人还会被旧拼音搜到 / 新拼音搜不到。
  if (body.name !== undefined) {
    sets.push('name_pinyin = ?');
    params.push(body.name ? toPinyinInitials(body.name) : null);
  }
  /**
   * 出生日期（决定年龄）以身份证为权威来源，单独处理、不放进 fieldMap：
   * 只要提交的身份证能解析出出生日期，就重算覆盖表单里的旧值——
   * 此前「表单值优先」会让改了身份证号的人年龄仍旧不变。
   * 没有身份证（或日期不合法）时才采用表单填写的值。
   */
  if (identity.birth_date !== undefined) {
    sets.push('birth_date = ?');
    params.push(identity.birth_date);
  } else if (body.birthDate !== undefined) {
    sets.push('birth_date = ?');
    params.push(body.birthDate === '' ? null : body.birthDate);
  }
  // id_card / phone / phone_backup 已在 fieldMap 中统一处理（含清空场景）
  if (identity.gender !== undefined && body.gender === undefined) { sets.push('gender = ?'); params.push(identity.gender); }
  // 发放金额：0 是合法值（享受但金额为 0），故用 ?? 而非 || 判断
  if (body.subsidyAmount !== undefined) { sets.push('subsidy_amount = ?'); params.push(body.subsidyAmount ?? null); }

  // 整段写入放进一个事务：主表、残疾档案、标签、变更流水要么全成、要么全不动。
  // 之前是四条独立语句，中途失败会留下「主表改了、标签没改」这种半截状态。
  await withTransaction(async (conn) => {
    const hasFieldChanges = sets.length > 0;

    sets.push('row_version = row_version + 1');
    sets.push('updated_by = ?');
    params.push(req.user!.id);
    params.push(id);

    // 版本守卫：即使前置检查通过，到真正 UPDATE 之间仍有极短的并发窗口，
    // 所以条件里再比一次。affectedRows 为 0 说明这行已被别人改过。
    // 条件恒存在（见 expectedVersion），没有「客户端不传就跳过」的分支。
    params.push(expectedVersion);
    let updateResult: any;
    try {
      [updateResult] = await conn.query(
      `UPDATE person SET ${sets.join(', ')} WHERE id = ? AND row_version = ?`,
        params
      );
    } catch (err: any) {
      if (err?.code === 'ER_DUP_ENTRY') throw new AppError('该身份证号已被其他档案使用', 409, 'DUPLICATE_ID_CARD');
      throw err;
    }
    if (Number((updateResult as any)?.affectedRows ?? 0) === 0) {
      // 抛出去由 withTransaction 回滚，残疾/标签的写入一起撤销
      throw new AppError('该人员档案已被他人修改，请刷新后重试', 409, 'VERSION_CONFLICT');
    }

    // 家庭归属变了就同步家庭成员关联：只改 person.family_id 会让旧家庭里
    // 他仍在户、新家庭里没有他，家庭人数与「是否在册」全跟着错。
    if (body.familyId !== undefined) {
      await syncPersonFamilyOnEdit(
        conn,
        id,
        body.familyId ?? null,
        body.relation === undefined ? existing.relation : body.relation,
        existing.status
      );
    } else if (body.relation !== undefined) {
      // 只改了与户主关系：更新在户那一行，不新建也不解除归属
      await updateMemberRelation(conn, id, body.relation);
    }

    // 残疾档案与人员主表一并写入：独立 upsert，不影响 sets 动态更新的判定
    if (body.disability !== undefined) {
      await saveDisability(conn, id, body.disability);
    }

    // 标签全量覆盖：未传该字段表示不动标签（避免「只想改地址却把标签清了」）
    if (body.tagIds !== undefined) {
      await syncPersonTags(conn, id, body.tagIds, req.user!.id);
    }

    if (hasFieldChanges) {
      // 变更原因自动生成：对比新旧值产出「户籍地址变更、电话号码变更」式描述；
      // 用户手填了 changeReason 时以用户为准。field_name 记录实际变更的列，
      // 工作台与详情页时间线可以按字段区分展示。
      const { reason: autoReason, fields } = buildEditChangeReason(body, existing, identity, existingDisability);
      await conn.query(
        `INSERT INTO person_change_log (person_id, field_name, change_type, reason, operator_id)
         VALUES (?, ?, 'UPDATE', ?, ?)`,
        [id, fields, body.changeReason?.trim() || autoReason, req.user!.id]
      );
    }
  });

  await writeAudit({ userId: req.user!.id, username: req.user!.username, action: 'person:edit', request: { id }, result: 'SUCCESS', ip: req.ip });
  return ok(res, { id }, '更新成功');
});

/**
 * 删除人员（物理删除，不可逆）。
 * 会连带清除身份证号、手机号、标签、家庭成员关联、残疾档案与全部变更留痕，
 * 因此权限独立为 person:delete（V009，仅系统管理员），
 * 不再与可逆的「编辑」「死亡登记」共用权限。
 * 调用方必须在前端做二次确认。
 */
router.delete('/:id', requirePermission('person:delete'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const person = await queryOne<any>('SELECT id, name, person_no FROM person WHERE id = ?', [id]);
  if (!person) throw new AppError('人员不存在', 404, 'NOT_FOUND');

  await withTransaction(async (conn) => {
    // 清理关联数据，避免留下孤儿记录（库内无外键约束，需手动处理）
    await conn.query('DELETE FROM person_tag WHERE person_id = ?', [id]);
    await conn.query('DELETE FROM family_member WHERE person_id = ?', [id]);
    await conn.query('DELETE FROM person_change_log WHERE person_id = ?', [id]);
    await conn.query('DELETE FROM person_disability WHERE person_id = ?', [id]);
    // 标签变更日志按 object_id 记录人员，不清会在「标签历史」里残留悬空对象 ID
    await conn.query("DELETE FROM tag_change_log WHERE object_type = 'PERSON' AND object_id = ?", [id]);
    // 若该人员是某户户主，解除户主引用（家庭本身保留）
    await conn.query('UPDATE family SET head_person_id = NULL WHERE head_person_id = ?', [id]);
    await conn.query('DELETE FROM person WHERE id = ?', [id]);
    // 档案虽被物理删除，但删除动作本身要留在变更流水里（v2.1.0：
    // 工作台「近期人口档案变更」要求新增/删除都有记录）。person_id 保留
    // 原值（join 不上档案，统计侧显示「已删除人员」），姓名/编号写进 reason。
    await conn.query(
      `INSERT INTO person_change_log (person_id, change_type, reason, operator_id)
       VALUES (?, 'DELETE', ?, ?)`,
      [id, `删除人员档案：${person.name}（${person.person_no}）`, req.user!.id]
    );
  });

  await writeAudit({
    userId: req.user!.id,
    username: req.user!.username,
    action: 'person:delete',
    request: { id, name: person.name },
    result: 'SUCCESS',
    ip: req.ip,
  });
  return ok(res, { id }, '人员已删除');
});

const statusSchema = z.object({
  status: z.enum(PERSON_STATUSES),
  /** 状态生效日期：死亡记死亡日期、迁出记迁出日期；改回在册时前端传 null 清空 */
  statusDate: z.preprocess(
    (v) => (v === '' ? null : v),
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '生效日期格式应为 YYYY-MM-DD').nullable().optional()
  ),
  reason: z.string().max(255).nullable().optional(),
});

/**
 * 人员状态变更（迁入/迁出/死亡登记，不删除档案）。
 * 死亡与迁出一律走这里：档案、标签与变更记录全部保留，
 * 仅在人口统计中被排除（在册口径 NORMAL/MOVED_IN）。
 *
 * v2.3 起多一步联动：户籍人口 / 流动人口这两枚**归属类**标签会随状态停用
 * （它们描述的是当前归属，不是历史身份；党员、低保、残疾这类标签照旧保留），
 * 改回在册时自动恢复原来那一枚。规则见 utils/populationTags.ts。
 */
router.post('/:id/status', requirePermission('person:status'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { status, statusDate, reason } = statusSchema.parse(req.body);
  const existing = await queryOne<any>('SELECT id, name, status FROM person WHERE id = ?', [id]);
  if (!existing) throw new AppError('人员不存在', 404, 'NOT_FOUND');
  if (existing.status === status) {
    throw new AppError(`该人员当前已是「${STATUS_LABELS[status]}」状态`, 400, 'NO_CHANGE');
  }

  // 生效日期：详细设置里明确传 null 表示清空（改回在册）；没传日期（行内快捷
  // 变更，未打开详细设置）一律默认当天，不再只对迁出/死亡兜底——迁入、改回
  // 在册同样要留「哪天办的」这笔账。默认值同时在变更记录里写明，见 logReason。
  const effectiveDate = statusDate === null ? null : statusDate || today();
  const dateNote = statusDate || !effectiveDate
    ? ''
    : `生效日期：${effectiveDate}（未选日期，默认当天）`;
  const logReason = [reason, dateNote].filter(Boolean).join('；') || null;

  const sync = await withTransaction(async (conn) => {
    await conn.query(
      'UPDATE person SET status = ?, status_date = ?, change_reason = ?, updated_by = ? WHERE id = ?',
      [status, effectiveDate, reason || null, req.user!.id, id]
    );
    await conn.query(
      `INSERT INTO person_change_log (person_id, field_name, old_value, new_value, change_type, reason, operator_id)
       VALUES (?, 'status', ?, ?, 'STATUS_CHANGE', ?, ?)`,
      [id, existing.status, status, logReason, req.user!.id]
    );
    // 家庭成员关联随状态联动（utils/familyMembership.ts 是唯一实现）：
    // - 转为非在册（迁出/死亡）→ 关联标记离开，leave_date 记状态生效日期；
    // - 改回在册 → 反向恢复。原先只做单向标记，导致「迁出后又迁回」的人
    //   虽然回到人口统计里，却不在任何家庭的成员列表中（家庭成员数对不上）。
    // 家庭本身不删除：档案要留痕，是否计入家庭总数由 familySql 现算。
    const familySync = await syncFamilyMemberOnStatusChange(conn, id, status, effectiveDate);
    // 户主离户检测：只做提示，不阻断。死亡/迁出登记必须能一次办完（现场就那一趟），
    // 改选户主是随后的动作，需要人确认继任者，见 POST /families/:id/head。
    // 放在同一事务里查，读到的是「关联已标记离开」之后的状态：remaining 不含他本人。
    const headVacated = isInactiveStatus(status) ? await findVacatedHeads(conn, [id]) : [];
    // 人口归属标签随状态联动（v2.3）：迁出/死亡停用户籍/流动人口标签，
    // 改回在册时恢复最近一次被联动停用的那一枚。
    // 与 family_member 的标记放在同一事务：状态改成功而标签没改会造成口径矛盾。
    const tagSync = await syncPopulationTagsOnStatusChange(conn, id, status, req.user!.id, existing.status);
    return { familySync, tagSync, headVacated };
  });
  const { familySync, tagSync, headVacated } = sync;

  await writeAudit({ userId: req.user!.id, username: req.user!.username, action: 'person:status', request: { id, status, statusDate: effectiveDate, reason }, result: 'SUCCESS', ip: req.ip });
  // 户主离户必须说出来：不说的话，这一户从此「人在户籍、户主已故」，
  // 要等下次对账或导出名单时才发现，解释起来还以为是数据错了。
  // remaining=0 的不用提示改选——那是灭户，户里已经没人可当户主。
  const needHead = headVacated.filter((h) => h.remaining > 0);
  const headMsg = needHead.length
    ? `；该户（${needHead[0].familyNo || '家庭'}）户主已离户，${
        needHead[0].candidate ? `建议由${needHead[0].candidate.name}接任，` : ''
      }请到家庭页改选户主`
    : '';
  // 灭户必须说出来：操作者看到「家庭总数少了 1」时，要能对上是谁造成的
  // 提示语带上生效日期：快捷变更默认当天，当场就能核对「哪天办的」
  const dateSuffix = effectiveDate ? `（生效日期 ${effectiveDate}）` : '';
  return ok(
    res,
    {
      id,
      status,
      statusDate: effectiveDate,
      tagCleared: tagSync.cleared,
      tagRestored: tagSync.restored,
      familyNo: familySync.familyNo,
      familyEmptied: familySync.familyEmptied,
      headVacated,
    },
    (familySync.familyEmptied
      ? `已变更为「${STATUS_LABELS[status]}」${dateSuffix}；该户（${familySync.familyNo || '家庭'}）已无在册成员，不再计入家庭总数`
      : `已变更为「${STATUS_LABELS[status]}」${dateSuffix}`) + headMsg
  );
});

const batchStatusSchema = z.object({
  personIds: z.array(z.number().int().positive()).min(1).max(500),
  status: z.enum(PERSON_STATUSES),
  statusDate: z.preprocess(
    (v) => (v === '' ? null : v),
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '生效日期格式应为 YYYY-MM-DD').nullable().optional()
  ),
  reason: z.string().max(255).nullable().optional(),
});

/**
 * 批量状态变更（如一次性登记多名迁出/死亡人员）。
 * 单事务内完成，已是目标状态的人员自动跳过（不计入成功数），逐人留变更记录。
 */
router.post('/batch-status', requirePermission('person:status'), async (req: Request, res: Response) => {
  const { personIds, status, statusDate, reason } = batchStatusSchema.parse(req.body);
  // 与单条状态变更同一规则：未选日期默认当天，变更记录里写明默认值
  const effectiveDate = statusDate === null ? null : statusDate || today();
  const dateNote = statusDate || !effectiveDate
    ? ''
    : `生效日期：${effectiveDate}（未选日期，默认当天）`;
  const logReason = [reason, dateNote].filter(Boolean).join('；') || null;

  let changed = 0;
  let skipped = 0;
  // 人口标签联动条数：返回给前端，便于提示「同时停用了 N 条户籍/流动人口标签」
  let tagCleared = 0;
  let tagRestored = 0;
  const inactive = isInactiveStatus(status);

  // 撤销快照：记录每个真正发生变更的人的「原状态 + 原状态日期 + 原变更原因」。
  // 只在事务提交成功后落令牌，避免回滚了却留下可撤销令牌。
  const undoItems: { id: number; oldStatus: string; oldStatusDate: string | null; oldReason: string | null }[] = [];

  // 变更前记下这批人所属的家庭：变更后一次性统计其中有多少户已无在册成员
  // （逐人算什么会多出 N 次 COUNT，500 人的批次上很明显）
  let familiesEmptied = 0;
  // 这批人里有哪些是户主：同样是一次 IN 查询，不逐人问
  let headVacated: VacatedHeadFamily[] = [];

  await withTransaction(async (conn) => {
    for (const pid of personIds) {
      const [rows] = (await conn.query('SELECT status, status_date, change_reason FROM person WHERE id = ?', [pid])) as any[];
      const current = rows[0]?.status;
      if (!current || current === status) { skipped++; continue; }
      undoItems.push({
        id: Number(pid),
        oldStatus: String(current),
        oldStatusDate: rows[0].status_date ? String(rows[0].status_date) : null,
        oldReason: rows[0].change_reason ? String(rows[0].change_reason) : null,
      });
      await conn.query(
        'UPDATE person SET status = ?, status_date = ?, change_reason = ?, updated_by = ? WHERE id = ?',
        [status, effectiveDate, reason || null, req.user!.id, pid]
      );
      await conn.query(
        `INSERT INTO person_change_log (person_id, field_name, old_value, new_value, change_type, reason, operator_id)
         VALUES (?, 'status', ?, ?, 'STATUS_CHANGE', ?, ?)`,
        [pid, current, status, logReason, req.user!.id]
      );
      // 与单条状态变更共用同一个联动函数：批量接口曾因「只改单条」漏过口径，
      // 这里不允许再各写一份。
      await markFamilyMemberOnStatusChange(conn, pid, status, effectiveDate);
      const tagSync = await syncPopulationTagsOnStatusChange(conn, pid, status, req.user!.id, current);
      tagCleared += tagSync.cleared;
      tagRestored += tagSync.restored;
      changed++;
    }
    // 灭户统计放在事务内、且在循环之后：关联只是标记离开（行还在），
    // 所以此时仍能按 person_id 找回原家庭；同快照下算，避免并发看到中间态。
    if (inactive) {
      const familyIds = await findFamiliesOfPersons(conn, personIds);
      familiesEmptied = await countEmptiedFamilies(conn, familyIds);
      headVacated = await findVacatedHeads(conn, personIds);
    }
  });

  // 事务提交成功后再落撤销令牌：令牌保存的是「改回旧值」所需的最小快照，
  // 撤销时逐条重新跑家庭/标签联动，和手工逐人改回的口径一致。
  let undoToken: string | null = null;
  const UNDO_TTL_SECONDS = Number(process.env.BATCH_UNDO_TTL_SECONDS ?? 3600);
  if (undoItems.length) {
    undoToken = randomBytes(24).toString('hex');
    await execute(
      `INSERT INTO person_batch_undo (token, user_id, action, payload, expires_at)
       VALUES (?, ?, 'BATCH_STATUS', ?, datetime(NOW(), '+' || ? || ' seconds'))`,
      [undoToken, req.user!.id, JSON.stringify({ items: undoItems, newStatus: status }), UNDO_TTL_SECONDS]
    );
  }

  await writeAudit({ userId: req.user!.id, username: req.user!.username, action: 'person:batch-status', request: { count: personIds.length, status, statusDate: effectiveDate, reason }, result: 'SUCCESS', ip: req.ip });
  // 灭户数单独报出来：批量登记死亡后「家庭总数为什么少了 N 户」要能对上账
  const dateSuffix = effectiveDate ? `（生效日期 ${effectiveDate}）` : '';
  const baseMsg = skipped
    ? `已变更 ${changed} 人，${skipped} 人已是「${STATUS_LABELS[status]}」或不存在${dateSuffix}`
    : `已变更 ${changed} 人为「${STATUS_LABELS[status]}」${dateSuffix}`;
  // 灭户的不提示改选（户里已经没人了）；剩下的才是「还有人、没户主」
  const needHead = headVacated.filter((h) => h.remaining > 0);
  return ok(
    res,
    {
      changed,
      skipped,
      status,
      tagCleared,
      tagRestored,
      familiesEmptied,
      // 明细截 20 条够前端提示用；计数单独给，避免「提示里只有 20 户」被当成全部
      headVacated: needHead.slice(0, 20),
      headVacatedCount: needHead.length,
      undoToken,
      undoExpiresInSeconds: undoToken ? UNDO_TTL_SECONDS : 0,
    },
    [
      baseMsg,
      familiesEmptied ? `${familiesEmptied} 户已无在册成员，不再计入家庭总数` : '',
      needHead.length ? `${needHead.length} 户户主已离户，请到家庭页改选户主` : '',
    ]
      .filter(Boolean)
      .join('；')
  );
});

/**
 * 撤销批量状态变更。
 *
 * 只允许令牌所属操作者在有效期内撤销一次；撤销逐条走与正向相同的
 * 家庭/标签联动和变更日志，不另写一套口径。令牌用事务内条件 UPDATE 抢占，
 * 连点两次也只有第一次生效。
 */
router.post('/batch-status/undo', requirePermission('person:status'), async (req: Request, res: Response) => {
  const schema = z.object({ token: z.string().min(1).max(64) });
  const { token } = schema.parse(req.body);

  const rows = (await query(
    `SELECT user_id, action, payload, used, expires_at FROM person_batch_undo WHERE token = ?`,
    [token]
  )) as any[];
  const record = rows[0];
  if (!record) throw new AppError('撤销令牌不存在', 404, 'UNDO_NOT_FOUND');
  if (Number(record.user_id) !== Number(req.user!.id)) throw new AppError('只能撤销本人执行的操作', 403, 'UNDO_FORBIDDEN');
  if (Number(record.used) === 1) throw new AppError('该操作已撤销，不能重复撤销', 409, 'UNDO_ALREADY_USED');
  if (new Date(record.expires_at).getTime() <= Date.now()) throw new AppError('撤销令牌已过期', 409, 'UNDO_EXPIRED');
  if (record.action !== 'BATCH_STATUS') throw new AppError('不支持的撤销操作类型', 400, 'UNDO_UNSUPPORTED');

  const payload = typeof record.payload === 'string' ? JSON.parse(record.payload) : record.payload;
  const items: { id: number; oldStatus: string; oldStatusDate: string | null; oldReason: string | null }[] = payload?.items || [];
  if (!Array.isArray(items) || !items.length) throw new AppError('撤销数据无效', 500, 'UNDO_INVALID_PAYLOAD');

  let restored = 0;
  let skipped = 0;
  let tagCleared = 0;
  let tagRestored = 0;
  await withTransaction(async (conn) => {
    // 抢占令牌：条件 UPDATE 保证并发下只有一个请求拿到撤销权
    const [claim] = (await conn.query(
      'UPDATE person_batch_undo SET used = 1 WHERE token = ? AND used = 0 AND expires_at > NOW()',
      [token]
    )) as any[];
    if (!claim?.affectedRows) throw new AppError('该操作已撤销或令牌已过期', 409, 'UNDO_CONFLICT');

    for (const item of items) {
      const [curRows] = (await conn.query('SELECT status FROM person WHERE id = ?', [item.id])) as any[];
      const current = curRows[0]?.status;
      // 只在人员仍停在批量变更后的状态时回滚；期间又被手工改过就不覆盖别人的决定
      if (!current || current !== payload.newStatus) { skipped++; continue; }
      await conn.query(
        'UPDATE person SET status = ?, status_date = ?, change_reason = ?, updated_by = ? WHERE id = ?',
        [item.oldStatus, item.oldStatusDate, item.oldReason, req.user!.id, item.id]
      );
      await conn.query(
        `INSERT INTO person_change_log (person_id, field_name, old_value, new_value, change_type, reason, operator_id)
         VALUES (?, 'status', ?, ?, 'STATUS_CHANGE', ?, ?)`,
        [item.id, current, item.oldStatus, '撤销批量状态变更', req.user!.id]
      );
      await markFamilyMemberOnStatusChange(conn, item.id, item.oldStatus, item.oldStatusDate);
      const tagSync = await syncPopulationTagsOnStatusChange(conn, item.id, item.oldStatus, req.user!.id, current);
      tagCleared += tagSync.cleared;
      tagRestored += tagSync.restored;
      restored++;
    }
  });

  await writeAudit({ userId: req.user!.id, username: req.user!.username, action: 'person:batch-status-undo', request: { token, restored, skipped }, result: 'SUCCESS', ip: req.ip });
  return ok(
    res,
    { restored, skipped, tagCleared, tagRestored },
    skipped ? `已撤销 ${restored} 人，${skipped} 人期间状态已变化，未覆盖` : `已撤销 ${restored} 人的状态变更`
  );
});

/** 变更历史 */
router.get('/:id/changes', requirePermission('person:view'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const rows = await query<any>(
    'SELECT * FROM person_change_log WHERE person_id = ? ORDER BY created_at DESC LIMIT 200',
    [id]
  );
  return ok(res, rows);
});

/** 给单个人员添加标签 */
router.post('/:id/tags', requirePermission('tag:manage'), idempotent('ADD_PERSON_TAG'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const schema = z.object({
    tagId: z.coerce.number(),
    effectDate: z.string().nullable().optional(),
    expireDate: z.string().nullable().optional(),
    basis: z.string().max(500).nullable().optional(),
  });
  const body = schema.parse(req.body);
  const tag = await queryOne<any>('SELECT * FROM tag_definition WHERE id = ? AND object_type = \'PERSON\'', [body.tagId]);
  if (!tag) throw new AppError('标签不存在或非个人标签', 404, 'NOT_FOUND');

  // 人口归属标签只对在册人员有效：迁出/死亡的人再打「户籍人口」，
  // 会立刻造出「详情页写着迁出、标签写着户籍人口」的矛盾（v2.3）。
  await assertPopulationTagsAllowed(pool, id, [body.tagId]);

  // 默认不允许重复有效关联
  if (!tag.allow_duplicate) {
    const dup = await queryOne<any>(
      `SELECT id FROM person_tag WHERE person_id = ? AND tag_id = ? AND status = 'ACTIVE'`,
      [id, body.tagId]
    );
    if (dup) throw new AppError('该人员已关联此标签', 409, 'DUPLICATE_TAG');
  }

  // 标签互斥（数据驱动）：同组已有优先级更高的标签时不允许再挂一枚。
  // 读数侧本来就不认被压制的那枚，写进去只会让用户以为打上了、统计里却不生效。
  const exclusivity = await resolveTagExclusivity(pool, id, [body.tagId]);
  if (exclusivity.blocked.length) {
    const b = exclusivity.blocked[0];
    throw new AppError(`该人员已是「${b.name}」，两者互斥，请先移除后再添加`, 409, 'EXCLUSIVE_TAG_CONFLICT');
  }

  const nextStatus = tag.need_audit ? 'PENDING' : 'ACTIVE';
  await execute(
    `INSERT INTO person_tag (person_id, tag_id, effect_date, expire_date, status, basis, created_by)
     VALUES (?,?,?,?,?,?,?)`,
    [id, body.tagId, body.effectDate || null, body.expireDate || null, nextStatus, body.basis || null, req.user!.id]
  );
  // 写入后再停用同组旧标签：中途失败时用户手里至少还留着原来那枚。
  // 待审核的标签还没生效，不能因此把旧标签停掉。
  if (nextStatus === 'ACTIVE' && exclusivity.groups.length) {
    await deactivateGroupPeers(
      pool,
      id,
      exclusivity.groups,
      exclusivity.writable,
      req.user!.id,
      '标签互斥组：添加了优先级更高的标签，自动移除同组旧标签'
    );
  }
  await execute(
    `INSERT INTO tag_change_log (object_type, object_id, tag_id, action, operator_id, remark) VALUES ('PERSON', ?, ?, 'ADD', ?, ?)`,
    [id, body.tagId, req.user!.id, body.basis || null]
  );
  // 同步落一条 person_change_log（change_type='TAG'）：工作台「近期人口档案变更」才看得到
  await logTagChangeToPerson(pool, id, 'ADD', [tag.name], req.user!.id);
  return ok(res, null, '标签已添加');
});

/** 移除人员标签 */
router.delete('/:id/tags/:linkId', requirePermission('tag:manage'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const linkId = Number(req.params.linkId);
  const link = await queryOne<any>('SELECT * FROM person_tag WHERE id = ? AND person_id = ?', [linkId, id]);
  if (!link) throw new AppError('标签关联不存在', 404, 'NOT_FOUND');
  const tagRow = await queryOne<any>('SELECT name FROM tag_definition WHERE id = ?', [link.tag_id]);
  await execute(`UPDATE person_tag SET status = 'INACTIVE', expire_date = CURDATE() WHERE id = ?`, [linkId]);
  await execute(
    `INSERT INTO tag_change_log (object_type, object_id, tag_id, action, operator_id, remark) VALUES ('PERSON', ?, ?, 'REMOVE', ?, ?)`,
    [id, link.tag_id, req.user!.id, '移除标签']
  );
  // 同步落一条 person_change_log：首页近期变更可见
  await logTagChangeToPerson(pool, id, 'REMOVE', [tagRow?.name ?? '未知标签'], req.user!.id);
  return ok(res, null, '标签已移除');
});

const batchTagSchema = z.object({
  personIds: z.array(z.number()).min(1, '请选择人员'),
  tagIds: z.array(z.number()).min(1, '请选择标签'),
  action: z.enum(['ADD', 'REMOVE']),
  basis: z.string().max(500).nullable().optional(),
});

/** 批量打标签/移除标签（二次确认在前端） */
router.post('/batch-tags', requirePermission('tag:manage'), async (req: Request, res: Response) => {
  const { personIds, tagIds, action, basis } = batchTagSchema.parse(req.body);

  // 被跳过（互斥压制 / 非在册人员的人口标签）的「人员×标签」条数，返回给前端提示
  let skipped = 0;

  // 人口标签与非在册人员：批量操作不能因为其中几个人已迁出就整批失败，
  // 也不能静默给人打上永远不生效的标签。先一次性载入标签定义与人员状态，
  // 在内存里摘掉，最后把条数汇总进 skipped。
  const populationTagIds = new Set((await loadPopulationTagDefs(pool)).map((d) => d.id));
  const statusById = new Map<number, string>();
  if (action === 'ADD' && populationTagIds.size) {
    const rows = await query<any>(
      `SELECT id, status FROM person WHERE id IN (${personIds.map(() => '?').join(',')})`,
      personIds
    );
    for (const r of rows) statusById.set(Number(r.id), String(r.status));
  }
  // 标签名一次性载入：每人落一条 person_change_log 汇总行要用（首页近期变更可见）
  const tagNameRows = await query<any>(
    `SELECT id, name FROM tag_definition WHERE id IN (${tagIds.map(() => '?').join(',')})`,
    tagIds
  );
  const tagNameById = new Map<number, string>(tagNameRows.map((r: any) => [Number(r.id), String(r.name)]));

  await withTransaction(async (conn) => {
    // 标签互斥（数据驱动）：同一批里同组只留优先级最高的一枚，再按每个人的
    // 现有标签裁决「谁该被压制」——同一批标签对不同人的结果可能不同
    //（有人已是户籍人口，给他加流动人口就该跳过）。
    // 整批在事务里，任何一条失败全部回滚，不会出现「一半人互斥一半人没处理」。
    for (const pid of personIds) {
      let personTagIds = tagIds;
      if (action === 'ADD') {
        const status = statusById.get(Number(pid));
        if (status && !isActiveStatus(status)) {
          const before = personTagIds.length;
          personTagIds = personTagIds.filter((tid) => !populationTagIds.has(Number(tid)));
          skipped += before - personTagIds.length;
        }
        if (!personTagIds.length) continue;
        const exclusivity = await resolveTagExclusivity(conn, pid, personTagIds);
        personTagIds = exclusivity.writable;
        skipped += exclusivity.blocked.length;
        // 写入前先停用同组旧标签：keep 里是本批将写入的标签，不会被自己停掉
        if (exclusivity.groups.length) {
          await deactivateGroupPeers(
            conn,
            pid,
            exclusivity.groups,
            personTagIds,
            req.user!.id,
            '标签互斥组：批量添加了优先级更高的标签，自动移除同组旧标签'
          );
        }
      }
      for (const tagId of personTagIds) {
        if (action === 'ADD') {
          await conn.query(
            `INSERT INTO person_tag (person_id, tag_id, status, basis, created_by)
             SELECT ?, ?, 'ACTIVE', ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM person_tag WHERE person_id = ? AND tag_id = ? AND status = 'ACTIVE')`,
            [pid, tagId, basis || null, req.user!.id, pid, tagId]
          );
        } else {
          await conn.query(
            `UPDATE person_tag SET status = 'INACTIVE', expire_date = CURDATE()
             WHERE person_id = ? AND tag_id = ? AND status = 'ACTIVE'`,
            [pid, tagId]
          );
        }
        await conn.query(
          `INSERT INTO tag_change_log (object_type, object_id, tag_id, action, operator_id) VALUES ('PERSON', ?, ?, ?, ?)`,
          [pid, tagId, action, req.user!.id]
        );
      }
      // 每人一条汇总行进 person_change_log（批量 5 人 × 3 标签只占首页 5 条，不刷爆 10 条额度）
      if (personTagIds.length) {
        await logTagChangeToPerson(
          conn,
          pid,
          action === 'ADD' ? 'BATCH_ADD' : 'BATCH_REMOVE',
          personTagIds.map((tid) => tagNameById.get(Number(tid)) ?? '未知标签'),
          req.user!.id
        );
      }
    }
  });

  await writeAudit({ userId: req.user!.id, username: req.user!.username, action: `person:batch_tags:${action}`, request: { personIds: personIds.length, tagIds }, result: 'SUCCESS', ip: req.ip });
  return ok(
    res,
    { total: personIds.length, processed: personIds.length, skipped },
    // 跳过条数必须报出来：可能来自互斥压制，也可能来自「人员已迁出/死亡，
    // 人口归属标签按口径不打」——不说清楚，操作者会以为全都成功了
    skipped ? `批量操作完成，${skipped} 条按口径跳过（互斥，或人员已迁出/死亡）` : '批量操作完成'
  );
});

/** 人员下拉选项（网格、家庭） */
router.get('/meta/options', requirePermission('person:view'), async (req: Request, res: Response) => {
  const grids = await query<any>('SELECT id, name, grid_no FROM grid WHERE status = 1 ORDER BY id');
  const families = await query<any>('SELECT id, family_no, head_person_id FROM family WHERE status = 1 ORDER BY id');
  return ok(res, { grids, families });
});

export default router;
