/**
 * 内部编号生成
 *
 * person.person_no 上有唯一索引 uk_person_no，一旦重复整批导入都会失败。
 * 原实现是「时间戳 + 4 位随机」：同一毫秒内批量导入上万行时，随机段只有
 * 36^4 ≈ 168 万种取值，按生日悖论碰撞概率并不低（万行约 3%），撞上即整批回滚。
 * 这里引入调用方传入的序号，保证同一批次内绝对不重复。
 *
 * 审计补充（P2）：批次序号只能保护「传了不同 seq」的调用；同一毫秒内
 * seq 相同的调用（手工逐条新增、待核查转正、家庭编号等）此前仍只靠随机段
 * 防撞，存在同毫秒撞号窗口。现在随机段改由**进程内单调递增计数器**驱动：
 * 同一毫秒内计数器严格递增，取模后必不重复——除非同毫秒内调用次数超过
 * 随机段容量（36^4 ≈ 168 万 / 36^3 ≈ 4.6 万次），实际业务不可能达到。
 * 计数器初值随机、步长固定为 1：同毫秒编号不再可枚举，但确定性保证唯一。
 * 计数器只在单进程内有意义，本系统为单用户单进程部署，足够；重启后
 * 时间戳段必然变化，不受初值复位影响。ID 格式（前缀 + 大写 36 进制
 * 时间戳 + 固定宽度大写 36 进制随机段）保持不变，已有数据与导入不受影响。
 */

/** 序号段宽度：3 位 36 进制，最大 46655 */
const SEQ_WIDTH = 3;
const SEQ_MAX = 36 ** SEQ_WIDTH;

/**
 * 进程内单调递增计数器：所有业务 ID 生成路径共享，消除同毫秒撞号窗口。
 * 初值取随机数，避免每次部署都从同一序列开头生成编号。
 */
let monoSeq = Math.floor(Math.random() * 36 ** 6);

/**
 * 生成「时间戳 + 随机段」骨架（随机段由单调计数器驱动，见上方说明）。
 * 返回 `大写36进制时间戳 + padStart 到 randWidth 的大写36进制随机段`。
 */
export function tsRandPart(randWidth: number): string {
  const ts = Date.now().toString(36).toUpperCase();
  monoSeq += 1;
  const randNum = monoSeq % 36 ** randWidth;
  const rand = randNum.toString(36).toUpperCase().padStart(randWidth, '0');
  return `${ts}${rand}`;
}

/**
 * 生成人员内部编号
 * @param seq 批次内序号（必传，用于保证同批次唯一）；手工新增时传 0 即可
 */
export function genPersonNo(seq = 0): string {
  const seqPart = (Math.abs(Math.floor(seq)) % SEQ_MAX)
    .toString(36)
    .toUpperCase()
    .padStart(SEQ_WIDTH, '0');
  return `P${tsRandPart(4)}${seqPart}`;
}
