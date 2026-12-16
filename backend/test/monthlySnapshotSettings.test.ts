/**
 * 月度快照（原报表中心已下线）守卫。
 *
 * 用户要求（2026-12-08）：「把月度快照移到系统设置里，默认每月最后一天自动快照，
 * 删除报表中心功能」。本测试把三件事钉死，防止后续改动走回头路：
 *  1. reports 模块只保留月度快照能力，不再有报表模板导出（/templates、/export）；
 *  2. 后端启动时注册自动快照调度（默认每月最后一天 23:30）；
 *  3. 快照路由权限收敛到系统设置（system:view / system:manage），前端导航无 /reports。
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('月度快照收进系统设置（报表中心已下线）', () => {
  const reports = read('backend/src/modules/reports.ts');
  const index = read('backend/src/index.ts');
  const navigation = read('frontend/src/router/navigation.ts');
  const systemPage = read('frontend/src/views/system/index.vue');
  const api = read('frontend/src/api/index.ts');

  it('reports 模块提供自动快照调度 scheduleMonthlySnapshot', () => {
    expect(reports).toContain('export function scheduleMonthlySnapshot');
  });

  it('后端启动时注册月度快照调度（REPORT_AUTO_SNAPSHOT=0 可关闭）', () => {
    expect(index).toContain("from './modules/reports'");
    expect(index).toContain('scheduleMonthlySnapshot()');
    expect(index).toContain('REPORT_AUTO_SNAPSHOT');
  });

  it('报表模板与导出路由已删除（成册报表/一户一档随报表中心下线）', () => {
    expect(reports).not.toContain("router.get('/templates'");
    expect(reports).not.toContain("router.get('/:templateId/export'");
  });

  it('快照路由权限收敛到系统设置，不再用 report:view', () => {
    expect(reports).toContain("requirePermission('system:view')");
    expect(reports).toContain("requirePermission('system:manage')");
    expect(reports).not.toContain("requirePermission('report:view')");
  });

  it('前端导航没有报表中心入口', () => {
    expect(navigation).not.toContain("path: '/reports'");
    expect(navigation).not.toContain('报表中心');
  });

  it('前端 reportApi 只保留月度快照三个接口', () => {
    expect(api).toContain('monthlySnapshot');
    expect(api).not.toContain('templates()');
    expect(api).not.toContain('export()');
  });

  it('系统设置页有「月度快照」页签', () => {
    expect(systemPage).toContain('月度快照');
    expect(systemPage).toContain('reportApi.monthlySnapshot');
  });
});

/**
 * MySQL → SQLite 迁移后的一类回归：mysql2 会把 `IN (?)` 里的数组自动展开成
 * `IN (?,?,?)`，better-sqlite3 不会——它把数组当成「一组绑定值」按数组长度去绑，
 * 占位符只有 1 个时直接抛 `RangeError: Too many parameter values were provided`。
 *
 * 2026-12-16 线上反馈「月度快照列表 500」就是这个原因（快照表有数据时才会走到
 * 第二条 IN 查询，所以空库冒烟和单测都没发现）。这里扫描全部后端源码，
 * 禁止再把数组塞进单个 `?`；`IN` 列表必须显式生成占位符。
 */
describe('SQLite 绑定：禁止 MySQL 式 IN (?) 数组展开', () => {
  const reports = read('backend/src/modules/reports.ts');
  function srcFiles(dir: string): string[] {
    const out: string[] = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...srcFiles(p));
      else if (e.name.endsWith('.ts')) out.push(p);
    }
    return out;
  }
  const stripComments = (s: string) =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

  it('源码里不再有 IN (?) 或 VALUES ? 的数组展开写法', () => {
    for (const file of srcFiles(path.join(ROOT, 'backend/src'))) {
      const src = stripComments(fs.readFileSync(file, 'utf8'));
      expect(src, file).not.toMatch(/\bIN\s*\(\s*\?\s*\)/);
      expect(src, file).not.toMatch(/\bVALUES\s+\?/);
    }
  });

  it('月度快照列表与专项导入显式展开占位符', () => {
    expect(reports).toContain("monthList.map(() => '?').join(',')");
    const special = read('backend/src/modules/excel/importSpecial.ts');
    expect(special).toContain("spec.tagCodes.map(() => '?').join(',')");
  });
});
