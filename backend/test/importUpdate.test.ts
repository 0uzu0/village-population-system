/**
 * 批量「更新导入」守卫（v2.8.4）。
 *
 * 背景：POST /api/excel/import 只做新增，身份证已存在就整行失败；现场核对回来的
 * 名单大部分是「已有的人改了手机号/地址」，几千行不可能逐条手改。于是新增
 * /api/excel/import-update/* 通道：预检 → 执行 → 30 天内可撤销。
 *
 * 这里守的是「批量写库不出事」的几条底线，逻辑本身靠代码评审，不靠单测：
 * 1. 四个端点都挂 excel:import 权限；
 * 2. 可更新字段只有 6 个，家庭编号/与户主关系/人员状态**不在**其中（它们各有
 *    正确入口，从 Excel 直写会绕过一致性校验）；
 * 3. 执行必须带乐观锁（WHERE row_version = ?），不能退化成无条件覆盖；
 * 4. 撤销必须用 `<=>` 比较旧值，否则「把空改成空」会被误判成没改过；
 * 5. 执行与撤销都要写 person_change_log，否则事后查不出是谁改的。
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '../..');
const FILE = path.join(ROOT, 'backend/src/modules/excel/importUpdate.ts');
const src = fs.readFileSync(FILE, 'utf8');
const indexSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/excel/index.ts'), 'utf8');

/** 抽出路由处理体（从路由声明到下一个 router. 声明），避免匹配到别的段落 */
function routeBody(routeLine: string): string {
  const start = src.indexOf(routeLine);
  expect(start, `找不到路由 ${routeLine}`).toBeGreaterThan(-1);
  const next = src.indexOf('\nrouter.', start + 1);
  return src.slice(start, next === -1 ? src.length : next);
}

describe('更新导入：路由与权限', () => {
  const routes = [
    "router.post('/import-update/preview'",
    "router.post('/import-update/apply'",
    "router.post('/import-update/:id/undo'",
    "router.get('/import-update/batches'",
  ];

  it.each(routes)('%s 存在且要求 excel:import 权限', (line) => {
    const body = routeBody(line);
    expect(body).toContain("requirePermission('excel:import')");
  });

  it('路由聚合入口挂载了 importUpdateRouter', () => {
    expect(indexSrc).toContain("import importUpdateRouter from './importUpdate'");
    expect(indexSrc).toContain('router.use(importUpdateRouter)');
  });

  it('预检结束后删除上传的临时文件（预检计划已落库，文件不再需要）', () => {
    expect(routeBody("router.post('/import-update/preview'")).toContain('safeUnlink(req.file.path)');
  });
});

describe('更新导入：字段白名单', () => {
  const allow = src.slice(src.indexOf('export const UPDATABLE_FIELDS'), src.indexOf('] as const;'));

  it('只允许 6 个字段', () => {
    const fields = Array.from(allow.matchAll(/field: '([a-z_]+)'/g)).map((m) => m[1]);
    expect(fields).toEqual(['phone', 'phone_backup', 'hukou_address', 'live_address', 'village', 'grid_id']);
  });

  it('家庭编号 / 与户主关系 / 人员状态不在可更新白名单里', () => {
    // 前两个要动 family_member 关系表，人员状态有「批量改状态」入口（带撤销），
    // 从 Excel 直写会绕过它们的一致性校验
    expect(allow).not.toContain('family_id');
    expect(allow).not.toContain('relation');
    expect(allow).not.toContain('status');
  });

  it('执行时再校验一次字段白名单（前端传什么都不能越界）', () => {
    const apply = routeBody("router.post('/import-update/apply'");
    expect(apply).toContain('FIELD_BY_NAME.has(f)');
    expect(apply).toContain('FIELD_NOT_UPDATABLE');
  });

  it('列名只能来自常量表，不能把请求参数拼进 SQL', () => {
    // dbColumn 来自 FIELD_BY_NAME.get(field)!，而不是 req.body 里的原始字符串
    expect(src).toContain('const def = FIELD_BY_NAME.get(field)!');
    expect(src).toContain('${def.dbColumn} = ?');
  });
});

describe('更新导入：执行', () => {
  const apply = routeBody("router.post('/import-update/apply'");

  it('带乐观锁，不会无条件覆盖预检之后的手工修改', () => {
    expect(apply).toContain('row_version = row_version + 1');
    expect(apply).toContain('AND row_version = ?');
    expect(apply).toContain('lockSkipped++');
  });

  it('只写本次勾选的字段，且整批在一个事务里', () => {
    expect(apply).toContain('fields.includes(f)');
    expect(apply).toContain('withTransaction(');
  });

  it('写变更记录与字段级快照（撤销的唯一依据）', () => {
    expect(apply).toContain('person_change_log');
    expect(apply).toContain('excel_update_backup');
  });

  it('批次状态不是 PREVIEW 就拒绝执行（防重复点）', () => {
    expect(apply).toContain("batch.status !== 'PREVIEW'");
  });

  it('失败时把批次标 FAILED，不留在「待执行」诱人重复点', () => {
    expect(apply).toContain("status = 'FAILED'");
  });

  it('同一批次有互斥锁，避免两个请求各写一遍', () => {
    expect(apply).toContain('acquireLock(body.batchId)');
    expect(apply).toContain('releaseLock(body.batchId, token)');
  });
});

describe('更新导入：撤销', () => {
  const undo = routeBody("router.post('/import-update/:id/undo'");

  it('只允许撤销已执行且在 30 天窗口内的批次', () => {
    expect(undo).toContain("batch.status !== 'APPLIED'");
    expect(undo).toContain('UNDO_WINDOW_DAYS');
    expect(undo).toContain('UNDO_WINDOW_EXPIRED');
  });

  it('按格 CAS 还原：用 <=> 而不是 =，避免「空改成空」被误判', () => {
    expect(undo).toContain('${def.dbColumn} <=> ?');
    expect(undo).not.toContain('AND ${def.dbColumn} = ?');
  });

  it('被后人改过的格子跳过，不覆盖别人的修改', () => {
    expect(undo).toContain('affectedRows ?? 0) === 0');
    expect(undo).toContain('skipped++');
  });

  it('撤销本身也写变更记录', () => {
    expect(undo).toContain('person_change_log');
    expect(undo).toContain('撤销批量更新导入');
  });
});

describe('更新导入：判定分支', () => {
  it('四个判定动作都在（更新/一致/冲突/跳过/未在系统中）', () => {
    expect(src).toContain("action: 'SKIPPED'");
    expect(src).toContain("action: 'CONFLICT'");
    expect(src).toContain("action: 'SAME'");
    expect(src).toContain("action: 'NEW'");
    // UPDATE 只由「有差异」推出，不单独赋值：没有差异就绝不能进执行分支
    expect(src).toContain("if (plan.changes.length) plan.action = 'UPDATE';");
  });

  it('身份字段不一致直接判冲突，不更新（改地址不能改到别人身上）', () => {
    expect(src).toContain('姓名不一致');
    expect(src).toContain('性别不一致');
    expect(src).toContain('出生日期不一致');
  });

  it('空单元格视为「本次没核对」，不清空库里已有的值', () => {
    // 判定逐字段时先 `if (!text) continue;`，若把空当清空，一次导入能抹掉几千人的手机号
    expect(src).toContain('if (!text) continue;');
  });

  it('网格编号解析不到就判冲突，不静默忽略', () => {
    expect(src).toContain('在系统中不存在');
  });

  it('同一文件里重复的身份证号，后一条跳过', () => {
    expect(src).toContain('已出现过同一身份证号');
  });

  it('预检明细每个分组最多回传 500 行，并给出 truncated 标记', () => {
    expect(src).toContain('PREVIEW_PAGE_SIZE = 500');
    expect(src).toContain('truncated');
  });
});

describe('更新导入：迁移', () => {
  const sql = fs.readFileSync(path.join(ROOT, 'backend/src/db/migrations/V034__excel_update_batch.sql'), 'utf8');

  it('三张表都建了（批次 / 逐行快照 / 批次锁）', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS `excel_update_batch`');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS `excel_update_backup`');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS `excel_update_lock`');
  });

  it('批次号唯一（幂等键），锁表主键是 batch_id（互斥）', () => {
    expect(sql).toContain('UNIQUE KEY `uk_eub_batch` (`batch_no`)');
    expect(sql).toContain('PRIMARY KEY (`batch_id`)');
  });

  it('迁移由 migrate.ts 按文件名自动发现，不需要手工登记', () => {
    const migrate = fs.readFileSync(path.join(ROOT, 'backend/src/db/migrate.ts'), 'utf8');
    expect(migrate).toContain('readdirSync(MIGRATIONS_DIR)');
    expect(migrate).toContain('/^V\\d+__.+\\.sql$/');
  });
});
