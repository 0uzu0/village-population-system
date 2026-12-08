/**
 * 后端审计修复守卫（2026-12-08，数据正确性/健壮性三项）：
 * ①网格删除保护：历史人员（含已注销）挂靠时 409 拒绝，不再产生悬空 grid_id；
 * ②/families/reconcile 入口用 zod 校验 limit（int 1~200，非法直接 400）；
 * ③业务 ID 生成由进程内单调递增计数器驱动随机段，消除同毫秒撞号窗口。
 *
 * 路由均为静态断言（仓库无内存 DB 测试基建），ID 生成另附行为验证。
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { tsRandPart, genPersonNo } from '../src/utils/id';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const gridSrc = read('backend/src/modules/grid.ts');
const familySrc = read('backend/src/modules/family.ts');
const pendingSrc = read('backend/src/modules/pending.ts');
const idSrc = read('backend/src/utils/id.ts');

/** 抽出路由处理体（从路由声明到下一个 router. 声明），避免匹配到别的段落 */
function routeBody(src: string, routeLine: string): string {
  const start = src.indexOf(routeLine);
  expect(start, `找不到路由 ${routeLine}`).toBeGreaterThan(-1);
  const next = src.indexOf('\nrouter.', start + 1);
  return src.slice(start, next === -1 ? src.length : next);
}

describe('① 网格删除保护：历史人员挂靠即 409 拒绝', () => {
  const del = routeBody(gridSrc, "router.delete('/:id'");

  it('person 计数不再按在册状态过滤（统计全部挂靠人员，含已注销/迁出/死亡）', () => {
    expect(del).toMatch(/SELECT COUNT\(\*\) AS cnt FROM person WHERE grid_id = \?/);
    // 旧写法：只数在册人员，全网格注销后即可删网格 → 历史 grid_id 悬空
    expect(del).not.toMatch(/FROM person WHERE grid_id = \? AND/);
  });

  it('仍是 409 + GRID_IN_USE，提示语明确包含历史档案', () => {
    expect(del).toContain('409');
    expect(del).toContain("'GRID_IN_USE'");
    expect(del).toContain('含已注销等历史档案');
  });

  it('注释写明选「拒绝删除」而非「置 NULL」的理由（防误删、可追溯）', () => {
    expect(del).toContain('防误删');
  });
});

describe('② /families/reconcile limit 入口 zod 校验', () => {
  const rec = routeBody(familySrc, "router.get('/reconcile'");

  it('入口用 reconcileSchema.parse(req.query)，不再 Number() 原样透传', () => {
    expect(rec).toContain('reconcileSchema.parse(req.query)');
    expect(rec).not.toMatch(/Number\(req\.query\.limit/);
  });

  it('zod 定义：coerce number int，min 1 max 200，默认 20（非法直接 400）', () => {
    expect(familySrc).toMatch(
      /reconcileSchema = z\.object\(\{\s*limit: z\.coerce\.number\(\)\.int\(\)\.min\(1\)\.max\(200\)\.default\(20\),?\s*\}\)/
    );
  });
});

describe('③ 业务 ID 生成有单调计数器成分（同毫秒不撞号）', () => {
  it('utils/id.ts 计数器严格递增并驱动随机段取模', () => {
    expect(idSrc).toMatch(/let monoSeq = Math\.floor\(Math\.random\(\) \* 36 \*\* 6\)/);
    expect(idSrc).toContain('monoSeq += 1');
    expect(idSrc).toMatch(/monoSeq % 36 \*\* randWidth/);
  });

  it('family.ts genFamilyNo 与 pending.ts 转正 personNo 走同一骨架，不再内联 Date.now()+Math.random()', () => {
    expect(familySrc).toMatch(/genFamilyNo\(\): string \{\s*return `F\$\{tsRandPart\(3\)\}`/);
    expect(pendingSrc).toContain('`P${tsRandPart(4)}`');
    expect(pendingSrc).not.toMatch(/Date\.now\(\)\.toString\(36\)/);
  });

  it('行为验证：连续大量生成（同毫秒为主）全部唯一', () => {
    const set = new Set<string>();
    for (let i = 0; i < 50000; i++) set.add(tsRandPart(4));
    expect(set.size).toBe(50000);
  });

  it('格式保持兼容：P + 时间戳段 + 4 位随机段 + 3 位序号段', () => {
    const no = genPersonNo(0);
    expect(no.startsWith('P')).toBe(true);
    expect(no.length).toBe(1 + 8 + 4 + 3);
    expect(no).toMatch(/^P[0-9A-Z]+$/);
  });
});
