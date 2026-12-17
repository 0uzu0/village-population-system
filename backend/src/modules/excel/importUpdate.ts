import { Router, Request, Response } from 'express';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { query, queryOne, execute, withTransaction } from '../../config/db';
import { AppError, ok, okPage, fail, PageResult } from '../../utils/response';
import { writeAudit } from '../../middleware/audit';
import { requirePermission } from '../../middleware/rbac';
import { validateIdCard } from '../../utils/idcard';
import { normalizeRelation } from '../../utils/relation';
import { STATUS_LABELS, isActiveStatus } from '../../utils/personStatus';
import { formatDate } from '../../utils/date';
import { isPopulationTagCode } from '../../utils/populationTags';
import { parsePreferentialIdentity } from '../../utils/preferential';
import ExcelJS from 'exceljs';
import {
  upload,
  readRowsByColumns,
  UPDATE_IMPORT_COLUMNS,
  UPDATE_REQUIRED_COLUMNS,
  safeUnlink,
  WRITE_CHUNK,
  loadKeyGroupTagDict,
  resolveTagEntries,
  type KgTagEntry,
} from './shared';

/**
 * 批量「重点人群与信息更新」导入：按身份证号匹配已有档案，更新白名单字段 + 打重点人群标签。
 *
 * v2.9.1 起把原「重点人群名单导入」并进本通道：同一份名单可以同时改手机号/地址/村庄/网格
 * 和打党员、退役军人、低保等标签；旧的 5 列名单模板、9 列更新模板仍可读。
 *
 * 与同目录 importPerson.ts 的分工：
 *   - importPerson 只做**新增**，身份证号已存在就整行失败（禁止覆盖，避免误把
 *     两个人的档案合成一个）。这条规则本身是对的，但现场核对名单的场景是
 *     「大部分人都已经在系统里，改的是手机号、地址、村庄、网格」——用新增通道
 *     几千行会全部失败，用详情页逐条改则不可能完成。
 *   - 本通道只做**更新**，不新增。文件里系统没有的人会单独报出来（NEW），
 *     提示用户改走「数据导入」。
 *
 * 三步：预检（只读库、可反复上传）→ 执行（写库 + 留痕）→ 30 天内可撤销。
 *
 * 几条刻意的保守设计，都是为了避免「批量」把数据改坏：
 *   1. **空单元格不修改**。名单里某列留空是「这项没核对」而不是「清空」，若把空
 *      当清空，一次导入就能抹掉几千人的手机号。
 *   2. **身份字段不一致直接判冲突**，不更新。姓名/性别/出生日期对不上，说明这行
 *      要么是身份证号打错了，要么是同名不同人，此时改地址只会改到别人身上。
 *   3. **乐观锁**。预检时记下每行的 row_version，执行时 `WHERE row_version = ?`：
 *      预检之后有人手工改过这条，这一行就跳过（lock_skipped），不覆盖别人的修改。
 *   4. **撤销按格 CAS**。撤销时 `WHERE 列 IS after`，只有这一格仍是本批次写进去
 *      的值才还原；期间被改过的格子跳过。用 SQLite 的 NULL 安全比较 `IS` 而不是 `=`，否则「本批次把空值
 *      写成空值」会被误判成没改过。
 *   5. **家庭编号/与户主关系/人员状态只报差异不写库**：前两个要动 family_member
 *      关系表（走家庭模块），人员状态有「批量改状态」入口（带撤销），从 Excel
 *      直接改会绕过这些入口的一致性校验。
 *   6. **标签只增不替**。发现同一互斥组已有标签时跳过并说明原因，不自动顶掉已有标签
 *      （自动替换会让撤销要还原被停用的旧标签，用户也很难从预检里看出谁被摘了）。
 *      只打标签的行在身份证为空时可按「系统内唯一姓名」匹配，与旧名单导入保持一致；
 *      但只要该行带任何联系字段，就必须填身份证号，避免按姓名改错人。
 */

const router = Router();

/** 允许从 Excel 更新的字段。field 是接口字段名，dbColumn 是 person 的列名。 */
export interface UpdatableField {
  field: string;
  label: string;
  column: string;
  dbColumn: string;
  /**
   * 可选归一化：把表里的各种写法统一成入库口径（如「1975年01月」「1975/1」
   * 和 Excel 序列号都归一成 YYYY-MM）；返回 error 时这一行判冲突并给出原因。
   * 返回 skip 表示「这列填的是占位值（如优抚类别的『无』），按未填处理、不覆盖库里已有值」。
   */
  normalize?: (text: string) => { value: string } | { error: string } | { skip: true };
}

export const UPDATABLE_FIELDS: readonly UpdatableField[] = [
  { field: 'phone', label: '手机号', column: '手机号', dbColumn: 'phone' },
  { field: 'phone_backup', label: '备用手机号', column: '备用手机号', dbColumn: 'phone_backup' },
  { field: 'hukou_address', label: '户籍地址', column: '户籍地址', dbColumn: 'hukou_address' },
  { field: 'live_address', label: '实际居住地址', column: '实际居住地址', dbColumn: 'live_address' },
  { field: 'village', label: '所属村庄', column: '所属村庄', dbColumn: 'village' },
  { field: 'grid_id', label: '所属网格', column: '网格编号', dbColumn: 'grid_id' },
  // 退役军人与优抚对象补充字段（V036）
  { field: 'enlist_date', label: '入伍时间', column: '入伍时间', dbColumn: 'enlist_date', normalize: normalizeVeteranMonth },
  { field: 'discharge_date', label: '退伍时间', column: '退伍时间', dbColumn: 'discharge_date', normalize: normalizeVeteranMonth },
  { field: 'preferential_identity', label: '系统内身份类别', column: '系统内身份类别', dbColumn: 'preferential_identity', normalize: normalizePreferentialIdentity },
];

/** 只报差异、不写库的字段（各自的正确入口见文件头注释第 5 条） */
const REPORT_ONLY_FIELDS = [
  { field: 'family_id', label: '家庭编号', column: '家庭编号' },
  { field: 'relation', label: '与户主关系', column: '与户主关系' },
  { field: 'status', label: '人员状态', column: '人员状态' },
] as const;

const FIELD_BY_NAME = new Map(UPDATABLE_FIELDS.map((f) => [f.field as string, f]));

/** 预检明细每个分组最多回传多少行（统计数字是全量，明细只回前 N 行） */
const PREVIEW_PAGE_SIZE = 500;
/** 撤销窗口：超过这个天数的批次不再允许撤销（再久数据早已被人改过，还原只会添乱） */
const UNDO_WINDOW_DAYS = 30;
/** 批次锁的存活上限：进程崩溃时 finally 不会执行，超时的锁视为遗留 */
const LOCK_TTL_MS = 5 * 60 * 1000;

type Action = 'UPDATE' | 'SAME' | 'CONFLICT' | 'SKIPPED' | 'NEW';

interface FieldDiff {
  field: string;
  label: string;
  oldValue: string;
  newValue: string;
}

/** 预检算出来、执行时要写入的一条重点人群标签 */
interface TagAdd {
  tagId: number;
  name: string;
  code: string;
  /** 直接生效 / 待审核（由 applyMode + 标签的 need_audit 决定） */
  status: 'ACTIVE' | 'PENDING';
  effectDate: string | null;
  basis: string;
}

/** 这条标签这次不打的原因（已存在 / 互斥 / 人员已迁出死亡 / 同一批重复） */
interface TagSkip {
  tagId?: number;
  name: string;
  reason: string;
}

/** 单个字段的落库值与展示值。网格存 id（raw）但要给用户看编号（text）。 */
interface FieldValue {
  raw: string | number | null;
  text: string;
}

interface PlanRow {
  rowNo: number;
  action: Action;
  personId?: number;
  personNo?: string;
  name: string;
  idCard: string;
  /** 用户文件里这一行的原始文本（列名 → 值），导出预检结果时原样带回，省得重填 */
  raw?: Record<string, string>;
  /** 预检时库里的 row_version，执行时做乐观锁 */
  rowVersion?: number;
  reason?: string;
  /** 可更新字段中「表里有值且与库不同」的项 */
  changes: FieldDiff[];
  /** 只报差异、不写库的项 */
  ignored: FieldDiff[];
  /** changes 里各字段要写入的值 */
  target: Record<string, FieldValue>;
  /** changes 里各字段的原值（写变更记录与撤销快照用） */
  before: Record<string, FieldValue>;
  /** 这一行要新增的重点人群标签（与字段更新同一批、同一事务执行） */
  tagAdds: TagAdd[];
  /** 不打的标签与原因（已存在 / 互斥 / 人员已迁出死亡 / 同一批重复） */
  tagSkips: TagSkip[];
}

const normCard = (v: unknown): string =>
  String(v ?? '')
    .replace(/\s/g, '')
    .toUpperCase();
const normText = (v: unknown): string => String(v ?? '').trim();

/**
 * 入伍时间 / 退伍时间归一化为 YYYY-MM（填表说明要求精确到月）。
 *
 * 源表里这一列是混着来的：Excel 日期单元格（读取后变成序列号，基本都是当月 1 日，
 * 也有个别填了具体日）、「1975年01月」「1975年1月」「1975/1」「1975-1」「1975.01」
 * 这类手写文本，以及「197501」这种纯数字。统一归到月份，存库口径一致。
 * 认不出来的返回 error，由预检判冲突并给出原文，绝不猜着写库。
 */
export function normalizeVeteranMonth(text: string): { value: string } | { error: string } {
  const raw = String(text ?? '').trim();
  if (!raw) return { error: '时间为空' };
  // 全角数字/符号归一，避免从 Word/微信复制来的内容因全角字符判失败
  const s = raw
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[／]/g, '/')
    .replace(/[－—–]/g, '-')
    .replace(/[．。]/g, '.')
    .replace(/\s+/g, '');
  const fmt = (y: number, m: number): { value: string } | { error: string } =>
    y >= 1900 && y <= 2100 && m >= 1 && m <= 12
      ? { value: `${y}-${String(m).padStart(2, '0')}` }
      : { error: `「${raw}」不是有效年月，应填 YYYY-MM（如 1975-01）` };
  // Excel 日期序列号（1900 日期系统，1899-12-30 起算；只认 1900-01-01 ~ 2100-12-31 区间）
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const serial = Math.floor(Number(s));
    if (serial >= 2 && serial <= 73415) {
      const d = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
      return fmt(d.getUTCFullYear(), d.getUTCMonth() + 1);
    }
  }
  // 1975-01 / 1975/1 / 1975.1 / 1975年1月 / 1975年01 / 1975月3月
  let m = s.match(/^(\d{4})\s*[-/.年月]\s*(\d{1,2})\s*月?$/);
  if (m) return fmt(Number(m[1]), Number(m[2]));
  // 1975-01-15 / 1975/1/15（带日的，取年月）
  m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return fmt(Number(m[1]), Number(m[2]));
  // 197501 或 19750115（纯数字，前 6 位为年月）
  m = s.match(/^(\d{4})(\d{2})(\d{2})?$/);
  if (m) return fmt(Number(m[1]), Number(m[2]));
  return { error: `「${raw}」无法识别为年月，应填 YYYY-MM（如 1975-01）` };
}

/**
 * 优抚对象「系统内身份类别」归一化：源表写的是带序号的中文（如「1.残疾军人」），
 * 也兼容直接写字典码；「无 / 17.无」这类占位值按未填处理（skip，不覆盖库里已有值）。
 * 认不出的写法判冲突并给原文，避免把口径外的新类别悄悄写进库。
 */
export function normalizePreferentialIdentity(
  text: string
): { value: string } | { error: string } | { skip: true } {
  const parsed = parsePreferentialIdentity(text);
  if (parsed.kind === 'empty') return { skip: true };
  if (parsed.kind === 'unknown') {
    return {
      error: `「${parsed.raw}」不是可识别的系统内身份类别（如 残疾军人、烈士遗属、在乡复员人员、参战退役人员、60周岁以上农村籍退役士兵）`,
    };
  }
  return { value: parsed.code };
}

/** 这一行在更新列集里的原始文本：导出的结果是「用户填过的表 + 判定列」，改完可直接再传 */
const pickRaw = (row: Record<string, any>): Record<string, string> =>
  Object.fromEntries(UPDATE_IMPORT_COLUMNS.map((c) => [c, normText(row[c])]));

const GENDER_BY_TEXT: Record<string, string> = { 男: 'MALE', 女: 'FEMALE', MALE: 'MALE', FEMALE: 'FEMALE' };
const STATUS_CODE_BY_LABEL = new Map(Object.entries(STATUS_LABELS).map(([code, label]) => [label, code]));

/**
 * 库里的行（预检比对用）。一次把文件涉及的身份证号全部捞出来，
 * 避免逐行查询在几千行时变成几千次往返。
 */
interface PersonRow {
  id: number;
  person_no: string;
  id_card: string | null;
  name: string;
  gender: string;
  birth_date: string | null;
  phone: string | null;
  phone_backup: string | null;
  hukou_address: string | null;
  live_address: string | null;
  village: string | null;
  grid_id: number | null;
  grid_no: string | null;
  family_no: string | null;
  relation: string | null;
  status: string;
  row_version: number;
  enlist_date: string | null;
  discharge_date: string | null;
  preferential_identity: string | null;
}

const PERSON_SELECT = `SELECT p.id, p.person_no, p.id_card, p.name, p.gender, p.birth_date, p.phone, p.phone_backup,
              p.hukou_address, p.live_address, p.village, p.grid_id, p.relation, p.status, p.row_version,
              p.enlist_date, p.discharge_date, p.preferential_identity,
              g.grid_no, f.family_no
         FROM person p
         LEFT JOIN grid g ON g.id = p.grid_id
         LEFT JOIN family f ON f.id = p.family_id`;

async function loadPersonsByCards(cards: string[]): Promise<Map<string, PersonRow>> {
  const map = new Map<string, PersonRow>();
  for (let i = 0; i < cards.length; i += WRITE_CHUNK) {
    const chunk = cards.slice(i, i + WRITE_CHUNK);
    const rows = await query<PersonRow>(
      `${PERSON_SELECT}
        WHERE p.id_card IN (${chunk.map(() => '?').join(', ')})`,
      chunk
    );
    // 身份证号唯一索引保证一人一行；用规范化后的号码做键，兼容库里的 15 位旧号
    for (const row of rows as any[]) {
      map.set(normCard(row.id_card ?? ''), row as PersonRow);
    }
  }
  return map;
}

async function loadPersonsByIds(ids: number[]): Promise<Map<number, PersonRow>> {
  const map = new Map<number, PersonRow>();
  for (let i = 0; i < ids.length; i += WRITE_CHUNK) {
    const chunk = ids.slice(i, i + WRITE_CHUNK);
    const rows = await query<PersonRow>(`${PERSON_SELECT} WHERE p.id IN (${chunk.map(() => '?').join(', ')})`, chunk);
    for (const row of rows as any[]) map.set(Number(row.id), row as PersonRow);
  }
  return map;
}

interface PersonNameIndex {
  /** 姓名在系统内唯一时才放这里（用于没有身份证的旧名单，避免张冠李戴） */
  byUniqueName: Map<string, PersonRow>;
  nameCounts: Map<string, number>;
}

/**
 * 无身份证的旧名单按姓名匹配。只查询文件里出现过的姓名，计数后仅对「唯一」的姓名取完整档案；
 * 同名多条时 nameCounts > 1，由判定逻辑要求补身份证号。
 */
async function loadNameIndex(names: string[]): Promise<PersonNameIndex> {
  const uniqueNames = [...new Set(names)];
  const nameCounts = new Map<string, number>();
  const oneIdByName = new Map<string, number>();
  for (let i = 0; i < uniqueNames.length; i += WRITE_CHUNK) {
    const chunk = uniqueNames.slice(i, i + WRITE_CHUNK);
    const rows = await query<{ id: number; name: string }>(
      `SELECT id, name FROM person WHERE name IN (${chunk.map(() => '?').join(', ')})`,
      chunk
    );
    for (const r of rows as any[]) {
      const n = String(r.name);
      nameCounts.set(n, (nameCounts.get(n) || 0) + 1);
      oneIdByName.set(n, Number(r.id));
    }
  }
  const ids: number[] = [];
  for (const [name, cnt] of nameCounts) {
    if (cnt === 1) ids.push(oneIdByName.get(name)!);
  }
  const byId = await loadPersonsByIds(ids);
  const byUniqueName = new Map<string, PersonRow>();
  for (const [name, cnt] of nameCounts) {
    if (cnt !== 1) continue;
    const p = byId.get(oneIdByName.get(name)!);
    if (p) byUniqueName.set(name, p);
  }
  return { byUniqueName, nameCounts };
}

interface PersonTagLink {
  linkId: number;
  tagId: number;
  status: string;
  expireDate: string | null;
}

/** 一次性载入 ACTIVE/PENDING 标签关联：预检判断「已存在 / 互斥」用，避免逐行查库 */
async function loadPersonTagLinks(): Promise<Map<number, PersonTagLink[]>> {
  const rows = await query<any>(
    "SELECT id, person_id, tag_id, status, expire_date FROM person_tag WHERE status IN ('ACTIVE','PENDING')"
  );
  const map = new Map<number, PersonTagLink[]>();
  for (const r of rows) {
    const pid = Number(r.person_id);
    if (!map.has(pid)) map.set(pid, []);
    map.get(pid)!.push({
      linkId: Number(r.id),
      tagId: Number(r.tag_id),
      status: String(r.status),
      expireDate: r.expire_date ?? null,
    });
  }
  return map;
}

interface JudgeContext {
  personsByCard: Map<string, PersonRow>;
  nameIndex: PersonNameIndex;
  gridMap: Map<string, number>;
  tagDict: Map<string, KgTagEntry>;
  tagById: Map<number, KgTagEntry>;
  tagLinks: Map<number, PersonTagLink[]>;
  /** 本文件里已经计划写入的 personId:tagId，防止同一人同一标签被相邻行重复写 */
  plannedTags: Set<string>;
  seenCards: Map<string, number>;
  seenPersons: Map<number, number>;
  defaultCode: string | null;
  applyMode: 'ACTIVE' | 'AUDIT';
  batchNo: string;
}

/**
 * 把一行里的「人员类别」解析成将要写入的标签。
 *
 * 与旧 /import-key-group 的差异：旧通道只打标签，本通道还要改字段，所以
 * 标签解析失败时整行按冲突处理，不让「字段改了、标签没打」这种半截结果静默落库。
 * 互斥策略也更保守：发现已有互斥标签时跳过本标签并说明原因，**不自动顶掉**已有标签
 * （自动替换会让撤销需要还原被停用的旧标签，且用户很难从预检里看出谁被摘了）。
 */
export function resolveRowTags(
  row: Record<string, any>,
  person: PersonRow,
  ctx: JudgeContext
): { adds: TagAdd[]; skips: TagSkip[]; error?: string } {
  const tagText = normText(row['人员类别']);
  let defs: KgTagEntry[] = [];
  if (tagText) {
    const { defs: found, unknown } = resolveTagEntries(tagText, ctx.tagDict);
    if (unknown.length) {
      return { adds: [], skips: [], error: `无法识别的人员类别：${unknown.join('、')}（可填标签名称或编码）` };
    }
    defs = found;
  } else if (ctx.defaultCode) {
    const d = ctx.tagDict.get(String(ctx.defaultCode).trim().toLowerCase());
    if (!d) return { adds: [], skips: [], error: `默认类别「${ctx.defaultCode}」不是有效的标签名称或编码` };
    defs = [d];
  }
  if (!defs.length) return { adds: [], skips: [] };

  const disabled = defs.find((d) => !d.enabled);
  if (disabled) {
    return { adds: [], skips: [], error: `标签「${disabled.name}」已停用，请先在人口标签中启用` };
  }

  // 同一批里同一互斥组只留优先级最高的一枚（并列保留先出现的）
  const winners: KgTagEntry[] = [];
  const bestByGroup = new Map<string, KgTagEntry>();
  for (const d of defs) {
    if (!d.exclusiveGroup) {
      winners.push(d);
      continue;
    }
    const cur = bestByGroup.get(d.exclusiveGroup);
    if (!cur) {
      bestByGroup.set(d.exclusiveGroup, d);
      winners.push(d);
    } else if (d.exclusivePriority < cur.exclusivePriority) {
      const at = winners.indexOf(cur);
      if (at >= 0) winners[at] = d;
      bestByGroup.set(d.exclusiveGroup, d);
    }
  }
  const winnerIds = new Set(winners.map((d) => d.id));
  const adds: TagAdd[] = [];
  const skips: TagSkip[] = [];
  for (const d of defs) {
    if (winnerIds.has(d.id)) continue;
    const win = d.exclusiveGroup ? bestByGroup.get(d.exclusiveGroup) : undefined;
    skips.push({ tagId: d.id, name: d.name, reason: `同一批里「${win?.name || '其它标签'}」优先，本条未打` });
  }

  const existing = ctx.tagLinks.get(person.id) || [];
  const active = existing.filter((l) => l.status === 'ACTIVE');
  const effectText = normText(row['生效日期']);
  const effectDate = /^\d{4}-\d{2}-\d{2}$/.test(effectText) ? effectText : null;
  const basis = normText(row['依据/备注']) || `重点人群名单导入（批次 ${ctx.batchNo}）`;

  for (const d of winners) {
    if (isPopulationTagCode(d.code) && !isActiveStatus(String(person.status))) {
      skips.push({ tagId: d.id, name: d.name, reason: '人员已迁出/死亡，人口归属标签按口径跳过' });
      continue;
    }
    if (existing.some((l) => l.tagId === d.id)) {
      skips.push({ tagId: d.id, name: d.name, reason: '人员已持有该标签' });
      continue;
    }
    const key = `${person.id}:${d.id}`;
    if (ctx.plannedTags.has(key)) {
      skips.push({ tagId: d.id, name: d.name, reason: '文件中已出现过同一人同一标签' });
      continue;
    }
    if (d.exclusiveGroup) {
      const peerTag = active
        .map((l) => ctx.tagById.get(l.tagId))
        .find((t) => t && t.exclusiveGroup === d.exclusiveGroup && t.id !== d.id);
      if (peerTag) {
        skips.push({ tagId: d.id, name: d.name, reason: `与已有标签「${peerTag.name}」互斥，未自动替换` });
        continue;
      }
    }
    ctx.plannedTags.add(key);
    adds.push({
      tagId: d.id,
      name: d.name,
      code: d.code,
      status: ctx.applyMode === 'AUDIT' && d.needAudit ? 'PENDING' : 'ACTIVE',
      effectDate,
      basis,
    });
  }
  return { adds, skips };
}

/**
 * 判定一行：身份校验 → 网格解析 → 逐字段比差异 → 重点人群标签。
 * 返回的 PlanRow 同时是预检明细与执行计划的来源（执行时不再读文件，
 * 上传的临时文件在预检结束就删了）。
 */
function judgeRow(row: Record<string, any>, rowNo: number, ctx: JudgeContext): PlanRow {
  const name = normText(row['姓名']);
  const cardText = normCard(row['身份证号']);
  const base: PlanRow = {
    rowNo,
    action: 'SKIPPED',
    name,
    idCard: cardText,
    raw: pickRaw(row),
    changes: [],
    ignored: [],
    target: {},
    before: {},
    tagAdds: [],
    tagSkips: [],
  };

  let person: PersonRow | undefined;
  let planCard = cardText;

  if (cardText) {
    const check = validateIdCard(cardText);
    if (!check.valid) {
      return { ...base, reason: `身份证号不合法：${check.message || '格式错误'}` };
    }
    const card = check.normalized || cardText;
    planCard = card;
    const firstRowNo = ctx.seenCards.get(card);
    if (firstRowNo) {
      // 同一份文件里出现两次同一人：后一条多半是复制粘贴残留，直接跳过，不猜哪条对
      return { ...base, idCard: card, reason: `文件中第 ${firstRowNo} 行已出现过同一身份证号` };
    }
    ctx.seenCards.set(card, rowNo);

    person = ctx.personsByCard.get(card);
    if (!person) {
      return { ...base, idCard: card, action: 'NEW', reason: '系统中没有此人，本通道不新增，请用「数据导入」' };
    }
  } else {
    // 无身份证只允许「纯打标签」：要改手机号/地址必须先能确认是谁
    const hasContact = UPDATABLE_FIELDS.some((f) => normText(row[f.column]));
    if (hasContact) {
      return { ...base, reason: '身份证号为空，无法更新联系信息；仅打标签的行可按唯一姓名匹配' };
    }
    if (!name) return { ...base, reason: '姓名和身份证号都为空' };
    if (!normText(row['人员类别']) && !ctx.defaultCode) {
      return { ...base, reason: '未填写人员类别，且未选择默认类别' };
    }
    const cnt = ctx.nameIndex.nameCounts.get(name) || 0;
    if (cnt !== 1) {
      return {
        ...base,
        reason: cnt ? `姓名「${name}」在系统中存在 ${cnt} 条同名记录，请补填身份证号` : `系统内未找到姓名「${name}」的人员`,
      };
    }
    person = ctx.nameIndex.byUniqueName.get(name);
    if (!person) return { ...base, reason: `系统内未找到姓名「${name}」的人员` };
    planCard = person.id_card || '';
  }

  const firstPersonRow = ctx.seenPersons.get(person.id);
  if (firstPersonRow) {
    return {
      ...base,
      idCard: planCard,
      personId: person.id,
      personNo: person.person_no,
      reason: `文件中第 ${firstPersonRow} 行已出现过同一人员`,
    };
  }
  ctx.seenPersons.set(person.id, rowNo);

  // ===== 身份字段：只校验，永不更新 =====
  if (name && name !== normText(person.name)) {
    return {
      ...base,
      idCard: planCard,
      action: 'CONFLICT',
      personId: person.id,
      personNo: person.person_no,
      reason: `姓名不一致：表中「${name}」/ 库中「${person.name}」`,
    };
  }
  const genderText = normText(row['性别']);
  if (genderText) {
    const gender = GENDER_BY_TEXT[genderText.toUpperCase()] || GENDER_BY_TEXT[genderText];
    if (!gender) {
      return {
        ...base,
        idCard: planCard,
        action: 'CONFLICT',
        personId: person.id,
        personNo: person.person_no,
        reason: `性别无法识别：「${genderText}」`,
      };
    }
    if (gender !== person.gender) {
      return {
        ...base,
        idCard: planCard,
        action: 'CONFLICT',
        personId: person.id,
        personNo: person.person_no,
        reason: `性别不一致：表中「${genderText}」/ 库中「${person.gender === 'MALE' ? '男' : '女'}」`,
      };
    }
  }
  const birthText = formatDate(row['出生日期']) || normText(row['出生日期']);
  if (birthText && birthText !== formatDate(person.birth_date)) {
    return {
      ...base,
      idCard: planCard,
      action: 'CONFLICT',
      personId: person.id,
      personNo: person.person_no,
      reason: `出生日期不一致：表中「${birthText}」/ 库中「${formatDate(person.birth_date) || '空'}」`,
    };
  }

  // ===== 网格编号先解析：解析不到就没法判断其余字段该不该写 =====
  const gridText = normText(row['网格编号']);
  let targetGridId: number | null = null;
  if (gridText) {
    const found = ctx.gridMap.get(gridText);
    if (found == null) {
      return {
        ...base,
        idCard: planCard,
        action: 'CONFLICT',
        personId: person.id,
        personNo: person.person_no,
        reason: `网格编号「${gridText}」在系统中不存在`,
      };
    }
    targetGridId = found;
  }

  const plan: PlanRow = {
    ...base,
    name: name || person.name,
    action: 'SAME',
    idCard: planCard,
    personId: person.id,
    personNo: person.person_no,
    rowVersion: person.row_version,
  };

  // ===== 可更新字段：空单元格 = 本次没核对，不改 =====
  for (const def of UPDATABLE_FIELDS) {
    let text = normText(row[def.column]);
    if (!text) continue;

    if (def.field === 'grid_id') {
      if (targetGridId == null || targetGridId === person.grid_id) continue;
      plan.changes.push({
        field: def.field,
        label: def.label,
        oldValue: person.grid_no || '（空）',
        newValue: text,
      });
      plan.target[def.field] = { raw: targetGridId, text };
      plan.before[def.field] = { raw: person.grid_id, text: person.grid_no ?? '' };
      continue;
    }

    // 有归一化规则的列（入伍/退伍时间）：先把表里的写法统一成入库口径再比对
    if (def.normalize) {
      const normalized = def.normalize(text);
      if ('skip' in normalized) continue;
      if ('error' in normalized) {
        return { ...plan, action: 'CONFLICT', changes: [], tagAdds: [], tagSkips: [], reason: normalized.error };
      }
      text = normalized.value;
    }

    const oldText = normText((person as any)[def.field]);
    if (text === oldText) continue;
    plan.changes.push({ field: def.field, label: def.label, oldValue: oldText || '（空）', newValue: text });
    plan.target[def.field] = { raw: text, text };
    plan.before[def.field] = { raw: (person as any)[def.field] ?? null, text: oldText };
  }

  // 同一次更新里两个时间都要改（或其中一个在库、一个在表）时，校验先后顺序
  const enlistAfter = normText(plan.target.enlist_date?.raw ?? person.enlist_date);
  const dischargeAfter = normText(plan.target.discharge_date?.raw ?? person.discharge_date);
  if (enlistAfter && dischargeAfter && enlistAfter > dischargeAfter) {
    return {
      ...plan,
      action: 'CONFLICT',
      changes: [],
      tagAdds: [],
      tagSkips: [],
      reason: `入伍时间 ${enlistAfter} 晚于退伍时间 ${dischargeAfter}`,
    };
  }

  // ===== 只报差异的字段：让用户知道「这几列我看到了，但请到对应模块改」 =====
  for (const def of REPORT_ONLY_FIELDS) {
    const text = normText(row[def.column]);
    if (!text) continue;
    if (def.field === 'family_id') {
      const oldText = normText(person.family_no);
      if (text !== oldText) {
        plan.ignored.push({ field: def.field, label: def.label, oldValue: oldText || '（空）', newValue: text });
      }
    } else if (def.field === 'relation') {
      const oldCode = person.relation || '';
      const newCode = normalizeRelation(text);
      if (oldCode && oldCode !== newCode) {
        plan.ignored.push({ field: def.field, label: def.label, oldValue: oldCode, newValue: text });
      }
    } else if (def.field === 'status') {
      const code = STATUS_CODE_BY_LABEL.get(text);
      if (code && code !== person.status) {
        plan.ignored.push({
          field: def.field,
          label: def.label,
          oldValue: STATUS_LABELS[person.status] || person.status,
          newValue: text,
        });
      }
    }
  }

  // ===== 重点人群标签 =====
  const tagRes = resolveRowTags(row, person, ctx);
  if (tagRes.error) {
    return { ...plan, action: 'CONFLICT', changes: [], tagAdds: [], tagSkips: [], reason: tagRes.error };
  }
  plan.tagAdds = tagRes.adds;
  plan.tagSkips = tagRes.skips;

  if (plan.changes.length || plan.tagAdds.length) plan.action = 'UPDATE';
  return plan;
}

/** 把计划行裁成接口返回的形状（不回传 target/before，前端用不上，白占带宽） */
function toPreviewRow(plan: PlanRow) {
  return {
    rowNo: plan.rowNo,
    personId: plan.personId ?? null,
    personNo: plan.personNo ?? '',
    name: plan.name,
    idCard: plan.idCard,
    reason: plan.reason ?? '',
    changes: plan.changes,
    ignored: plan.ignored,
    tagAdds: plan.tagAdds ?? [],
    tagSkips: plan.tagSkips ?? [],
  };
}

// ===== 批次锁 =====

/**
 * 占用批次锁。执行与撤销都是「读计划 → 逐行写 → 改状态」的复合动作，
 * 两个请求同时进来会各读到 PREVIEW，把 row_version 加两次、变更记录写两份，
 * 而撤销只能还原一次。用主键唯一性做互斥：插得进去的持锁，撞键的退出。
 */
async function acquireLock(batchId: number): Promise<string> {
  const token = randomBytes(12).toString('hex');
  const existed = await queryOne<any>('SELECT lock_token, acquired_at FROM excel_update_lock WHERE batch_id = ?', [
    batchId,
  ]);
  if (existed) {
    const age = Date.now() - new Date(existed.acquired_at).getTime();
    if (age < LOCK_TTL_MS) {
      throw new AppError('该批次正在被其它请求处理，请稍后再试', 409, 'BATCH_LOCKED');
    }
    // 遗留锁（进程崩溃时 finally 不会执行）：按 acquired_at 判定后抢占
    await execute('DELETE FROM excel_update_lock WHERE batch_id = ? AND lock_token = ?', [batchId, existed.lock_token]);
  }
  await execute('INSERT INTO excel_update_lock (batch_id, lock_token) VALUES (?, ?)', [batchId, token]);
  return token;
}

async function releaseLock(batchId: number, token: string): Promise<void> {
  await execute('DELETE FROM excel_update_lock WHERE batch_id = ? AND lock_token = ?', [batchId, token]);
}

// ===== 预检 =====

// 单行写法与同目录其它路由保持一致，test/importUpdate.test.ts 按行切分路由体
router.post(
  '/import-update/preview',
  requirePermission('excel:import'),
  upload.single('file'),
  async (req: Request, res: Response) => {
    if (!req.file) return fail(res, '请上传 Excel 文件');
    const form = z
      .object({
        batchNo: z.string().optional(),
        defaultCode: z.string().nullable().optional(),
        applyMode: z.enum(['ACTIVE', 'AUDIT']).default('ACTIVE'),
      })
      .parse({
        batchNo: req.body.batchNo,
        defaultCode: req.body.defaultCode || null,
        applyMode: req.body.applyMode || 'ACTIVE',
      });
    const batchNo = form.batchNo || `UPD${Date.now()}`;
    const defaultCode = (form.defaultCode || '').trim() || null;

    const existed = await queryOne<any>('SELECT id FROM excel_update_batch WHERE batch_no = ?', [batchNo]);
    if (existed) throw new AppError('该批次已预检过，请勿重复上传', 409, 'DUPLICATE_BATCH');

    let rows: Record<string, any>[];
    try {
      rows = await readRowsByColumns(req.file.path, UPDATE_IMPORT_COLUMNS, UPDATE_REQUIRED_COLUMNS, {
        // 合并导入要兼容 5 列旧名单 / 9 列旧更新 / 13 列新模板：两列（姓名、身份证号）对得上就按表头读
        minHeaderMatches: 2,
        // 5 列旧名单缺「性别/手机号」等列；严格模式让缺列按空处理，避免按位置读到「人员类别」
        strictHeader: true,
        // 业务原表表头与模板同义不同字：兼容「退役时间」等写法，避免新列整列读空
        headerAliases: {
          入伍时间: ['入伍日期', '入伍年月'],
          退伍时间: ['退役时间', '退伍年月'],
          系统内身份类别: ['优抚类别', '优抚身份类别', '优抚对象类别'],
        },
      });
    } catch (err) {
      safeUnlink(req.file.path);
      throw err;
    }
    // 预检计划已把每行的目标值算进 plan_json，临时文件不再需要
    safeUnlink(req.file.path);

    const gridRows = await query<any>('SELECT grid_no, id FROM grid');
    const gridMap = new Map<string, number>(gridRows.map((g: any) => [String(g.grid_no), Number(g.id)]));

    // 先把文件里的身份证号归一化去重，再一次性载入库中对应的人
    const cards: string[] = [];
    const seen = new Set<string>();
    const nameOnlyNames: string[] = [];
    for (const row of rows) {
      const cardText = normCard(row['身份证号']);
      if (!cardText) {
        const n = normText(row['姓名']);
        if (n) nameOnlyNames.push(n);
        continue;
      }
      const check = validateIdCard(cardText);
      if (!check.valid) continue;
      const card = check.normalized || cardText;
      if (seen.has(card)) continue;
      seen.add(card);
      cards.push(card);
    }
    const personsByCard = await loadPersonsByCards(cards);
    const nameIndex = await loadNameIndex(nameOnlyNames);

    // 标签词典与现有标签关联一次性载入：预检不逐行查库
    const tagDict = await loadKeyGroupTagDict();
    if (defaultCode && !tagDict.get(defaultCode.toLowerCase())) {
      throw new AppError(`默认类别「${defaultCode}」不是有效的标签名称或编码`, 400, 'INVALID_DEFAULT_CATEGORY');
    }
    const tagById = new Map<number, KgTagEntry>([...tagDict.values()].map((d) => [d.id, d]));
    const tagLinks = await loadPersonTagLinks();

    const seenCards = new Map<string, number>();
    const seenPersons = new Map<number, number>();
    const ctx: JudgeContext = {
      personsByCard,
      nameIndex,
      gridMap,
      tagDict,
      tagById,
      tagLinks,
      plannedTags: new Set<string>(),
      seenCards,
      seenPersons,
      defaultCode,
      applyMode: form.applyMode,
      batchNo,
    };
    const plan: PlanRow[] = rows.map((row, i) => judgeRow(row, i + 2, ctx));

    const counts = {
      update: plan.filter((p) => p.action === 'UPDATE').length,
      same: plan.filter((p) => p.action === 'SAME').length,
      conflict: plan.filter((p) => p.action === 'CONFLICT').length,
      skipped: plan.filter((p) => p.action === 'SKIPPED').length,
      newPerson: plan.filter((p) => p.action === 'NEW').length,
      tagAdd: plan.reduce((n, p) => n + p.tagAdds.length, 0),
      tagSkip: plan.reduce((n, p) => n + p.tagSkips.length, 0),
      tagRows: plan.filter((p) => p.tagAdds.length > 0).length,
    };

    const result = await execute(
      `INSERT INTO excel_update_batch
         (batch_no, file_name, total_rows, update_count, same_count, conflict_count, skipped_count, new_count,
          tag_added_count, plan_json, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PREVIEW', ?)`,
      [
        batchNo,
        req.file.originalname,
        plan.length,
        counts.update,
        counts.same,
        counts.conflict,
        counts.skipped,
        counts.newPerson,
        counts.tagAdd,
        JSON.stringify(plan),
        req.user!.id,
      ]
    );

    const pick = (action: Action) => plan.filter((p) => p.action === action).map(toPreviewRow);

    return ok(
      res,
      {
        batchId: result.insertId,
        batchNo,
        fileName: req.file.originalname,
        total: plan.length,
        counts,
        defaultCode,
        applyMode: form.applyMode,
        updateRows: pick('UPDATE').slice(0, PREVIEW_PAGE_SIZE),
        conflictRows: pick('CONFLICT').slice(0, PREVIEW_PAGE_SIZE),
        skippedRows: pick('SKIPPED').slice(0, PREVIEW_PAGE_SIZE),
        newPersonRows: pick('NEW').slice(0, PREVIEW_PAGE_SIZE),
        truncated: {
          update: counts.update > PREVIEW_PAGE_SIZE,
          conflict: counts.conflict > PREVIEW_PAGE_SIZE,
          skipped: counts.skipped > PREVIEW_PAGE_SIZE,
          newPerson: counts.newPerson > PREVIEW_PAGE_SIZE,
        },
      },
      `预检完成：可更新 ${counts.update} 条，与库一致 ${counts.same} 条，冲突 ${counts.conflict} 条，跳过 ${counts.skipped} 条，未在系统中 ${counts.newPerson} 条；标签：将新增 ${counts.tagAdd} 条，跳过 ${counts.tagSkip} 条`
    );
  }
);

// ===== 执行 =====

const applySchema = z.object({
  batchId: z.number().int().positive(),
  /** 可更新字段；可以为空（只打标签的批次） */
  fields: z.array(z.string()).default([]),
  /** 是否执行本批次的重点人群标签（默认执行；用户可取消勾选只更新字段） */
  applyTags: z.boolean().default(true),
  reason: z.string().max(200).optional(),
});

router.post('/import-update/apply', requirePermission('excel:import'), async (req: Request, res: Response) => {
  const body = applySchema.parse(req.body);
  const invalid = body.fields.filter((f) => !FIELD_BY_NAME.has(f));
  if (invalid.length) {
    throw new AppError(`以下字段不允许通过导入更新：${invalid.join('、')}`, 400, 'FIELD_NOT_UPDATABLE');
  }
  const fields = Array.from(new Set(body.fields));
  const userId = req.user!.id;
  if (!fields.length && !body.applyTags) {
    throw new AppError('至少要选择要更新的字段，或勾选执行重点人群标签', 400, 'NOTHING_TO_APPLY');
  }
  // 先在锁外做一次轻量校验：这类「没东西可执行」的错误不能把 PREVIEW 批次打成 FAILED
  const preBatch = await queryOne<any>('SELECT id, status, plan_json FROM excel_update_batch WHERE id = ?', [
    body.batchId,
  ]);
  if (!preBatch) throw new AppError('批次不存在', 404, 'BATCH_NOT_FOUND');
  if (preBatch.status !== 'PREVIEW') {
    throw new AppError(`批次状态为「${preBatch.status}」，只有「待执行」的批次可以执行`, 409, 'BATCH_NOT_PREVIEW');
  }
  const prePlan: PlanRow[] = JSON.parse(preBatch.plan_json || '[]');
  if (!fields.length && body.applyTags && !prePlan.some((p) => (p.tagAdds?.length ?? 0) > 0)) {
    throw new AppError('本批次没有可执行的标签，请至少选择一个要更新的字段', 400, 'NOTHING_TO_APPLY');
  }

  const token = await acquireLock(body.batchId);
  try {
    const batch = await queryOne<any>('SELECT * FROM excel_update_batch WHERE id = ?', [body.batchId]);
    if (!batch) throw new AppError('批次不存在', 404, 'BATCH_NOT_FOUND');
    if (batch.status !== 'PREVIEW') {
      throw new AppError(`批次状态为「${batch.status}」，只有「待执行」的批次可以执行`, 409, 'BATCH_NOT_PREVIEW');
    }

    const plan: PlanRow[] = JSON.parse(batch.plan_json || '[]');
    const targets = plan.filter((p) => p.action === 'UPDATE' && p.personId && p.rowVersion != null);
    if (!fields.length && body.applyTags && !targets.some((p) => (p.tagAdds?.length ?? 0) > 0)) {
      throw new AppError('本批次没有可执行的标签，请至少选择一个要更新的字段', 400, 'NOTHING_TO_APPLY');
    }
    const reasonText = `批量更新导入 ${batch.batch_no}${body.reason ? `：${body.reason}` : ''}`;
    // 执行时重新读标签定义：预检之后标签可能被停用/删除，不能只信 plan_json
    const tagDict = await loadKeyGroupTagDict();
    const tagById = new Map<number, KgTagEntry>([...tagDict.values()].map((d) => [d.id, d]));

    const result = await withTransaction(async (conn) => {
      let updated = 0;
      let tagged = 0;
      let tagSkipped = 0;
      let lockSkipped = 0;
      const failed: { personId: number; name: string; reason: string }[] = [];

      for (const row of targets) {
        // 只写「本次勾选的字段」里确实有差异的那些列
        const writeFields = row.changes.map((c) => c.field).filter((f) => fields.includes(f));
        const tagTargets = body.applyTags ? row.tagAdds || [] : [];
        if (!writeFields.length && !tagTargets.length) continue;
        // targets 已过滤掉缺 personId/rowVersion 的行，这里取断言后的值给驱动
        const personId = row.personId as number;
        const rowVersion = row.rowVersion as number;

        // 预检之后标签状态可能被人改过：执行前按当前 ACTIVE/PENDING 关联再判一次
        const writableTags: TagAdd[] = [];
        let links: { id: number; tag_id: number; status: string }[] = [];
        if (tagTargets.length) {
          const [linkRows] = (await conn.query(
            "SELECT id, tag_id, status FROM person_tag WHERE person_id = ? AND status IN ('ACTIVE','PENDING')",
            [personId]
          )) as any[];
          links = (linkRows || []) as { id: number; tag_id: number; status: string }[];
          for (const t of tagTargets) {
            const def = tagById.get(Number(t.tagId));
            if (!def || !def.enabled) {
              tagSkipped++;
              continue;
            }
            if (links.some((l) => Number(l.tag_id) === Number(t.tagId))) {
              tagSkipped++;
              continue;
            }
            if (def.exclusiveGroup) {
              const peer = links
                .filter((l) => l.status === 'ACTIVE' && Number(l.tag_id) !== Number(t.tagId))
                .map((l) => tagById.get(Number(l.tag_id)))
                .find((d) => d && d.exclusiveGroup === def.exclusiveGroup);
              if (peer) {
                tagSkipped++;
                continue;
              }
            }
            writableTags.push(t);
          }
        }
        if (!writeFields.length && !writableTags.length) continue;

        const sets: string[] = [];
        const setParams: any[] = [];
        const beforeJson: Record<string, FieldValue> = {};
        const afterJson: Record<string, FieldValue> = {};
        for (const field of writeFields) {
          // 列名只能来自常量表：请求里的字符串绝不直接拼进 SQL
          const def = FIELD_BY_NAME.get(field)!;
          sets.push(`${def.dbColumn} = ?`);
          setParams.push(row.target[field].raw);
          beforeJson[field] = row.before[field];
          afterJson[field] = row.target[field];
        }

        const setClause = [...sets, 'row_version = row_version + 1', 'updated_by = ?', 'updated_at = NOW()'].join(', ');
        const [r] = await conn.execute(
          `UPDATE person SET ${setClause} WHERE id = ? AND row_version = ?`,
          [...setParams, userId, personId, rowVersion]
        );
        if (((r as any).affectedRows ?? 0) === 0) {
          // 预检之后有人手工改过这条：不覆盖，交给人工复核
          lockSkipped++;
          continue;
        }

        for (const field of writeFields) {
          await conn.execute(
            `INSERT INTO person_change_log (person_id, field_name, old_value, new_value, change_type, reason, operator_id)
             VALUES (?, ?, ?, ?, 'UPDATE', ?, ?)`,
            [personId, field, row.before[field].text, row.target[field].text, reasonText, userId]
          );
        }

        const tagBackup: { linkId: number; tagId: number; name: string; status: string }[] = [];
        for (const t of writableTags) {
          const [ins] = (await conn.execute(
            `INSERT INTO person_tag (person_id, tag_id, effect_date, status, basis, created_by)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [personId, t.tagId, t.effectDate, t.status, t.basis, userId]
          )) as any[];
          const linkId = Number((ins as any)?.insertId ?? 0);
          links.push({ id: linkId, tag_id: t.tagId, status: t.status });
          tagBackup.push({ linkId, tagId: t.tagId, name: t.name, status: t.status });
          await conn.execute(
            `INSERT INTO tag_change_log (object_type, object_id, tag_id, action, operator_id, remark)
             VALUES ('PERSON', ?, ?, 'ADD', ?, ?)`,
            [personId, t.tagId, userId, reasonText]
          );
          tagged++;
        }
        if (tagBackup.length) {
          await conn.execute(
            `INSERT INTO person_change_log (person_id, field_name, new_value, change_type, reason, operator_id)
             VALUES (?, 'tags', ?, 'TAG', ?, ?)`,
            [personId, tagBackup.map((t) => t.name).join('、').slice(0, 200), `${reasonText}：添加标签`, userId]
          );
        }

        await conn.execute(
          `INSERT INTO excel_update_backup (batch_id, person_id, row_no, fields_json, before_json, after_json, tags_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            body.batchId,
            personId,
            row.rowNo,
            JSON.stringify(writeFields),
            JSON.stringify(beforeJson),
            JSON.stringify(afterJson),
            JSON.stringify(tagBackup),
          ]
        );
        updated++;
      }

      await conn.execute(
        `UPDATE excel_update_batch SET status = 'APPLIED', updated_count = ?, lock_skipped = ?, fields_json = ?, tag_added_count = ?, applied_at = NOW() WHERE id = ?`,
        [updated, lockSkipped, JSON.stringify(fields), tagged, body.batchId]
      );
      return { updated, tagged, tagSkipped, lockSkipped, failed };
    });

    await writeAudit({
      userId,
      username: req.user!.username,
      action: 'excel:import-update',
      request: {
        batchNo: batch.batch_no,
        batchId: body.batchId,
        fields,
        applyTags: body.applyTags,
        updated: result.updated,
        tagged: result.tagged,
        tagSkipped: result.tagSkipped,
        lockSkipped: result.lockSkipped,
      },
      ip: req.ip,
    });

    return ok(
      res,
      { batchId: body.batchId, ...result },
      `已更新 ${result.updated} 条${result.tagged ? `（新增标签 ${result.tagged} 条）` : ''}${result.tagSkipped ? `，${result.tagSkipped} 条标签按当前状态跳过` : ''}${result.lockSkipped ? `，${result.lockSkipped} 条因预检后已被修改而跳过` : ''}`
    );
  } catch (err) {
    // 整批回滚后把状态标成 FAILED，避免它一直挂在「待执行」让人重复点
    await execute(`UPDATE excel_update_batch SET status = 'FAILED' WHERE id = ? AND status = 'PREVIEW'`, [
      body.batchId,
    ]).catch(() => undefined);
    throw err;
  } finally {
    await releaseLock(body.batchId, token).catch(() => undefined);
  }
});

// ===== 撤销 =====

router.post('/import-update/:id/undo', requirePermission('excel:import'), async (req: Request, res: Response) => {
  const batchId = Number(req.params.id);
  if (!Number.isInteger(batchId) || batchId <= 0) throw new AppError('批次编号不合法', 400, 'INVALID_BATCH_ID');
  const userId = req.user!.id;

  const token = await acquireLock(batchId);
  try {
    const batch = await queryOne<any>('SELECT * FROM excel_update_batch WHERE id = ?', [batchId]);
    if (!batch) throw new AppError('批次不存在', 404, 'BATCH_NOT_FOUND');
    if (batch.status !== 'APPLIED') {
      throw new AppError(`批次状态为「${batch.status}」，只有已执行的批次可以撤销`, 409, 'BATCH_NOT_APPLIED');
    }
    const appliedAt = batch.applied_at ? new Date(batch.applied_at).getTime() : 0;
    if (!appliedAt || Date.now() - appliedAt > UNDO_WINDOW_DAYS * 24 * 3600 * 1000) {
      throw new AppError(`只允许撤销 ${UNDO_WINDOW_DAYS} 天内执行的批次`, 409, 'UNDO_WINDOW_EXPIRED');
    }

    const backups = await query<any>('SELECT * FROM excel_update_backup WHERE batch_id = ? ORDER BY id', [batchId]);
    const reasonText = `撤销批量更新导入 ${batch.batch_no}`;

    const result = await withTransaction(async (conn) => {
      let restored = 0;
      let skipped = 0;
      let tagsRemoved = 0;
      for (const bk of backups) {
        const fields: string[] = JSON.parse(bk.fields_json || '[]');
        const before = JSON.parse(bk.before_json || '{}') as Record<string, FieldValue>;
        const after = JSON.parse(bk.after_json || '{}') as Record<string, FieldValue>;
        const tagBackup = JSON.parse(bk.tags_json || '[]') as {
          linkId: number;
          tagId: number;
          name: string;
          status: string;
        }[];
        let touched = false;

        for (const field of fields) {
          // 白名单外的字段一律不碰（plan/backup 是历史数据，可能来自旧版本或被人改过）
          const def = FIELD_BY_NAME.get(field);
          if (!def || !before[field] || !after[field]) continue;
          const [r] = await conn.execute(
            `UPDATE person SET ${def.dbColumn} = ?, row_version = row_version + 1, updated_by = ?, updated_at = NOW()
              WHERE id = ? AND ${def.dbColumn} IS ?`,
            [before[field].raw, userId, bk.person_id, after[field].raw]
          );
          // 这一格在撤销前又被改过：跳过不动，不覆盖别人的修改
          if (((r as any).affectedRows ?? 0) === 0) continue;
          await conn.execute(
            `INSERT INTO person_change_log (person_id, field_name, old_value, new_value, change_type, reason, operator_id)
             VALUES (?, ?, ?, ?, 'UPDATE', ?, ?)`,
            [bk.person_id, field, after[field].text, before[field].text, reasonText, userId]
          );
          touched = true;
        }

        // 标签：只停用「本批次插入、且现在仍是当时那个状态」的关联。
        // 期间被审核通过（PENDING→ACTIVE）或被手工改过的标签跳过，不覆盖后续操作。
        const removedNames: string[] = [];
        for (const t of tagBackup) {
          if (!t.linkId) continue;
          const [r] = await conn.execute(
            `UPDATE person_tag SET status = 'INACTIVE', expire_date = CURDATE()
              WHERE id = ? AND person_id = ? AND status = ?`,
            [t.linkId, bk.person_id, t.status]
          );
          if (((r as any).affectedRows ?? 0) === 0) continue;
          await conn.execute(
            `INSERT INTO tag_change_log (object_type, object_id, tag_id, action, operator_id, remark)
             VALUES ('PERSON', ?, ?, 'REMOVE', ?, ?)`,
            [bk.person_id, t.tagId, userId, reasonText]
          );
          removedNames.push(t.name);
          tagsRemoved++;
          touched = true;
        }
        if (removedNames.length) {
          await conn.execute(
            `UPDATE person SET row_version = row_version + 1, updated_by = ?, updated_at = NOW() WHERE id = ?`,
            [userId, bk.person_id]
          );
          await conn.execute(
            `INSERT INTO person_change_log (person_id, field_name, new_value, change_type, reason, operator_id)
             VALUES (?, 'tags', ?, 'TAG', ?, ?)`,
            [bk.person_id, removedNames.join('、').slice(0, 200), `${reasonText}：移除标签`, userId]
          );
        }

        if (touched) restored++;
        else skipped++;
      }

      await conn.execute(`UPDATE excel_update_batch SET status = 'UNDONE', undone_at = NOW() WHERE id = ?`, [batchId]);
      return { restored, skipped, tagsRemoved };
    });

    await writeAudit({
      userId,
      username: req.user!.username,
      action: 'excel:import-update:undo',
      request: {
        batchNo: batch.batch_no,
        batchId,
        restored: result.restored,
        skipped: result.skipped,
        tagsRemoved: result.tagsRemoved,
      },
      ip: req.ip,
    });

    return ok(
      res,
      { batchId, ...result },
      `已还原 ${result.restored} 条${result.tagsRemoved ? `（移除标签 ${result.tagsRemoved} 条）` : ''}${result.skipped ? `，${result.skipped} 条因之后被改过而跳过` : ''}`
    );
  } finally {
    await releaseLock(batchId, token).catch(() => undefined);
  }
});

// ===== 导出预检结果 =====
//
// 现场反馈（用户原话）：「有冲突，跳过，未在系统中提供 excel 图表供我下载重新导入」。
// 冲突行的信息只在网页上，几十上百条根本没法照着网页手改再上传。
// 这里把预检结果原样导成 Excel：用户填过的值 + 「行号 / 判定 / 原因」三列附注，
// 改完直接整份重新上传——附注三列不在更新列集里，读表时会被忽略。

const ACTION_LABELS: Record<Action, string> = {
  UPDATE: '可更新',
  SAME: '与库一致',
  CONFLICT: '冲突（未更新）',
  SKIPPED: '跳过（未更新）',
  NEW: '未在系统中',
};

/** 取这一行的原始值；升级后才有 raw，老批次退回用落库计划里的值 */
function rawOf(p: PlanRow): Record<string, string> {
  if (p.raw) return p.raw;
  const out: Record<string, string> = { 姓名: p.name, 身份证号: p.idCard };
  for (const def of UPDATABLE_FIELDS) {
    out[def.column] = p.target[def.field]?.text ?? p.before[def.field]?.text ?? '';
  }
  return out;
}

/**
 * 预检结果的导出工作簿（纯构造，不碰 res / 不查库）。
 *
 * 第一张表就是「用户填过的表 + 行号/判定/原因三列附注」——附注列不在更新列集里，
 * 所以导出的文件可以直接整份重新上传。单测拿它做「导出能被自己读回」的往返验证。
 */
export function buildUpdatePreviewWorkbook(plan: PlanRow[]): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('预检结果');
  ws.columns = [
    { header: '行号', key: '行号', width: 8 },
    { header: '判定', key: '判定', width: 14 },
    { header: '原因', key: '原因', width: 46 },
    ...UPDATE_IMPORT_COLUMNS.map((c) => ({ header: c, key: c, width: c.includes('地址') ? 26 : 16 })),
  ];
  for (const p of plan) {
    const raw = rawOf(p);
    ws.addRow({
      行号: p.rowNo,
      判定: ACTION_LABELS[p.action] ?? p.action,
      原因: p.reason ?? '',
      ...Object.fromEntries(UPDATE_IMPORT_COLUMNS.map((c) => [c, raw[c] ?? ''])),
    });
  }
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  // 身份证号必须是文本，否则 Excel 会按科学计数法显示、再上传就废了
  ws.getColumn('身份证号').numFmt = '@';

  // 第二张表：改这份文件时要知道的几条（读表只认有数据的第一张，不影响回传）
  const help = wb.addWorksheet('怎么用');
  help.columns = [
    { header: '这一列', key: 'a', width: 24 },
    { header: '说明', key: 'b', width: 76 },
  ];
  [
    ['行号 / 判定 / 原因', '本系统加的附注，重新上传时自动忽略，不用删。'],
    ['字段更新', `只有 ${UPDATABLE_FIELDS.map((f) => f.label).join('、')} 能从「更新导入」写进档案。`],
    ['人员类别', '填标签名称、编码或常见别名，多个用逗号分隔；空则按上传页面的「默认类别」处理，没有默认类别就不打标签。'],
    ['依据/备注 / 生效日期', '写入标签关联；生效日期格式 YYYY-MM-DD，留空则不设。'],
    ['空单元格', '留空表示「这项没核对」，不会把库里已有的值清空。'],
    ['判定 = 冲突 / 跳过', '按「原因」改对后，整份文件重新上传预检即可。'],
    ['判定 = 未在系统中', '这批人库里还没有，请走「数据导入」新增，本通道只更新不新增。'],
  ].forEach(([a, b]) => help.addRow({ a, b }));
  help.getRow(1).font = { bold: true };
  return wb;
}

router.get(
  '/import-update/batches/:id/export',
  requirePermission('excel:import'),
  async (req: Request, res: Response) => {
    const batchId = Number(req.params.id);
    if (!Number.isInteger(batchId) || batchId <= 0) {
      throw new AppError('批次编号不合法', 400, 'VALIDATION_ERROR');
    }
    const batch = await queryOne<any>('SELECT batch_no, plan_json FROM excel_update_batch WHERE id = ?', [batchId]);
    if (!batch) throw new AppError('批次不存在', 404, 'NOT_FOUND');

    let plan: PlanRow[] = [];
    try {
      plan = JSON.parse(batch.plan_json || '[]');
    } catch {
      plan = [];
    }

    const wb = buildUpdatePreviewWorkbook(plan);

    await writeAudit({
      userId: req.user!.id,
      username: req.user!.username,
      action: 'excel:import-update:export',
      request: { batchId, rows: plan.length },
      result: 'SUCCESS',
      ip: req.ip,
    });

    const buf = await wb.xlsx.writeBuffer();
    const fileName = `预检结果_${batch.batch_no}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="update_preview_${batch.batch_no}.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`
    );
    res.send(Buffer.from(buf));
  }
);

// ===== 批次列表 =====

router.get('/import-update/batches', requirePermission('excel:import'), async (req: Request, res: Response) => {
  const q = z
    .object({
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(20),
    })
    .parse(req.query);

  const totalRow = await queryOne<any>('SELECT COUNT(*) AS cnt FROM excel_update_batch');
  const rows = await query<any>(
    `SELECT b.*, u.real_name AS operator_name
       FROM excel_update_batch b
       LEFT JOIN sys_user u ON u.id = b.created_by
      ORDER BY b.created_at DESC
      LIMIT ? OFFSET ?`,
    [q.pageSize, (q.page - 1) * q.pageSize]
  );

  const list = rows.map((r: any) => ({
    id: r.id,
    batchNo: r.batch_no,
    fileName: r.file_name,
    totalRows: r.total_rows,
    updateCount: r.update_count,
    sameCount: r.same_count,
    conflictCount: r.conflict_count,
    skippedCount: r.skipped_count,
    newCount: r.new_count,
    updatedCount: r.updated_count,
    tagAddedCount: r.tag_added_count ?? 0,
    lockSkipped: r.lock_skipped,
    status: r.status,
    createdAt: r.created_at,
    appliedAt: r.applied_at,
    undoneAt: r.undone_at,
    operatorName: r.operator_name,
  }));

  const result: PageResult<any> = { list, total: Number(totalRow?.cnt || 0), page: q.page, pageSize: q.pageSize };
  return okPage(res, result);
});

export default router;
