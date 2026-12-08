/**
 * 状态变更「未选日期默认当天」守卫。
 *
 * 用户要求（2026-12-08）：行内快捷变更状态（不打开详细设置）时生效日期默认当天，
 * 且变更记录里要把当天日期写清楚。此前只有迁出/死亡兜底日期，迁入/改回在册
 * 快捷变更会把 status_date 留成 NULL——「这人哪天迁进来的」无账可查。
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

describe('状态变更未选日期默认当天', () => {
  const single = routeBody("router.post('/:id/status'");
  const batch = routeBody("router.post('/batch-status'");

  it('单条与批量都不再按状态区分默认日期（statusDate || today()）', () => {
    for (const [name, body] of [['单条', single], ['批量', batch]] as const) {
      expect(body, `${name}状态变更应默认当天`).toMatch(/statusDate === null\s*\?\s*null\s*:\s*statusDate \|\| today\(\)/);
      // 旧的「仅非在册兜底」写法不允许再出现
      expect(body, `${name}状态变更不应只给迁出/死亡兜底日期`).not.toContain('isInactiveStatus(status) ? today() : null');
    }
  });

  it('默认日期写进变更记录（未选日期，默认当天）', () => {
    for (const [name, body] of [['单条', single], ['批量', batch]] as const) {
      expect(body, `${name}变更记录应写明默认日期`).toContain('（未选日期，默认当天）');
      expect(body, `${name}变更记录 reason 应使用 logReason`).toContain('logReason, req.user!.id');
    }
  });

  it('详细设置明确传 null 仍是「清空日期」语义（不能被默认值吞掉）', () => {
    expect(single).toContain('statusDate === null ? null : statusDate || today()');
    expect(batch).toContain('statusDate === null ? null : statusDate || today()');
  });

  it('操作提示语带上生效日期', () => {
    expect(single).toContain('（生效日期 ${effectiveDate}）');
    expect(batch).toContain('（生效日期 ${effectiveDate}）');
  });

  it('审计日志（writeAudit）记录实际落库的生效日期', () => {
    expect(single).toContain('statusDate: effectiveDate');
    expect(batch).toContain('statusDate: effectiveDate');
  });
});
