import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { query, queryOne, execute } from '../config/db';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/rbac';
import { AppError, ok } from '../utils/response';
import { PERSON_STATUSES, STATUS_LABELS, isActiveStatus } from '../utils/personStatus';
import { HUKOU_POP_CODE, FLOATING_POP_CODE } from '../config/tagCodes';
import { deactivateGroupPeers } from '../utils/tagExclusive';
import type { DbLike } from '../utils/tagExclusive';
import { logger } from '../utils/logger';
import { seedStatusLinkRules } from '../db/seedStatusRules';

/**
 * 状态联动规则（人员状态变更 → 标签启停）的可配置化实现。
 *
 * 背景：原先「迁出/死亡 → 停用户籍人口标签、改回在册 → 恢复」是硬编码在
 * utils/populationTags.ts 里的，改一条规则就得改代码发版。这里把规则搬到
 * 表 `status_link_rule`，运维在管理端即可增删。
 *
 * 设计取舍（改代码前先读）：
 * 1. **规则只做增量，不变式仍然由代码兜底**。人口归属标签（户籍/流动）的三条
 *    不变式（见 utils/populationTags.ts 文件头）关系到统计口径，不能因为管理员
 *    漏配一条 DISABLE 就破掉，所以本文件在规则执行后仍会做一次兜底收敛。
 * 2. **表为空 / 表不存在 / 查询报错时，回退到原硬编码行为**，保证升级过程
 *    中（迁移还没跑、规则还没配）功能与升级前完全一致。
 * 3. 人口归属标签的 ENABLE 不直接插 person_tag，而是走调用方注入的
 *    restore()（恢复最近一次被状态联动停用的那一枚）——硬插会让「迁出又迁回」
 *    的人凭空变成户籍人口，与 populationTags 的口径冲突。
 * 4. 所有写操作都用调用方传进来的 conn（事务内），本文件不开连接。
 */

const router = Router();
router.use(authMiddleware);

/** mysql2 的 conn.query 返回 [rows, fields]，pool 的 query 已解包，这里统一取行 */
function rowsOf(res: any): any[] {
  if (!res) return [];
  if (!Array.isArray(res)) return [];
  return Array.isArray(res[0]) ? res[0] : res;
}

/** 状态 → 中文，用于留痕文案 */
function statusLabel(status: string | null): string {
  if (!status) return '任意状态';
  return STATUS_LABELS[status] || status;
}

/** 人口归属标签编码：这两枚标签的启停另有不变式约束，不走「直插」逻辑 */
const POPULATION_CODES = new Set<string>([HUKOU_POP_CODE, FLOATING_POP_CODE]);

/**
 * 兜底联动（原硬编码行为）。
 * 由调用方注入，避免 statusRules ↔ populationTags 互相 import 形成循环依赖。
 */
export interface StatusLinkFallback {
  /** 停用该人员所有人口归属标签，返回停用条数 */
  clear: () => Promise<number>;
  /** 恢复最近一次被状态联动停用的那枚人口归属标签，返回恢复条数 */
  restore: () => Promise<number>;
}

export interface ApplyStatusLinkOptions {
  userId?: number | null;
  /** 表为空/无匹配规则/查询失败时的兜底实现 */
  fallback?: StatusLinkFallback;
  /**
   * 留痕 remark 前缀。默认值与 utils/populationTags.ts 的 STATUS_SYNC_PREFIX 一致，
   * 调用方显式传入可保证两处永远同源（恢复逻辑靠这个前缀反查）。
   */
  remarkPrefix?: string;
}

export interface StatusLinkResult {
  /** 本次停用的人口标签数（供接口回填 tagCleared） */
  cleared: number;
  /** 本次恢复的人口标签数（供接口回填 tagRestored） */
  restored: number;
}

const DEFAULT_REMARK_PREFIX = '状态联动：';

/**
 * 取匹配当前状态变更的规则。
 * 返回 null 表示「规则表不可用」（不存在/查询失败）—— 调用方据此回退硬编码。
 */
async function loadRules(conn: DbLike, fromStatus: string | null, toStatus: string): Promise<any[] | null> {
  try {
    return rowsOf(
      await conn.query(
        `SELECT id, from_status, to_status, tag_id, action
           FROM status_link_rule
          WHERE enabled = 1 AND to_status = ?
            AND (from_status IS NULL OR from_status = ?)
          ORDER BY (from_status IS NULL) ASC, id ASC`,
        [toStatus, fromStatus ?? '']
      )
    );
  } catch (err: any) {
    logger.warn('状态联动规则不可用，回退到硬编码联动', {
      error: err?.code || err?.message || String(err),
    });
    return null;
  }
}

/** 停用某人的某个标签（只处理 ACTIVE 行，写变更流水） */
async function disableTagLink(
  conn: DbLike,
  personId: number,
  tagId: number,
  userId: number | null,
  remark: string
): Promise<number> {
  const rows = rowsOf(
    await conn.query(
      `SELECT pt.id FROM person_tag pt
        WHERE pt.person_id = ? AND pt.tag_id = ? AND pt.status = 'ACTIVE'`,
      [personId, tagId]
    )
  );
  if (!rows.length) return 0;

  const ids = rows.map((r: any) => Number(r.id));
  await conn.query(
    `UPDATE person_tag SET status = 'INACTIVE', expire_date = CURDATE()
      WHERE id IN (${ids.map(() => '?').join(',')})`,
    ids
  );
  await conn.query(
    `INSERT INTO tag_change_log (object_type, object_id, tag_id, action, operator_id, remark)
     VALUES ('PERSON', ?, ?, 'REMOVE', ?, ?)`,
    [personId, tagId, userId, remark]
  );
  return ids.length;
}

/**
 * 启用某人的某个标签（复用已有行，写变更流水）。
 * acted=是否真的动了数据（决定后续还要不要走硬编码回退）；
 * restored=恢复的人口标签数（tagRestored 只统计这一项）。
 */
async function enableTagLink(
  conn: DbLike,
  personId: number,
  tagId: number,
  userId: number | null,
  remark: string,
  fallback?: StatusLinkFallback
): Promise<{ acted: boolean; restored: number }> {
  const def = rowsOf(
    await conn.query(`SELECT id, code, name, exclusive_group FROM tag_definition WHERE id = ?`, [tagId])
  )[0];
  // 规则指向已被删除的标签：静默跳过，不能因此让「改状态」失败
  if (!def) return { acted: false, restored: 0 };

  // 人口归属标签交给 restore()：见文件头第 3 条取舍
  if (POPULATION_CODES.has(String(def.code || '')) && fallback) {
    return { acted: true, restored: await fallback.restore() };
  }

  const active = rowsOf(
    await conn.query(
      `SELECT id FROM person_tag WHERE person_id = ? AND tag_id = ? AND status = 'ACTIVE' LIMIT 1`,
      [personId, tagId]
    )
  );
  if (active.length) return { acted: false, restored: 0 }; // 已经是 ACTIVE，不重复写流水

  // 同一互斥组只留一枚，与 utils/tagExclusive 的分工保持一致
  if (def.exclusive_group) {
    await deactivateGroupPeers(conn, personId, [String(def.exclusive_group)], [tagId], userId, remark);
  }

  // uk_pt_person_tag(person_id, tag_id) 是唯一键：复用旧行，不能再插一条
  const link = rowsOf(
    await conn.query(
      `SELECT id FROM person_tag WHERE person_id = ? AND tag_id = ? ORDER BY id DESC LIMIT 1`,
      [personId, tagId]
    )
  )[0];

  if (link) {
    await conn.query(`UPDATE person_tag SET status = 'ACTIVE', expire_date = NULL WHERE id = ?`, [Number(link.id)]);
  } else {
    // INSERT OR IGNORE：并发下唯一键冲突不至于把整笔状态变更回滚
    await conn.query(
      `INSERT OR IGNORE INTO person_tag (person_id, tag_id, status, basis, created_by)
       VALUES (?, ?, 'ACTIVE', ?, ?)`,
      [personId, tagId, remark.slice(0, 500), userId]
    );
  }

  await conn.query(
    `INSERT INTO tag_change_log (object_type, object_id, tag_id, action, operator_id, remark)
     VALUES ('PERSON', ?, ?, 'ADD', ?, ?)`,
    [personId, tagId, userId, remark]
  );
  // 直接启用非人口标签不计入「恢复的人口标签数」，保持 tagRestored 语义不变
  return { acted: true, restored: 0 };
}

/**
 * 状态变更后的标签联动 —— 人员状态变更的唯一入口（单条/批量共用）。
 *
 * 返回 cleared / restored 是为了让调用方（person.ts）继续回填
 * `tagCleared` / `tagRestored` 两个响应字段，保持前端提示不变。
 */
export async function applyStatusLinkRules(
  conn: DbLike,
  personId: number,
  fromStatus: string | null,
  toStatus: string,
  options: ApplyStatusLinkOptions = {}
): Promise<StatusLinkResult> {
  const { userId = null, fallback, remarkPrefix = DEFAULT_REMARK_PREFIX } = options;

  const hardcoded = async (): Promise<StatusLinkResult> => {
    if (!fallback) return { cleared: 0, restored: 0 };
    if (isActiveStatus(toStatus)) return { cleared: 0, restored: await fallback.restore() };
    return { cleared: await fallback.clear(), restored: 0 };
  };

  const rules = await loadRules(conn, fromStatus ?? null, toStatus);
  // 表为空 / 表不存在 / 查询失败 → 完全回退原行为，升级零感知
  if (!rules || rules.length === 0) return hardcoded();

  const remark = `${remarkPrefix}规则「${statusLabel(fromStatus)}→${statusLabel(toStatus)}」`;
  // 有没有 ENABLE 规则命中：命中就由规则说了算，没命中才走「恢复最近停用的那一枚」
  let enableRuleHit = false;
  let restored = 0;

  for (const rule of rules) {
    const tagId = Number(rule.tag_id);
    if (!Number.isFinite(tagId) || tagId <= 0) continue;
    if (String(rule.action).toUpperCase() === 'DISABLE') {
      await disableTagLink(conn, personId, tagId, userId, remark);
    } else {
      const r = await enableTagLink(conn, personId, tagId, userId, remark, fallback);
      if (r.acted) enableRuleHit = true;
      restored += r.restored;
    }
  }

  if (isActiveStatus(toStatus)) {
    // 没有 ENABLE 规则命中 → 保持旧行为：把最近被状态联动停用的那枚还回去
    if (enableRuleHit || !fallback) return { cleared: 0, restored };
    return { cleared: 0, restored: await fallback.restore() };
  }

  // 非在册：无论规则怎么配，人口标签一枚都不留（不变式 1）
  return { cleared: fallback ? await fallback.clear() : 0, restored: 0 };
}

// ---------------------------------------------------------------------------
// 管理端接口：/api/status-rules
// ---------------------------------------------------------------------------

const ruleBodySchema = z.object({
  fromStatus: z.enum(PERSON_STATUSES).nullable().optional(),
  toStatus: z.enum(PERSON_STATUSES),
  tagId: z.coerce.number().int().positive(),
  action: z.enum(['ENABLE', 'DISABLE']),
  remark: z.string().max(255).nullable().optional(),
  enabled: z.coerce.number().int().min(0).max(1).optional(),
});

/**
 * 前端既可能按 SQL 列名（to_status）也可能按驼峰（toStatus）提交，
 * 这里统一成驼峰再校验，省掉一类「字段名不一致导致 400」的联调问题。
 */
function normalizeBody(raw: any): any {
  if (!raw || typeof raw !== 'object') return raw;
  const out: any = { ...raw };
  if (out.toStatus === undefined && out.to_status !== undefined) out.toStatus = out.to_status;
  if (out.fromStatus === undefined && out.from_status !== undefined) out.fromStatus = out.from_status;
  if (out.tagId === undefined && out.tag_id !== undefined) out.tagId = out.tag_id;
  return out;
}

/** 返回给前端时同时给驼峰别名，前端按哪种写法取都能拿到 */
function toRuleVO(row: any): any {
  return {
    ...row,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    tagId: row.tag_id,
    tagName: row.tag_name,
  };
}

/** 把唯一键冲突/表缺失翻译成人话，其余原样抛给 errorHandler */
function translateRuleError(err: any): any {
  if (err?.code === 'ER_DUP_ENTRY') {
    return new AppError('该状态与标签的联动规则已存在', 400, 'DUPLICATE_STATUS_RULE');
  }
  if (err?.code === 'ER_NO_SUCH_TABLE') {
    return new AppError('联动规则表尚未初始化，请先执行数据库迁移', 500, 'STATUS_RULE_TABLE_MISSING');
  }
  return err;
}

async function assertTagExists(tagId: number): Promise<void> {
  const tag = await queryOne<any>('SELECT id FROM tag_definition WHERE id = ?', [tagId]);
  if (!tag) throw new AppError('标签不存在', 400, 'TAG_NOT_FOUND');
}

/** 规则列表 */
router.get('/', requirePermission('system:manage'), async (_req: Request, res: Response) => {
  try {
    const rows = await query<any>(
      `SELECT r.id, r.from_status, r.to_status, r.tag_id, r.action, r.remark, r.enabled,
              r.created_at, r.updated_at, td.name AS tag_name, td.code AS tag_code
         FROM status_link_rule r
         LEFT JOIN tag_definition td ON td.id = r.tag_id
        ORDER BY r.to_status, r.tag_id, r.id`
    );
    return ok(res, rows.map(toRuleVO));
  } catch (err: any) {
    // 迁移未执行时管理页不该整页报错：返回空列表，让运维先看到「没有规则」
    if (err?.code === 'ER_NO_SUCH_TABLE') {
      logger.warn('status_link_rule 不存在，返回空规则列表');
      return ok(res, []);
    }
    throw err;
  }
});

/** 一键写入默认规则（升级后首次使用；已有规则时不动，见 db/seedStatusRules.ts） */
router.post('/seed', requirePermission('system:manage'), async (_req: Request, res: Response) => {
  await seedStatusLinkRules();
  return ok(res, { seeded: true });
});

/** 新增规则 */
router.post('/', requirePermission('system:manage'), async (req: Request, res: Response) => {
  const body = ruleBodySchema.parse(normalizeBody(req.body));
  await assertTagExists(body.tagId);
  try {
    const result = await execute(
      `INSERT INTO status_link_rule (from_status, to_status, tag_id, action, remark, enabled)
       VALUES (?,?,?,?,?,?)`,
      [
        body.fromStatus ?? null,
        body.toStatus,
        body.tagId,
        body.action,
        body.remark ?? null,
        body.enabled ?? 1,
      ]
    );
    return ok(res, { id: Number(result.insertId) });
  } catch (err: any) {
    throw translateRuleError(err);
  }
});

/** 修改规则（全量字段） */
router.put('/:id', requirePermission('system:manage'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new AppError('规则 ID 不合法', 400, 'VALIDATION_ERROR');
  const body = ruleBodySchema.parse(normalizeBody(req.body));
  await assertTagExists(body.tagId);
  try {
    const result = await execute(
      `UPDATE status_link_rule
          SET from_status = ?, to_status = ?, tag_id = ?, action = ?, remark = ?, enabled = ?
        WHERE id = ?`,
      [
        body.fromStatus ?? null,
        body.toStatus,
        body.tagId,
        body.action,
        body.remark ?? null,
        body.enabled ?? 1,
        id,
      ]
    );
    if (!result.affectedRows) throw new AppError('规则不存在', 404, 'NOT_FOUND');
    return ok(res, { id });
  } catch (err: any) {
    throw translateRuleError(err);
  }
});

/** 删除规则 */
router.delete('/:id', requirePermission('system:manage'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new AppError('规则 ID 不合法', 400, 'VALIDATION_ERROR');
  try {
    const result = await execute('DELETE FROM status_link_rule WHERE id = ?', [id]);
    if (!result.affectedRows) throw new AppError('规则不存在', 404, 'NOT_FOUND');
    return ok(res, { id });
  } catch (err: any) {
    throw translateRuleError(err);
  }
});

export default router;
