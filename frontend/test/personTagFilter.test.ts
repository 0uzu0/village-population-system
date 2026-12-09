import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 人口档案「人员标签」筛选的守卫测试（静态断言）。
 *
 * 这项功能横跨四处：query 初值、fields 映射、模板控件、reset 归零。
 * 缺任何一处都不会编译报错，只会表现成：
 *  - 筛完进详情页再返回，标签条件没了（fields 漏了 → 地址栏不带）；
 *  - 点了重置，列表还是只剩那几个标签的人（reset 漏了 → 条件没清）；
 *  - 选了标签列表不动（控件没接 @change → 没重新查询）。
 * 这几种都只在运行时坑用户，所以用源码断言钉住，回退即红。
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

/** 去掉注释后再做断言，避免注释里解释「为什么这么写」的示例代码把断言坑掉 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const SRC = stripComments(read('src/views/person/index.vue'));

/** 截取从某段标记开始的一段源码，用于把断言限定在「这个控件 / 这个对象」里 */
function sliceFrom(src: string, needle: string, len: number): string {
  const at = src.indexOf(needle);
  expect(at).toBeGreaterThan(-1);
  return src.slice(at, at + len);
}

describe('人口档案：人员标签筛选', () => {
  it('query 初值含 tagIds / tagMode（默认无标签 + 任一）', () => {
    const initial = sliceFrom(SRC, 'initial: () => ({', 400);
    expect(initial).toMatch(/tagIds:\s*\[\]\s*as number\[\]/);
    expect(initial).toMatch(/tagMode:\s*'ANY'/);
  });

  it('fields 把 tagIds 声明为 numberArray（buildParams 才会转成逗号串）', () => {
    expect(SRC).toMatch(/\{\s*key:\s*'tagIds',\s*type:\s*'numberArray'\s*\}/);
    // tagMode 必须带白名单解析：地址栏里被手工改过的非法值不能原样发给后端（会变 400）
    expect(SRC).toMatch(/\{\s*key:\s*'tagMode'[\s\S]{0,200}?parse:/);
  });

  it('模板：多选下拉绑定 query.tagIds，选项复用页面已有的 personTags', () => {
    const block = sliceFrom(SRC, 'v-model="query.tagIds"', 700);
    expect(block).toContain('multiple');
    expect(block).toContain('filterable');
    expect(block).toContain('collapse-tags');
    expect(block).toContain('collapse-tags-tooltip');
    expect(block).toContain('clearable');
    expect(block).toContain('placeholder="人员标签"');
    // 选项直接来自 personTags（页面已为「批量打标签」加载过），不额外发请求
    expect(block).toContain('v-for="t in personTags"');
    // 选了标签必须真的重新查询，否则列表纹丝不动
    expect(block).toContain('@change="onTagsChange"');
    expect(SRC).toMatch(/function onTagsChange[\s\S]{0,200}?doSearch\(\)/);
    // 标签字典只加载一次：加筛选不应再新增一条 tagApi.definitions 请求
    expect(SRC.match(/tagApi\.definitions\(/g)?.length).toBe(1);
  });

  it('模板：匹配方式下拉只在选了两个以上标签时出现', () => {
    const block = sliceFrom(SRC, 'v-if="query.tagIds.length > 1"', 400);
    expect(block).toContain('v-model="query.tagMode"');
    expect(block).toContain('value="ANY"');
    expect(block).toContain('value="ALL"');
  });

  it('reset() 清空 tagIds 并把 tagMode 归位 ANY', () => {
    const reset = sliceFrom(SRC, 'function resetQuery()', 500);
    expect(reset).toContain('resetQueryState()');
    expect(reset).toMatch(/query\.tagIds = \[\]/);
    expect(reset).toMatch(/query\.tagMode = 'ANY'/);
    // 重置后要重新查询，否则页面上条件清了、列表还是旧的
    expect(reset).toContain('load()');
  });
});
