import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 审计修复的守卫测试（静态断言）。
 *
 * 这几项修复都属于「改错了不会立刻报编译错、只在运行时坑用户」的类型：
 *  - 连续录入重置漏字段 → 下一位继承上一位的补贴/残疾档案，录出脏数据；
 *  - 登录 401 又被当会话过期 → 登录页报「账号或密码错误」时整页刷新；
 *  - 列表竞态守卫被删 → 快速连点搜索后列表与筛选条件对不上。
 * 用源码静态断言把修法钉住，回退即红。
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

/**
 * 去掉注释后再做「不含某段代码」的断言。
 * 否则注释里为了解释「为什么不能这么写」而引用那段代码，会把断言自己坑掉。
 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

describe('审计修复守卫', () => {
  it('连续录入重置：resetForNext 必须整体重置为空白档案，不再逐字段清理', () => {
    const src = read('src/components/PersonFormDialog.vue');
    const code = stripComments(src);
    // 重置必须复用 emptyForm() 整体重放，而不是手工逐字段清 8 个值
    expect(code).toContain('Object.assign(form, emptyForm())');
    // 旧的逐字段清理写法回退即红（form.gender = '' 等赋值式重置已不存在）
    expect(code).not.toMatch(/function resetForNext[\s\S]*?form\.gender\s*=\s*''/);
    // 旁边的文案也要改：不能再说「只清空姓名与身份证号」
    expect(src).not.toContain('只清空姓名与身份证号');
    expect(src).toContain('重置为空白档案');
  });

  it('连续录入重置：emptyForm 覆盖曾被静默继承的字段', () => {
    const src = read('src/components/PersonFormDialog.vue');
    // 曾被 resetForNext 漏掉的字段必须出现在 emptyForm 工厂里，
    // 这样 Object.assign 重放才能全部归零
    for (const field of [
      'tagIds',
      'bankAccount',
      'subsidyAmount',
      'familyCondition',
      'healthAssessment',
      'disabilityType',
      'disabilityLevel',
      'disabilityCard',
      'guardianName',
      'guardianPhone',
      'disabilityRemark',
      'rowVersion',
    ]) {
      expect(src).toContain(`${field}:`);
    }
  });

  it('登录 401：/auth/login 的 401 不清 token 不整页跳转，按普通错误提示', () => {
    const src = read('src/api/request.ts');
    const code = stripComments(src);
    // 401 分支里必须先区分登录接口
    expect(code).toMatch(/status === 401[\s\S]*?url.*includes\('\/auth\/login'\)/);
    // 登录 401 走提示 + reject 后直接返回，不落到清 token / 跳转逻辑
    expect(code).toMatch(/includes\('\/auth\/login'\)[\s\S]{0,200}ElMessage\.error[\s\S]{0,200}return Promise\.reject/);
    // 清 token 与跳 /login 的逻辑仍保留，但要排在登录判断之后
    const loginGuardAt = code.indexOf("includes('/auth/login')");
    const clearAt = code.indexOf("localStorage.removeItem('vp_token')");
    expect(loginGuardAt).toBeGreaterThan(-1);
    expect(clearAt).toBeGreaterThan(loginGuardAt);
  });

  it('人员列表：load() 有请求序号守卫，旧响应不再覆盖新结果', () => {
    const src = read('src/views/person/index.vue');
    const code = stripComments(src);
    expect(code).toContain('++loadSeq');
    expect(code).toMatch(/const seq = \+\+loadSeq/);
    expect(code).toMatch(/if \(seq !== loadSeq\) return/);
    // loading 归属也要跟随序号：过期请求不能把 loading 关掉
    expect(code).toMatch(/if \(seq === loadSeq\) loading\.value = false/);
  });

  it('vp_user 解析容错：localStorage 数据损坏不再白屏', () => {
    const src = read('src/stores/auth.ts');
    const code = stripComments(src);
    expect(code).toContain('try');
    expect(code).toMatch(/catch\s*(\(\w*\))?\s*\{[\s\S]*?removeItem\('vp_user'\)[\s\S]*?return null/);
    // state 里不能再有裸的 JSON.parse
    expect(code).not.toMatch(/user:\s*JSON\.parse/);
  });

  it('工作台/系统设置：无权限的统计与审计请求不再无条件发出', () => {
    const dashboard = read('src/views/dashboard/index.vue');
    const dashCode = stripComments(dashboard);
    expect(dashCode).toMatch(/auth\.hasPermission\('statistics:view'\)/);
    // distributions 只应在有权限时调用
    expect(dashCode).toMatch(/hasPermission\('statistics:view'\)\s*\?\s*statisticsApi\.distributions\(\)/);

    const system = read('src/views/system/index.vue');
    const sysCode = stripComments(system);
    expect(sysCode).toMatch(/if \(auth\.hasPermission\('audit:view'\)\) loadAudit\(\)/);
    expect(sysCode).toMatch(/if \(auth\.hasPermission\('dashboard:view'\)\) loadDicts\(\)/);
  });

  it('危险操作确认：家庭移除成员、用户启停用都必须先 ElMessageBox.confirm', () => {
    const family = read('src/views/family/index.vue');
    expect(family).toMatch(/async function removeMember[\s\S]*?ElMessageBox\.confirm/);
    // 确认文案要含成员姓名
    expect(family).toMatch(/ElMessageBox\.confirm\(\s*`[^`]*\$\{memberName/);

    const user = read('src/views/user/index.vue');
    expect(user).toMatch(/async function toggleUser[\s\S]*?ElMessageBox\.confirm/);
    expect(user).toContain("import { ElMessage, ElMessageBox } from 'element-plus'");
  });
});
