/**
 * 优抚对象「系统内身份类别」口径（V036）。
 *
 * 取值来自区退役军人事务局《退役军人和其他优抚对象信息核对统计表》的「优抚类别」列：
 * 源表里写的是带序号的中文（如「1.残疾军人」「13.60周岁以上农村籍退役士兵」），
 * 入库统一存字典码（sys_dict.dict_type='preferential_identity'），导出与界面展示再翻回中文。
 *
 * 同一份口径同时服务于三处，避免「导入认得出、导出翻不回」：
 * - 导入预检：源表中文（可带序号）→ 字典码；「无」视为未填
 * - 导出：字典码 → 中文
 * - 统计/展示：字典码 → 中文
 */

/** 字典码与标准中文名（顺序即字典 sort） */
export const PREFERENTIAL_IDENTITIES: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'DISABLED', label: '残疾军人' },
  { code: 'MARTYR_FAMILY', label: '烈士遗属' },
  { code: 'MARTYR_DUTY_FAMILY', label: '因公牺牲军人遗属' },
  { code: 'MARTYR_ILLNESS_FAMILY', label: '病故军人遗属' },
  { code: 'DEMOBILIZED', label: '在乡复员人员' },
  { code: 'RETURNED_SICK', label: '带病回乡军人' },
  { code: 'COMBAT_PARTICIPANT', label: '参战退役人员' },
  { code: 'RURAL_VETERAN_60', label: '60周岁以上农村籍退役士兵' },
  { code: 'MARTYR_CHILD', label: '部分老年烈士子女' },
];

const LABEL_TO_CODE = new Map<string, string>(PREFERENTIAL_IDENTITIES.map((i) => [i.label, i.code]));
const CODE_TO_LABEL = new Map<string, string>(PREFERENTIAL_IDENTITIES.map((i) => [i.code, i.label]));

/**
 * 源表/历史写法别名 → 标准字典码。
 * 来源：同义不同词（伤残人员 = 残疾军人；在乡复员军人 = 在乡复员人员；…）
 * 以及区里不同年度表格的用词。只收确定同义的，拿不准的宁可报错让人确认。
 */
const ALIAS_TO_CODE: Record<string, string> = {
  伤残人员: 'DISABLED',
  伤残军人: 'DISABLED',
  在乡复员军人: 'DEMOBILIZED',
  带病回乡退伍军人: 'RETURNED_SICK',
  参战参试人员: 'COMBAT_PARTICIPANT',
  两参人员: 'COMBAT_PARTICIPANT',
  参战人员: 'COMBAT_PARTICIPANT',
  烈士子女: 'MARTYR_CHILD',
  部分老年烈子女: 'MARTYR_CHILD',
  '60岁以上农村籍退役士兵': 'RURAL_VETERAN_60',
  '60周岁以上农村籍退役士兵': 'RURAL_VETERAN_60',
};

/** 视为「未填」的占位写法：源表里大量「17.无」 */
const EMPTY_WORDS = new Set(['无', '否', '不适用', '非优抚对象']);

/** 去掉源表序号前缀：「13.60周岁以上…」「1、残疾军人」「2 士官」 */
function stripIndex(s: string): string {
  return s.replace(/^\s*\d{1,2}\s*[.、．)）]\s*/, '').trim();
}

/** 字典码 → 中文（未知码原样返回，避免展示成空白） */
export function preferentialLabel(code: string | null | undefined): string {
  if (!code) return '';
  return CODE_TO_LABEL.get(code) ?? code;
}

export type ParsedPreferential =
  | { kind: 'empty' }
  | { kind: 'code'; code: string }
  | { kind: 'unknown'; raw: string };

/**
 * 解析源表/接口里的「系统内身份类别」文本：
 * - 空或「无」→ empty（导入时按「未填」处理，不覆盖库里已有值）
 * - 字典码（如 DISABLED）或中文/带序号中文/别名 → code
 * - 认不出 → unknown（导入预检据此报冲突，不猜着写库）
 */
export function parsePreferentialIdentity(text: unknown): ParsedPreferential {
  const raw = String(text ?? '')
    .replace(/[\s　]/g, '')
    .trim();
  if (!raw) return { kind: 'empty' };
  if (EMPTY_WORDS.has(raw) || EMPTY_WORDS.has(stripIndex(raw))) return { kind: 'empty' };
  const upper = raw.toUpperCase();
  if (CODE_TO_LABEL.has(upper)) return { kind: 'code', code: upper };
  const label = stripIndex(raw);
  const byLabel = LABEL_TO_CODE.get(label) ?? LABEL_TO_CODE.get(raw);
  if (byLabel) return { kind: 'code', code: byLabel };
  const byAlias = ALIAS_TO_CODE[label] ?? ALIAS_TO_CODE[raw];
  if (byAlias) return { kind: 'code', code: byAlias };
  return { kind: 'unknown', raw: String(text ?? '').trim() };
}
