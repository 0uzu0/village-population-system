/**
 * 身份证号派生信息（与后端 utils/idcard.ts 口径一致）。
 *
 * 出生日期（决定年龄）以身份证号为权威来源：表单里手填的值只在没有身份证时才生效，
 * 这也是后端 person 模块的规则。这里做前端即时回显，让用户在录入身份证的当下
 * 就能看到带出的出生日期/性别，而不是保存后才发现年龄没变。
 */

/**
 * 从身份证提取出生日期（YYYY-MM-DD）。
 * 月日不存在的号码（如 02-30）返回 null，避免用假日期覆盖真实出生日期。
 */
export function birthFromIdCard(id: string): string | null {
  const value = String(id || '').trim();
  let y: string;
  let m: string;
  let d: string;
  if (value.length === 18) {
    y = value.slice(6, 10);
    m = value.slice(10, 12);
    d = value.slice(12, 14);
  } else if (value.length === 15) {
    y = `19${value.slice(6, 8)}`;
    m = value.slice(8, 10);
    d = value.slice(10, 12);
  } else {
    return null;
  }
  const yi = Number(y);
  const mi = Number(m);
  const di = Number(d);
  if (!/^\d{4}$/.test(y) || !/^\d{2}$/.test(m) || !/^\d{2}$/.test(d)) return null;
  if (yi < 1900 || yi > 2100 || mi < 1 || mi > 12 || di < 1) return null;
  const daysInMonth = new Date(Date.UTC(yi, mi, 0)).getUTCDate();
  if (di > daysInMonth) return null;
  return `${y}-${m}-${d}`;
}

/** 18 位身份证校验位权重与校验码（GB 11643） */
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK_CODES = '10X98765432';

/**
 * 判断身份证号是否有效。
 *
 * 录入时就挡住错号，比事后在数据质量看板里逐条修便宜得多：
 * 校验位能捞掉九成以上手误（邻位颠倒、漏一位、改一位）。
 * 15 位老号只校验结构（当年没有校验位），仍允许录入。
 */
export function isValidIdCard(id: string): boolean {
  const value = String(id || '').trim().toUpperCase();
  if (!value) return false;
  if (value.length === 15) {
    return /^\d{15}$/.test(value) && birthFromIdCard(value) !== null;
  }
  if (value.length !== 18) return false;
  if (!/^\d{17}[\dX]$/.test(value)) return false;
  // 出生日期段必须真实存在，否则 18 位号码也可能校验位正确
  if (birthFromIdCard(value) === null) return false;
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(value[i]) * ID_WEIGHTS[i];
  return ID_CHECK_CODES[sum % 11] === value[17];
}

/** 大陆手机号：11 位、1 开头、第二位 3-9 */
export function isValidPhone(phone: string): boolean {
  const value = String(phone || '').trim();
  if (!value) return false;
  return /^1[3-9]\d{9}$/.test(value);
}

/** 从身份证提取性别：MALE / FEMALE */
export function genderFromIdCard(id: string): 'MALE' | 'FEMALE' | null {
  const value = String(id || '').trim();
  if (value.length !== 18 && value.length !== 15) return null;
  if (!/^[0-9]+$/.test(value.slice(0, value.length - 1))) return null;
  const digit = value.length === 18 ? parseInt(value[16], 10) : parseInt(value[14], 10);
  if (Number.isNaN(digit)) return null;
  return digit % 2 === 1 ? 'MALE' : 'FEMALE';
}
