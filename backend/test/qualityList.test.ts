import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/**
 * 数据质量看板的回归守卫。
 *
 * 看板首次进入时 activeIssue 为空，前端 /quality/list 不传 issue；
 * 后端如果把 issue 改回必填，zod 会直接返回 Required，整个看板打不开。
 * 这类「默认全量」的契约靠静态守卫钉住，改一处就会报红。
 */
describe('数据质量看板默认全量契约', () => {
  const module = read('src/modules/quality.ts');
  const view = read('../frontend/src/views/quality/index.vue');

  it('后端 issue 可选：未选类别时列出全部在册人员', () => {
    expect(module).toMatch(/issue:\s*z\.enum\(ISSUE_KEYS\)\.optional\(\)/);
    // 未传 issue 时不应叠加任何问题条件——否则「全部在册」会变成某个默认类别
    expect(module).toMatch(/if \(q\.issue\) where\.push\(issueCondition\(q\.issue\)\)/);
  });

  it('前端未选类别时不传 issue，并明确提示显示全部在册人员', () => {
    expect(view).toMatch(/issue:\s*activeIssue\.value \|\| undefined/);
    expect(view).toContain('未选择类别，显示全部在册人员');
  });
});
