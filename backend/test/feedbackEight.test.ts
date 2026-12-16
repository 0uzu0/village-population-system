/**
 * 用户反馈守卫：
 * ①操作列瘦身（状态/标签入口回归详情页）②④快照固定上月
 * ⑤small 表格字号统一 ⑥标签变更进「近期人口档案变更」
 * ⑦编辑自动生成变更原因 ⑧数据字典返回 dict_type。
 * （原 ②标签下拉 toggle、③弹窗同步列表 已随「状态/标签回归详情页」重构作废，
 *  由下面的「入口回归详情页」用例替代。）
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const personSrc = read('backend/src/modules/person.ts');
const personTagsSrc = read('backend/src/services/personTags.ts');
const statisticsSrc = read('backend/src/modules/statistics.ts');
const auditSrc = read('backend/src/modules/audit.ts');
const personViewSrc = read('frontend/src/views/person/index.vue');
const personDetailSrc = read('frontend/src/views/person/detail.vue');
const formDialogSrc = read('frontend/src/components/PersonFormDialog.vue');
const systemViewSrc = read('frontend/src/views/system/index.vue');
const overrideCss = read('frontend/src/styles/element-override.css');

/** 抽出路由处理体（从路由声明到下一个 router. 声明），避免匹配到别的段落 */
function routeBody(src: string, routeLine: string): string {
  const start = src.indexOf(routeLine);
  expect(start, `找不到路由 ${routeLine}`).toBeGreaterThan(-1);
  const next = src.indexOf('\nrouter.', start + 1);
  return src.slice(start, next === -1 ? src.length : next);
}

describe('⑥ 标签变更写入 person_change_log（近期人口档案变更可见）', () => {
  it('三条标签路径都调用 logTagChangeToPerson', () => {
    expect(routeBody(personSrc, "router.post('/:id/tags'")).toContain("logTagChangeToPerson(pool, id, 'ADD'");
    expect(routeBody(personSrc, "router.delete('/:id/tags/:linkId'")).toContain("logTagChangeToPerson(pool, id, 'REMOVE'");
    const batch = routeBody(personSrc, "router.post('/batch-tags'");
    expect(batch).toContain("'BATCH_ADD'");
    expect(batch).toContain("'BATCH_REMOVE'");
  });
  it('syncPersonTags（编辑全量覆盖）有增删时落一条汇总 person_change_log', () => {
    expect(personTagsSrc).toMatch(/INSERT INTO person_change_log[\s\S]*?change_type/);
    expect(personTagsSrc).toContain("'TAG'");
    // 只有确实发生增删才写，建档/重存无变化时不得刷屏
    expect(personTagsSrc).toContain('if (removedIds.length || addedIds.length)');
  });
  it('helper 落库字段与 dashboard typeLabel 的 TAG 类型对齐', () => {
    expect(personSrc).toContain("change_type, reason, operator_id)\n     VALUES (?, 'tags', ?, 'TAG'");
    expect(statisticsSrc).toMatch(/FROM person_change_log/); // /changes 直查该表
  });
});

describe('⑦ 编辑自动生成变更原因（住址/电话变更等）', () => {
  const putBody = routeBody(personSrc, "router.put('/:id'");
  it('UPDATE 流水用 buildEditChangeReason 自动描述，手填 reason 优先', () => {
    expect(putBody).toContain('buildEditChangeReason(body, existing, identity, existingDisability)');
    expect(putBody).toMatch(/body\.changeReason\?\.trim\(\) \|\| autoReason/);
    expect(putBody).toMatch(/INSERT INTO person_change_log \(person_id, field_name, change_type, reason, operator_id\)/);
  });
  it('字段标签含住址与电话（用户举例场景）', () => {
    expect(personSrc).toContain("label: '户籍地址'");
    expect(personSrc).toContain("label: '居住地址'");
    expect(personSrc).toContain("label: '电话号码'");
  });
  it('自动描述格式为「XX变更」列表', () => {
    expect(personSrc).toMatch(/changedLabels\.map\(\(l\) => `\$\{l\}变更`\)\.join\('、'\)/);
  });
});

describe('① 状态/标签入口回归详情页，列表操作列只留 查看/删除', () => {
  it('列表页不再有行内状态/标签下拉与标签管理弹窗', () => {
    expect(personViewSrc).not.toContain('vp-row-dropdown');
    expect(personViewSrc).not.toContain('QUICK_STATUS_OPTIONS');
    expect(personViewSrc).not.toContain('quickTag');
    expect(personViewSrc).not.toContain('quickStatus');
    expect(personViewSrc).not.toContain('标签管理 -');
    expect(personViewSrc).not.toContain('openTagManager');
  });
  it('操作列只保留 详情 / 删除（且不再撑宽）', () => {
    expect(personViewSrc).toMatch(/label="操作" width="110" fixed="right"/);
  });
  it('详情页头部挂状态变更按钮 + StatusChangeDialog', () => {
    expect(personDetailSrc).toContain('<StatusChangeDialog');
    expect(personDetailSrc).toContain('状态变更');
    expect(personDetailSrc).toMatch(/statusVisible = true/);
  });
  it('标签维护保留在编辑弹窗（PersonFormDialog 多选 + 互斥）', () => {
    expect(formDialogSrc).toContain('form.tagIds');
    expect(formDialogSrc).toContain('applyTagExclusivity');
  });
  it('批量打标/批量状态变更入口仍在列表工具栏', () => {
    expect(personViewSrc).toContain('openBatchTag');
    expect(personViewSrc).toContain('openBatchStatus');
  });
});

describe('④ 快照固定上月，不能再选任意月份', () => {
  it('系统设置快照 tab 不再有月份选择器', () => {
    expect(systemViewSrc).not.toContain('type="month"');
    expect(systemViewSrc).toContain('（上月）');
  });
  it('手动快照不传月份，由后端 lastMonth() 统一口径', () => {
    expect(systemViewSrc).toMatch(/monthlySnapshot\(\{\}\)/);
    const route = routeBody(read('backend/src/modules/reports.ts'), "router.post('/monthly/snapshot'");
    expect(route).toMatch(/const month = raw \?\? lastMonth\(\)/);
  });
});

describe('⑤ small 表格字号统一', () => {
  it('element-override.css 覆盖 .el-table--small 硬编码 12px', () => {
    expect(overrideCss).toMatch(/\.el-table\.el-table--small \{[\s\S]*?font-size: var\(--font-size-base\)/);
    expect(overrideCss).toMatch(/\.el-table\.el-table--small th\.el-table__cell \{[\s\S]*?font-size: var\(--font-size-sm\)/);
  });
});

describe('⑧ 数据字典「字典类型」列有值', () => {
  it('后端 SELECT 返回 dict_type', () => {
    expect(auditSrc).toMatch(/SELECT dict_type, dict_label, dict_value, sort FROM sys_dict/);
  });
  it('前端字典类型列表含残疾/特困类型', () => {
    expect(systemViewSrc).toContain("'disability_level'");
    expect(systemViewSrc).toContain("'extreme_poverty_mode'");
  });
});
