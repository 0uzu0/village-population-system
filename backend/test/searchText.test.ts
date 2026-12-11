import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { normalizeSearchText, normalizedCodeColumn } from '../src/utils/searchText';
import { validateIdCard } from '../src/utils/idcard';

const src = (rel: string) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

/** 现场问题：身份证号里带 X 的人在列表里搜不到（库里半角 X，输入法打出全角 Ｘ） */
describe('normalizeSearchText 输入侧归一', () => {
  it('全角字母数字折成半角', () => {
    expect(normalizeSearchText('32010219900101123Ｘ')).toBe('32010219900101123X');
    expect(normalizeSearchText('１３８００００００００')).toBe('13800000000');
  });

  it('去掉半角与全角空白（从微信/Excel 粘号码常带空格）', () => {
    expect(normalizeSearchText(' 320102 19900101123X ')).toBe('32010219900101123X');
    expect(normalizeSearchText('320102\u300019900101123X')).toBe('32010219900101123X');
  });

  it('中文原样保留；null/undefined 归一成空串', () => {
    expect(normalizeSearchText('张三')).toBe('张三');
    expect(normalizeSearchText(null)).toBe('');
    expect(normalizeSearchText(undefined)).toBe('');
  });
});

describe('normalizedCodeColumn 库内数据归一', () => {
  it('生成 REPLACE 链，把全角数码与 Ｘ 都折成半角', () => {
    const expr = normalizedCodeColumn('p.id_card');
    // 列名在最内层，外面一层层套 REPLACE
    expect(expr.startsWith('REPLACE(REPLACE(')).toBe(true);
    expect(expr).toContain('REPLACE(p.id_card');
    expect(expr).toContain("'Ｘ', 'X'");
    expect(expr).toContain("'０', '0'");
    expect(expr).toContain("'９', '9'");
    expect(expr.endsWith(')')).toBe(true);
  });

  it('列名原样保留在最内层，调用方只传代码常量', () => {
    expect(normalizedCodeColumn('ip.id_card')).toContain('REPLACE(ip.id_card');
  });
});

describe('写入口径与检索口径配套', () => {
  it('全角 Ｘ、中间带空格也判合法，且统一归一成半角大写落库', () => {
    const full = validateIdCard('11010519491231002Ｘ');
    expect(full.valid).toBe(true);
    expect(full.normalized).toBe('11010519491231002X');

    const spaced = validateIdCard('110105 19491231002x');
    expect(spaced.valid).toBe(true);
    expect(spaced.normalized).toBe('11010519491231002X');
  });

  it('关键人群检索复用列表口径，不再把拼音条件拼成 AND', () => {
    const keygroup = src('src/modules/keygroup.ts');
    expect(keygroup).toContain('buildKeywordFilter(q.keyword)');
    expect(keygroup).not.toContain('p.name_pinyin LIKE ?');
  });

  it('待核查检索对「原样落库」的身份证号做宽度归一', () => {
    const pending = src('src/modules/pending.ts');
    expect(pending).toContain("normalizedCodeColumn('ip.id_card')");
  });
});
