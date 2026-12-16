import { describe, it, expect } from 'vitest';
import { resolveRowTags } from '../src/modules/excel/importUpdate';
import type { KgTagEntry } from '../src/modules/excel/shared';

/**
 * 合并导入的标签判定（重点人群名单并入更新导入）。
 *
 * 判定本身不碰库，是可以纯函数验证的；真正写库的路径由 importUpdate.test.ts 的静态守卫覆盖。
 * 这里守的是最容易在现场造成「以为打上了、实际没打」的分支：
 * 已持有、互斥、已迁出/死亡、同一批重复、待审核、停用/无法识别。
 */
const entries: KgTagEntry[] = [
  { id: 1, code: 'PARTY_MEMBER', name: '党员', enabled: true, needAudit: false, exclusiveGroup: null, exclusivePriority: 100 },
  { id: 2, code: 'LOW_INCOME_PERSON', name: '低保', enabled: true, needAudit: false, exclusiveGroup: null, exclusivePriority: 100 },
  { id: 3, code: 'HUKOU_POP', name: '户籍人口', enabled: true, needAudit: false, exclusiveGroup: 'HUKOU_FLOATING', exclusivePriority: 10 },
  { id: 4, code: 'FLOATING_POP', name: '流动人口', enabled: true, needAudit: false, exclusiveGroup: 'HUKOU_FLOATING', exclusivePriority: 20 },
  { id: 5, code: 'DISABLED_TAG', name: '残疾人', enabled: false, needAudit: true, exclusiveGroup: null, exclusivePriority: 100 },
  { id: 6, code: 'NEED_AUDIT_TAG', name: '待审核标签', enabled: true, needAudit: true, exclusiveGroup: null, exclusivePriority: 100 },
];

const tagDict = new Map<string, KgTagEntry>();
for (const e of entries) {
  tagDict.set(e.code.toLowerCase(), e);
  tagDict.set(e.name, e);
}
const tagById = new Map<number, KgTagEntry>(entries.map((e) => [e.id, e]));

function makeCtx(over: Record<string, any> = {}) {
  return {
    personsByCard: new Map(),
    nameIndex: { byUniqueName: new Map(), nameCounts: new Map() },
    gridMap: new Map(),
    tagDict,
    tagById,
    tagLinks: new Map(),
    plannedTags: new Set<string>(),
    seenCards: new Map(),
    seenPersons: new Map(),
    defaultCode: null,
    applyMode: 'ACTIVE',
    batchNo: 'TEST',
    ...over,
  } as any;
}

const person = (over: Record<string, any> = {}) =>
  ({ id: 1, name: '张三', status: 'NORMAL', id_card: '320102199001011234', ...over }) as any;

describe('重点人群标签合并：判定', () => {
  it('同一行多个类别都写入，且默认类别只补空行', () => {
    const r = resolveRowTags({ 人员类别: '党员，低保' }, person(), makeCtx());
    expect(r.error).toBeUndefined();
    expect(r.adds.map((a) => a.name)).toEqual(['党员', '低保']);

    const byDefault = resolveRowTags({ 人员类别: '' }, person(), makeCtx({ defaultCode: '党员' }));
    expect(byDefault.adds.map((a) => a.name)).toEqual(['党员']);
  });

  it('无法识别的类别整行报错（不偷偷跳过）', () => {
    const r = resolveRowTags({ 人员类别: '党员，临时救助' }, person(), makeCtx());
    expect(r.error).toContain('临时救助');
    expect(r.adds).toEqual([]);
  });

  it('停用标签整行报错，不会写入', () => {
    const r = resolveRowTags({ 人员类别: '残疾人' }, person(), makeCtx());
    expect(r.error).toContain('已停用');
  });

  it('已持有或已有待审核的同名标签都跳过，不重复插入', () => {
    const links = new Map([
      [
        1,
        [
          { linkId: 10, tagId: 1, status: 'ACTIVE', expireDate: null },
          { linkId: 11, tagId: 2, status: 'PENDING', expireDate: null },
        ],
      ],
    ]);
    const r = resolveRowTags({ 人员类别: '党员,低保' }, person(), makeCtx({ tagLinks: links }));
    expect(r.adds).toEqual([]);
    expect(r.skips.map((s) => s.name)).toEqual(['党员', '低保']);
  });

  it('同一互斥组已有标签时跳过并说明，不自动替换', () => {
    const links = new Map([[1, [{ linkId: 10, tagId: 3, status: 'ACTIVE', expireDate: null }]]]);
    const r = resolveRowTags({ 人员类别: '流动人口' }, person(), makeCtx({ tagLinks: links }));
    expect(r.adds).toEqual([]);
    expect(r.skips[0].reason).toContain('互斥');
    expect(r.skips[0].reason).toContain('户籍人口');
  });

  it('已迁出/死亡人员不再打人口归属标签，其他标签照常', () => {
    const r = resolveRowTags({ 人员类别: '户籍人口,党员' }, person({ status: 'MOVED_OUT' }), makeCtx());
    expect(r.adds.map((a) => a.name)).toEqual(['党员']);
    expect(r.skips.map((s) => s.name)).toEqual(['户籍人口']);
  });

  it('同一份文件里同一个人同一标签只计划一次', () => {
    const ctx = makeCtx();
    const first = resolveRowTags({ 人员类别: '党员' }, person(), ctx);
    const second = resolveRowTags({ 人员类别: '党员' }, person(), ctx);
    expect(first.adds).toHaveLength(1);
    expect(second.adds).toEqual([]);
    expect(second.skips[0].reason).toContain('同一人同一标签');
  });

  it('标签生效方式为待审核时，需要审核的标签写成 PENDING', () => {
    const r = resolveRowTags({ 人员类别: '待审核标签' }, person(), makeCtx({ applyMode: 'AUDIT' }));
    expect(r.adds[0]).toMatchObject({ name: '待审核标签', status: 'PENDING' });
  });

  it('依据与生效日期随标签一起落库', () => {
    const r = resolveRowTags(
      { 人员类别: '党员', '依据/备注': '2026 年党员名册', 生效日期: '2026-01-01' },
      person(),
      makeCtx()
    );
    expect(r.adds[0]).toMatchObject({
      basis: '2026 年党员名册',
      effectDate: '2026-01-01',
    });
  });
});
