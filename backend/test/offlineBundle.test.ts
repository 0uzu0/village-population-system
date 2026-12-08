/**
 * 离线整村包端点守卫（安卓 2.8.0）。
 *
 * GET /persons/offline-bundle 一次返回全村人员（含标签）供 App 落盘缓存、
 * 断网离线查询。守卫要点：
 * 1. 路由必须声明在 /:id 之前（Express 通配会吞掉 offline-bundle）；
 * 2. 复用列表读侧查询 buildPersonListQuery（口径一致，不另写一套筛选）；
 * 3. 硬顶 5000 条 + 只挂 ACTIVE 标签，防止误用拖全表。
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '../..');
const src = fs.readFileSync(path.join(ROOT, 'backend/src/modules/person.ts'), 'utf8');

/** 抽出路由处理体（从路由声明到下一个 router. 声明），避免匹配到别的段落 */
function routeBody(routeLine: string): string {
  const start = src.indexOf(routeLine);
  expect(start, `找不到路由 ${routeLine}`).toBeGreaterThan(-1);
  const next = src.indexOf('\nrouter.', start + 1);
  return src.slice(start, next === -1 ? src.length : next);
}

describe('离线整村包端点', () => {
  const bundle = routeBody("router.get('/offline-bundle'");

  it('路由存在且在 /:id 详情路由之前（否则被通配捕获）', () => {
    const bundlePos = src.indexOf("router.get('/offline-bundle'");
    const detailPos = src.indexOf("router.get('/:id'", bundlePos + 1);
    expect(bundlePos, 'offline-bundle 路由必须存在').toBeGreaterThan(-1);
    expect(detailPos, '/:id 详情路由必须存在').toBeGreaterThan(-1);
    expect(bundlePos, 'offline-bundle 必须声明在 /:id 之前').toBeLessThan(detailPos);
  });

  it('复用列表读侧查询 buildPersonListQuery（筛选口径与 /persons 一致）', () => {
    // 参数走 listQuerySchema 校验（不是裸读 req.query，否则 minAge=abc 会带进 SQL 参数）
    expect(bundle).toContain('listQuerySchema.parse(');
    expect(bundle).toContain('buildPersonListQuery(q)');
  });

  it('硬顶 5000 条防误用，且响应带 generatedAt 供 App 展示数据截至时间', () => {
    // 常量声明在路由之前（body 之外），所以对全文断言，再确认 body 真的用了它
    expect(src).toContain('BUNDLE_LIMIT = 5000');
    expect(bundle).toMatch(/LIMIT \$\{BUNDLE_LIMIT\}/);
    expect(bundle).toContain('generatedAt');
  });

  it('标签与列表同口径：只挂 ACTIVE 标签，批量取避免 N+1', () => {
    expect(bundle).toContain("pt.status = 'ACTIVE'");
    expect(bundle).toContain('person_tag pt');
  });

  it('权限与列表一致：person:view', () => {
    expect(bundle).toContain("requirePermission('person:view')");
  });

  it('默认包含全部档案：activeOnly 兜底为 false，且行映射走 toPersonVO 与列表同形', () => {
    // listQuerySchema 的 activeOnly 默认是 'true'（列表页在册口径），直接透传 req.query 会让
    // 整村包悄悄丢掉死亡/迁出档案。这里钉死「显式兜成 false + 仍尊重 App 传入值」。
    expect(bundle).toContain("activeOnly: req.query.activeOnly ?? 'false'");
    expect(bundle).not.toMatch(/activeOnly\s*[:=]\s*'true'/);
    expect(bundle).toContain('toPersonVO(');
  });
});
