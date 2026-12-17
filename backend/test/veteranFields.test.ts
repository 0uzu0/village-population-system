import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { normalizeVeteranMonth, normalizePreferentialIdentity } from '../src/modules/excel/importUpdate';
import {
  PREFERENTIAL_IDENTITIES,
  parsePreferentialIdentity,
  preferentialLabel,
} from '../src/utils/preferential';

/**
 * 退役军人与优抚对象补充字段（V036）：
 * 1) 入伍时间 / 退伍时间按填表说明精确到月，源表混着 Excel 日期、中文年月、纯数字；
 * 2) 优抚对象「系统内身份类别」用字典码入库，导入时把源表带序号的中文归一成字典码。
 */

describe('V036：入伍时间 / 退伍时间归一化到月', () => {
  it.each([
    ['1975年01月', '1975-01'],
    ['1975年1月', '1975-01'],
    ['1975/1', '1975-01'],
    ['1975-1', '1975-01'],
    ['1975.01', '1975-01'],
    ['1975-01-01', '1975-01'],
    ['1975/1/15', '1975-01'],
    ['197501', '1975-01'],
    ['19750115', '1975-01'],
    ['１９７５年０１月', '1975-01'],
    ['1975 年 1 月', '1975-01'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeVeteranMonth(input)).toEqual({ value: expected });
  });

  it('Excel 日期序列号按 1900 日期系统换算（27395 = 1975-01-01）', () => {
    expect(normalizeVeteranMonth('27395')).toEqual({ value: '1975-01' });
    expect(normalizeVeteranMonth('27395.5')).toEqual({ value: '1975-01' });
  });

  it('认不出来的写法报错并带原文，不猜着写库', () => {
    for (const bad of ['abc', '1975', '1975-13', '75-01', '2025年']) {
      const r = normalizeVeteranMonth(bad);
      expect('error' in r, `${bad} 应判错`).toBe(true);
      if ('error' in r) expect(r.error).toContain(bad);
    }
  });
});

describe('V036：系统内身份类别（优抚类别）归一化', () => {
  it('源表带序号的中文归一成字典码', () => {
    expect(normalizePreferentialIdentity('1.残疾军人')).toEqual({ value: 'DISABLED' });
    expect(normalizePreferentialIdentity('5.烈士遗属')).toEqual({ value: 'MARTYR_FAMILY' });
    expect(normalizePreferentialIdentity('7.病故军人遗属')).toEqual({ value: 'MARTYR_ILLNESS_FAMILY' });
    expect(normalizePreferentialIdentity('9.在乡复员人员')).toEqual({ value: 'DEMOBILIZED' });
    expect(normalizePreferentialIdentity('10.带病回乡军人')).toEqual({ value: 'RETURNED_SICK' });
    expect(normalizePreferentialIdentity('11.参战退役人员')).toEqual({ value: 'COMBAT_PARTICIPANT' });
    expect(normalizePreferentialIdentity('13.60周岁以上农村籍退役士兵')).toEqual({ value: 'RURAL_VETERAN_60' });
    expect(normalizePreferentialIdentity('14.部分老年烈子女')).toEqual({ value: 'MARTYR_CHILD' });
  });

  it('直接写中文或字典码也能认', () => {
    expect(normalizePreferentialIdentity('残疾军人')).toEqual({ value: 'DISABLED' });
    expect(normalizePreferentialIdentity('DISABLED')).toEqual({ value: 'DISABLED' });
    expect(normalizePreferentialIdentity('伤残人员')).toEqual({ value: 'DISABLED' });
    expect(normalizePreferentialIdentity('带病回乡退伍军人')).toEqual({ value: 'RETURNED_SICK' });
    expect(normalizePreferentialIdentity('参战参试人员')).toEqual({ value: 'COMBAT_PARTICIPANT' });
    expect(normalizePreferentialIdentity('烈士子女')).toEqual({ value: 'MARTYR_CHILD' });
  });

  it('「无 / 17.无」视为未填（skip），不覆盖库里已有值', () => {
    for (const empty of ['', '  ', '无', '17.无', '否', '非优抚对象']) {
      expect(normalizePreferentialIdentity(empty), empty).toEqual({ skip: true });
    }
  });

  it('口径外的写法判冲突并给原文', () => {
    const r = normalizePreferentialIdentity('3.神秘类别');
    expect('error' in r).toBe(true);
    if ('error' in r) expect(r.error).toContain('3.神秘类别');
  });

  it('字典码与中文可互查', () => {
    expect(preferentialLabel('DISABLED')).toBe('残疾军人');
    expect(preferentialLabel('MARTYR_CHILD')).toBe('部分老年烈士子女');
    expect(preferentialLabel(null)).toBe('');
    expect(preferentialLabel('UNKNOWN_X')).toBe('UNKNOWN_X');
    expect(parsePreferentialIdentity('  1.残疾军人 ')).toEqual({ kind: 'code', code: 'DISABLED' });
  });
});

describe('V036 迁移文件', () => {
  const sql = readFileSync(resolve(__dirname, '../src/db/migrations/V036__veteran_preferential_fields.sql'), 'utf8');

  it('给 person 追加三列且允许 NULL', () => {
    for (const col of ['enlist_date', 'discharge_date', 'preferential_identity']) {
      expect(sql).toContain(`ALTER TABLE \`person\` ADD COLUMN \`${col}\` TEXT DEFAULT NULL`);
    }
  });

  it('字典候选值与代码里的口径一致（文案与字典码两处不漂移）', () => {
    for (const item of PREFERENTIAL_IDENTITIES) {
      expect(sql, `${item.code} 缺字典行`).toContain(`('preferential_identity','${item.label}','${item.code}'`);
    }
    const rows = sql.match(/\('preferential_identity','[^']+','[A-Z0-9_]+'/g) ?? [];
    expect(rows.length).toBe(PREFERENTIAL_IDENTITIES.length);
  });
});
