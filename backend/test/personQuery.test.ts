import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { buildPersonListQuery, listQuerySchema } from '../src/services/personQuery';

const exportSrc = fs.readFileSync(path.join(__dirname, '../src/modules/excel/export.ts'), 'utf8');

/** 人员列表查询构建：重点盯新条件的口径与参数安全（全部走占位符） */
describe('buildPersonListQuery', () => {
  it('空条件默认按 id 升序，只拼在册过滤', () => {
    const q = listQuerySchema.parse({});
    const { whereSql, params, orderBy, direction } = buildPersonListQuery(q);
    expect(whereSql).toBe("1=1 AND p.status IN ('NORMAL','MOVED_IN')");
    expect(params).toEqual([]);
    expect(orderBy).toBe('p.id');
    expect(direction).toBe('ASC');
  });

  it('keyword 匹配姓名/身份证/手机号/户籍地址/居住地址，编码字段走归一化表达式', () => {
    const q = listQuerySchema.parse({ keyword: '张三' });
    const { whereSql, params } = buildPersonListQuery(q);
    expect(whereSql).toContain('p.name LIKE ?');
    expect(whereSql).toContain('p.id_card');
    expect(whereSql).toContain('p.phone');
    expect(whereSql).toContain('p.phone_backup');
    expect(whereSql).toContain('p.hukou_address LIKE ?');
    expect(whereSql).toContain('p.live_address LIKE ?');
    // 身份证/手机号是 REPLACE 链表达式（全角折半角），不是裸列
    expect(whereSql).toContain('REPLACE(');
    expect(whereSql).not.toContain('p.id_card LIKE ?');
    expect(params).toEqual(['%张三%', '%张三%', '%张三%', '%张三%', '%张三%', '%张三%']);
  });

  it('身份证号全角 X 归一：全角Ｘ 输入按半角 X 去查（现场报过搜不到）', () => {
    const q = listQuerySchema.parse({ keyword: '11010519491231002Ｘ' });
    const { params } = buildPersonListQuery(q);
    expect(params[1]).toBe('%11010519491231002X%');
  });

  it('拼音首字母与 6 列在同一个 OR 组内（zs 才能搜到张三）', () => {
    const q = listQuerySchema.parse({ keyword: 'zs' });
    const { whereSql } = buildPersonListQuery(q);
    expect(whereSql).toContain(' OR p.name_pinyin LIKE ?');
    expect(whereSql).not.toContain(') AND p.name_pinyin');
  });

  it('keyword 与网格/村庄条件可叠加', () => {
    const q = listQuerySchema.parse({ keyword: '李', gridId: 3, villages: '艾园村' });
    const { whereSql, params } = buildPersonListQuery(q);
    expect(whereSql).toContain('p.name LIKE ?');
    expect(whereSql).toContain('p.grid_id = ?');
    expect(whereSql).toContain('p.village IN (?)');
    expect(params).toHaveLength(8); // 6（keyword）+ 1 + 1
  });

  it('activeOnly 默认开启：未指定 status 时排除死亡/迁出', () => {
    const q = listQuerySchema.parse({});
    const { whereSql } = buildPersonListQuery(q);
    expect(whereSql).not.toBe('1=1'); // 会拼上 activeSql
  });

  it('activeOnly=false 且无 status 时不拼在册过滤', () => {
    const q = listQuerySchema.parse({ activeOnly: 'false' });
    const { whereSql } = buildPersonListQuery(q);
    expect(whereSql).toBe('1=1');
  });

  it('villages 多选按 IN 匹配（逗号分隔，忽略空段）', () => {
    const q = listQuerySchema.parse({ villages: '艾园村,李家村,' });
    const { whereSql, params } = buildPersonListQuery(q);
    expect(whereSql).toContain('p.village IN (?,?)');
    expect(params).toContain('艾园村');
    expect(params).toContain('李家村');
    expect(params).toHaveLength(2);
  });

  it('sortBy 走白名单：非白名单字段回退 p.id，防注入', () => {
    const q = listQuerySchema.parse({ sortBy: '(SELECT 1)', sortOrder: 'desc' });
    const { orderBy, direction } = buildPersonListQuery(q);
    expect(orderBy).toBe('p.id');
    expect(direction).toBe('DESC');
  });
});

/** 导出 /excel/export 与人员列表必须同口径（历史踩坑：筛完导出是另一批人） */
describe('excel 导出与人员列表口径一致', () => {
  it('导出 keyword 口径与列表一致：共用 buildKeywordFilter，不再各写一份 OR 串', () => {
    expect(exportSrc).toContain('buildKeywordFilter(body.keyword)');
    expect(exportSrc).not.toContain('p.name LIKE ? OR p.id_card LIKE ?');
  });

  it('导出支持 villages 多选筛选（列表有、导出也必须有）', () => {
    expect(exportSrc).toContain('villages: z.string().max(512).optional()');
    expect(exportSrc).toContain('p.village IN (');
  });
});
