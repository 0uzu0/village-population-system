/**
 * 八项用户反馈（2026-12-08）守卫：
 * ①操作列一行 ②标签下拉可取消 ③标签弹窗改动同步列表 ④快照固定上月
 * ⑤small 表格字号统一 ⑥标签变更进「近期人口档案变更」 ⑦编辑自动生成变更原因
 * ⑧数据字典返回 dict_type。
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const personSrc = read('backend/src/modules/person.ts');
const personTagsSrc = read('backend/src/services/personTags.ts');
const statisticsSrc = read('backend/src/modules/statistics.ts');
const auditSrc = read('backend/src/modules/audit.ts');
const personViewSrc = read('frontend/src/views/person/index.vue');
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

describe('② 列表标签下拉可取消（toggle）', () => {
  it('已打标再点一次 → batchTags REMOVE + 二次确认', () => {
    expect(personViewSrc).toMatch(/action: 'REMOVE'/);
    expect(personViewSrc).toMatch(/移除标签确认/);
  });
  it('快捷打标成功后刷新列表', () => {
    const quick = personViewSrc.slice(personViewSrc.indexOf('async function quickTag'));
    expect(quick).toContain('load();');
  });
});

describe('③ 标签弹窗增删后同步列表', () => {
  it('addTag / removeTag 都调用 load()', () => {
    const add = personViewSrc.slice(personViewSrc.indexOf('async function addTag'), personViewSrc.indexOf('async function removeTag'));
    const remove = personViewSrc.slice(personViewSrc.indexOf('async function removeTag'), personViewSrc.indexOf('/** 删除单个人员'));
    expect(add).toContain('load();');
    expect(remove).toContain('load();');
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

describe('① 操作列四个按钮一行', () => {
  it('列宽 280 + nowrap 兜底', () => {
    expect(personViewSrc).toMatch(/label="操作" width="280" fixed="right" class-name="op-nowrap"/);
    expect(overrideCss).toMatch(/\.el-table \.op-nowrap \.cell \{[\s\S]*?white-space: nowrap/);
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
