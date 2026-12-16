import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 「更新导入」tab 的守卫测试（静态断言）。
 *
 * 这项功能的风险全在「改错了也不会编译报错、只会在现场出事」这一类：
 *  - 接口路径写错 → 预检 404，用户以为文件格式不对；
 *  - 少了二次确认 → 点一下就把几千条正式档案覆盖掉；
 *  - 撤销不看状态与 30 天窗口 → 按钮点了必然失败，或者撤了不该撤的批次；
 *  - truncated 提示丢了 → 用户以为「将更新 500 条」就是全部，实际是 3000 条；
 *  - 大数组进深响应式 → 500 行 × 每行 changes/ignored 全被 Proxy 包一遍，页面卡死。
 * 所以用源码断言把这些点钉住，回退即红。
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

/** 去掉注释后再做断言，避免注释里解释「为什么这么写」的示例代码把断言坑掉 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const PAGE_RAW = read('src/views/excel/index.vue');
const PAGE = stripComments(PAGE_RAW);
const API = stripComments(read('src/api/index.ts'));

/** 截取从某段标记开始的一段源码，把断言限定在「这个函数 / 这个控件」里 */
function sliceFrom(src: string, needle: string, len: number): string {
  const at = src.indexOf(needle);
  expect(at, `源码里找不到锚点：${needle}`).toBeGreaterThan(-1);
  return src.slice(at, at + len);
}

/** 截取两个标记之间的源码，把断言严格限定在「这一个函数」里，不借到邻居的代码 */
function sliceBetween(src: string, startNeedle: string, endNeedle: string): string {
  const from = src.indexOf(startNeedle);
  const to = src.indexOf(endNeedle, from);
  expect(from, `源码里找不到起点：${startNeedle}`).toBeGreaterThan(-1);
  expect(to, `源码里找不到终点：${endNeedle}`).toBeGreaterThan(from);
  return src.slice(from, to);
}

describe('更新导入：接口契约', () => {
  it('excelApi 里有四个新方法，路径与后端契约一致', () => {
    expect(API).toMatch(/previewImportUpdate:\s*\(formData:\s*FormData\)\s*=>\s*post\('\/excel\/import-update\/preview'/);
    expect(API).toMatch(/applyImportUpdate:\s*\(data:\s*ApiPayload\)\s*=>\s*post\('\/excel\/import-update\/apply'/);
    // 撤销是按批次 id 走路径参数，不能写成 query 或 body
    expect(API).toMatch(/undoImportUpdate:\s*\(id:\s*number\)\s*=>\s*post\(`\/excel\/import-update\/\$\{id\}\/undo`\)/);
    expect(API).toMatch(/importUpdateBatches:\s*\(params:\s*ListParams\)\s*=>\s*get<PageResult>\('\/excel\/import-update\/batches'/);
  });
});

describe('更新导入：页面结构', () => {
  it('与重点人群导入合并为一个 tab，不再有独立的「更新导入」tab', () => {
    // v2.9.1：更新导入并入「重点人群与信息更新」，原来的两个 tab 只剩一个
    const pane = PAGE.indexOf('label="重点人群与信息更新"');
    expect(pane).toBeGreaterThan(-1);
    expect(PAGE.slice(pane, pane + 80)).toContain('name="keygroup"');
    expect(PAGE).not.toContain('label="更新导入"');
    expect(PAGE).not.toContain('name="update"');
    // 合并内容在「名单更新与打标签」模式下；专项台账仍是同一 tab 的另一模式
    expect(PAGE).toContain("v-if=\"kgMode === 'list'\"");
    expect(PAGE).toContain('名单更新与打标签');
    expect(PAGE).toContain('专项台账');
    // 顺序：合并 tab 仍在导出之前，原有 import/keygroup/export 三个 name 都在
    expect(pane).toBeLessThan(PAGE.indexOf('label="数据导出"'));
    for (const name of ['import', 'keygroup', 'export']) {
      expect(PAGE).toContain(`name="${name}"`);
    }
  });

  it('合并模式里有标签默认项、标签开关与批次标签列', () => {
    expect(PAGE).toContain('mergeForm.defaultCode');
    expect(PAGE).toContain('mergeForm.applyMode');
    expect(PAGE).toContain('onMergeSettingsChange');
    expect(PAGE).toContain('updForm.applyTags');
    expect(PAGE).toContain('tagAddedCount');
    // 预检请求要把默认类别与生效方式带给后端（否则标签计划按错的口径算）
    const preview = sliceBetween(PAGE, 'async function doPreviewUpdate', 'async function doApplyUpdate');
    expect(preview).toContain("fd.append('defaultCode'");
    expect(preview).toContain("fd.append('applyMode'");
    // 执行请求要带 applyTags，否则标签批次只勾标签时后端会以为 nothing to apply
    const apply = sliceBetween(PAGE, 'async function doApplyUpdate', 'async function undoUpdateBatch');
    expect(apply).toContain('applyTags: updForm.applyTags');
  });

  it('纯标签批次允许一个字段都不选，但没有标签时必须选字段', () => {
    expect(PAGE).toContain('const updCanApply = computed');
    expect(PAGE).toContain('updForm.fields.length > 0 || (updForm.applyTags && p.counts.tagAdd > 0)');
    expect(PAGE).toContain(':disabled="!updCanApply || !!applyResult"');
    // 点击执行前再判一次，不能只靠按钮 disabled（键盘/脚本仍可能触发）
    const apply = sliceBetween(PAGE, 'async function doApplyUpdate', 'async function undoUpdateBatch');
    expect(apply).toContain('!(updForm.applyTags && p.counts.tagAdd)');
  });

  it('六个白名单字段都在勾选区，且只认这六个', () => {
    const block = sliceFrom(PAGE, 'const UPDATE_FIELDS', 500);
    for (const key of ['phone', 'phone_backup', 'hukou_address', 'live_address', 'village', 'grid_id']) {
      expect(block).toMatch(new RegExp(`\\b${key}:`));
    }
    // 姓名 / 身份证号 / 家庭编号不能进白名单：改了这些就再也对不上人
    expect(block).not.toMatch(/\bname:|\bid_card:|\bfamily_id:|\bbirth_date:/);
    // 勾选框遍历同一个映射，不许在模板里手抄一份标签（否则映射加了字段、界面看不到）
    expect(PAGE).toMatch(/<el-checkbox[^>]*v-for="f in UPDATE_FIELD_LIST"[^>]*:value="f\.key"/);
  });
});

describe('更新导入：写库前的守卫', () => {
  it('点「确认更新」先弹二次确认，取消就什么都不写', () => {
    const fn = sliceBetween(PAGE, 'async function doApplyUpdate', 'async function undoUpdateBatch');
    const confirmAt = fn.indexOf('ElMessageBox.confirm(');
    const applyAt = fn.indexOf('excelApi.applyImportUpdate(');
    expect(confirmAt).toBeGreaterThan(-1);
    expect(applyAt).toBeGreaterThan(confirmAt); // 顺序即语义：确认在前，写库在后
    expect(fn).toMatch(/\}\s*catch\s*\{\s*return;/); // 取消直接 return，不往下执行
    // 全页只有这一个执行入口：别处再调一次就等于绕过确认
    expect(PAGE.match(/excelApi\.applyImportUpdate\(/g)?.length).toBe(1);
  });

  it('预检/执行期间按钮 loading，防止重复提交', () => {
    expect(PAGE).toMatch(/<el-button type="primary" :loading="previewing"/);
    expect(PAGE).toMatch(/:loading="applying"/);
    // previewing 必须在 await 之前置位，否则连点两次会发两次预检
    const fn = sliceBetween(PAGE, 'async function doPreviewUpdate', 'async function doApplyUpdate');
    expect(fn.indexOf('previewing.value = true')).toBeLessThan(fn.indexOf('await excelApi.previewImportUpdate'));
  });

  it('撤销按钮同时受「状态 APPLIED」与 30 天窗口约束', () => {
    const fn = sliceBetween(PAGE, 'function canUndoUpdate', 'async function doPreviewUpdate');
    expect(fn).toContain("row.status !== 'APPLIED'");
    expect(fn).toContain('UNDO_WINDOW_MS');
    expect(PAGE).toMatch(/const UNDO_WINDOW_MS = 30 \* 24 \* 60 \* 60 \* 1000;/);
    // 按钮的显示必须走这个判定函数，不能只看 status
    expect(PAGE).toMatch(/v-if="canUndoUpdate\(row\)"/);
    // 撤销同样要二次确认，并且要说清「之后被改过的格子会跳过」
    const undo = sliceBetween(PAGE, 'async function undoUpdateBatch', 'async function loadUpdateBatches');
    expect(undo.indexOf('ElMessageBox.confirm(')).toBeGreaterThan(-1);
    expect(undo.indexOf('ElMessageBox.confirm(')).toBeLessThan(undo.indexOf('excelApi.undoImportUpdate('));
    expect(PAGE_RAW).toContain('如果某格在那之后又被人改过，那一格会跳过不动');
  });

  it('truncated 为真时提示「只显示前 500 行」，且计数用完整数量', () => {
    expect(PAGE).toMatch(/const updGroupTruncated = computed\(\(\) => !!previewData\.value\?\.truncated\[updRowGroup\.value\]\)/);
    expect(PAGE).toMatch(/v-if="updGroupTruncated"/);
    expect(PAGE_RAW).toContain('只显示前 500 行，实际共');
    // 「实际共 N 条」取 counts 的完整数量，不能拿返回数组的 length 冒充
    expect(PAGE).toMatch(/const updGroupCount = computed[\s\S]{0,120}?counts\[updRowGroup\.value\]/);
  });

  it('大数组走 shallowRef，数量统一 toLocaleString 千分位', () => {
    expect(PAGE).toMatch(/const previewData = shallowRef<UpdatePreview \| null>\(null\)/);
    expect(PAGE).toMatch(/const applyResult = shallowRef<UpdateApplyResult \| null>\(null\)/);
    expect(PAGE).toMatch(/function fmtNum[\s\S]{0,140}?toLocaleString\('zh-CN'\)/);
  });
});
