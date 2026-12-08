import { pinyin } from 'pinyin-pro';

/**
 * 姓名 → 拼音（供「拼音首字母检索」用：输入 zs 能搜到「张三」）。
 *
 * 为什么自己再包一层，而不是直接在业务代码里调 pinyin-pro：
 * 1. 姓名是脏数据入口：空格、英文、数字、emoji、生僻字都可能出现。
 *    建档/改名是高频写路径，绝不能因为一个奇怪的名字抛异常导致整条事务回滚，
 *    所以这里全部 try/catch 兜底，出错一律返回空串（检索不到，但档案照常保存）。
 * 2. 落库列是 `person.name_pinyin VARCHAR(64)`，统一在这里截断，
 *    避免严格模式下「数据过长」报错。
 * 3. 只保留汉字再转拼音：pinyin-pro 对非汉字原样返回，不先过滤会把
 *    「张3」变成「z3」这种半截噪音，也会让大小写/符号混进索引。
 */

/** 与 person.name_pinyin 的列宽保持一致 */
const MAX_LEN = 64;

/**
 * 汉字范围：基本区 + 扩展A + 兼容区 + 扩展B。
 * 不用 `\u4e00-\u9fa5` 是因为生僻字（扩展A/B，如「㵘」「𠀀」）会漏，
 * 那些字虽然转不出拼音，但先保留下来交给 pinyin-pro 判定更不容易误伤。
 */
const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}]/gu;

/** 取出字符串中的汉字（其余字符一律丢弃） */
function hanOnly(input: string): string {
  const matched = input.match(HAN_RE);
  return matched ? matched.join('') : '';
}

/** pinyin() 在 type:'array' 下返回数组，这里再兜一层，避免不同版本返回字符串 */
function toArray(result: string | string[]): string[] {
  return Array.isArray(result) ? result : [result];
}

/** 清掉非拉丁字母（生僻字/未收录字会被原样返回）并截断 */
function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z]/g, '').slice(0, MAX_LEN);
}

/**
 * 姓名 → 拼音首字母（全小写），如「张三」→「zs」、「欧阳娜娜」→「oynn」。
 *
 * 入参为空 / 非字符串 / 全是非汉字时返回空串；内部异常同样返回空串。
 */
export function toPinyinInitials(name: string): string {
  try {
    if (!name) return '';
    const han = hanOnly(String(name));
    if (!han) return '';
    const arr = toArray(
      pinyin(han, { pattern: 'first', toneType: 'none', type: 'array' }) as string | string[]
    );
    return normalize(arr.join(''));
  } catch {
    // 姓名里出现 pinyin-pro 无法处理的字符时不影响建档，只是检索不到
    return '';
  }
}

/**
 * 姓名 → 全拼（无声调、全小写、无分隔），如「张三」→「zhangsan」。
 *
 * 目前列表检索只用首字母，这里先实现好，供后续「全拼搜索 / 拼音排序」扩展。
 * `v: true` 让 ü 写作 v（吕 → lv），否则 ü 会被 normalize 当成非拉丁字母删掉。
 */
export function toPinyinFull(name: string): string {
  try {
    if (!name) return '';
    const han = hanOnly(String(name));
    if (!han) return '';
    const arr = toArray(
      pinyin(han, { toneType: 'none', type: 'array', v: true }) as string | string[]
    );
    return normalize(arr.join(''));
  } catch {
    return '';
  }
}
