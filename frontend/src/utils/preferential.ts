/**
 * 优抚对象「系统内身份类别」（V036）的展示口径与内置候选项。
 *
 * 候选项实际以系统字典 preferential_identity 为准（系统设置里可维护）；
 * 这里的内置清单用于：表单下拉的兜底（字典接口失败时）、详情页/重点人群列表把字典码翻成中文。
 * 文案与区退役军人事务局核对统计表的「优抚类别」列对齐。
 */
export const PREFERENTIAL_OPTIONS: ReadonlyArray<{ label: string; value: string }> = [
  { label: '残疾军人', value: 'DISABLED' },
  { label: '烈士遗属', value: 'MARTYR_FAMILY' },
  { label: '因公牺牲军人遗属', value: 'MARTYR_DUTY_FAMILY' },
  { label: '病故军人遗属', value: 'MARTYR_ILLNESS_FAMILY' },
  { label: '在乡复员人员', value: 'DEMOBILIZED' },
  { label: '带病回乡军人', value: 'RETURNED_SICK' },
  { label: '参战退役人员', value: 'COMBAT_PARTICIPANT' },
  { label: '60周岁以上农村籍退役士兵', value: 'RURAL_VETERAN_60' },
  { label: '部分老年烈士子女', value: 'MARTYR_CHILD' },
];

/** 字典码 → 中文；未知码原样返回，空值给空串 */
export function preferentialLabel(code?: string | null): string {
  if (!code) return '';
  return PREFERENTIAL_OPTIONS.find((o) => o.value === code)?.label ?? code;
}
