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
 * 4. 撤销必须用 NULL 安全比较（SQLite 的 `IS`）比较旧值，否则「把空改成空」会被误判成没改过；
 * 5. 执行与撤销都要写 person_change_log，否则事后查不出是谁改的。
 */
import { describe, it, expect, afterAll } from 'vitest';
import os from 'os';
import fs from 'fs';
import path from 'path';
import type ExcelJS from 'exceljs';

const ROOT = path.resolve(__dirname, '../..');
const FILE = path.join(ROOT, 'backend/src/modules/excel/importUpdate.ts');
const src = fs.readFileSync(FILE, 'utf8');
const indexSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/excel/index.ts'), 'utf8');

/**
 * 抽出路由处理体（从路由声明到下一个 router. 声明），避免匹配到别的段落。
 * 参数是**带引号的路径字面量**：prettier 会把长路由拆成多行（router.post( 换行 '/path',），
 * 直接按 `router.post('/path'` 找会找不到，所以先定位路径、再回退到它前面的 router.。
 */
function routeBody(routePath: string): string {
  expect(routePath.startsWith("'"), '路径要传带引号的字面量').toBe(true);
  const start = src.indexOf(routePath);
  expect(start, `找不到路由 ${routePath}`).toBeGreaterThan(-1);
  const declStart = src.lastIndexOf('router.', start);
  const next = src.indexOf('\nrouter.', start + 1);
  return src.slice(declStart, next === -1 ? src.length : next);
}

describe('更新导入：路由与权限', () => {
  const routes = [
    "'/import-update/preview'",
    "'/import-update/apply'",
    "'/import-update/:id/undo'",
    "'/import-update/batches/:id/export'",
    "'/import-update/batches'",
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
    expect(routeBody("'/import-update/preview'")).toContain('safeUnlink(req.file.path)');
  });
});

describe('更新导入：字段白名单', () => {
  // 白名单块到「只报差异、不写库的字段」注释为止（UPDATABLE_FIELDS 带显式类型，不再以 `] as const;` 收尾）
  const allow = src.slice(src.indexOf('export const UPDATABLE_FIELDS'), src.indexOf('/** 只报差异、不写库的字段'));

  it('只允许 9 个字段（含 V036 入伍/退伍时间与系统内身份类别）', () => {
    const fields = Array.from(allow.matchAll(/field: '([a-z_]+)'/g)).map((m) => m[1]);
    expect(fields).toEqual([
      'phone', 'phone_backup', 'hukou_address', 'live_address', 'village', 'grid_id',
      'enlist_date', 'discharge_date', 'preferential_identity',
    ]);
  });

  it('家庭编号 / 与户主关系 / 人员状态不在可更新白名单里', () => {
    // 前两个要动 family_member 关系表，人员状态有「批量改状态」入口（带撤销），
    // 从 Excel 直写会绕过它们的一致性校验
    expect(allow).not.toContain('family_id');
    expect(allow).not.toContain('relation');
    expect(allow).not.toContain('status');
  });

  it('执行时再校验一次字段白名单（前端传什么都不能越界）', () => {
    const apply = routeBody("'/import-update/apply'");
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
  const apply = routeBody("'/import-update/apply'");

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
  const undo = routeBody("'/import-update/:id/undo'");

  it('只允许撤销已执行且在 30 天窗口内的批次', () => {
    expect(undo).toContain("batch.status !== 'APPLIED'");
    expect(undo).toContain('UNDO_WINDOW_DAYS');
    expect(undo).toContain('UNDO_WINDOW_EXPIRED');
  });

  it('按格 CAS 还原：用 IS 而不是 =，避免「空改成空」被误判', () => {
    expect(undo).toContain('${def.dbColumn} IS ?');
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
    expect(src).toContain("if (plan.changes.length || plan.tagAdds.length) plan.action = 'UPDATE';");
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
    expect(sql).toMatch(/UNIQUE\s*\(`batch_no`\)/);
    expect(sql).toContain('PRIMARY KEY (`batch_id`)');
  });

  it('迁移由 migrate.ts 按文件名自动发现，不需要手工登记', () => {
    const migrate = fs.readFileSync(path.join(ROOT, 'backend/src/db/migrate.ts'), 'utf8');
    expect(migrate).toContain('readdirSync(MIGRATIONS_DIR)');
    expect(migrate).toContain('/^V\\d+__.+\\.sql$/');
  });
});

/**
 * 更新导入的「读表 / 模板 / 导出」（v2.8.7）。
 *
 * 现场原话：「有冲突，跳过，未在系统中提供 excel 图表供我下载重新导入」。
 * 冲突行只出现在网页上，几十上百条既看不完也改不完，于是补两件事：
 * 1. 更新导入自己的列集（9 列），不再强迫用户按 14 列人员模板填；
 * 2. 把预检结果导成 Excel（原表 + 行号/判定/原因），改完整份回传。
 * 这里守的是「导出能被自己读回去」——模板列集与读表列集必须是同一份常量。
 */
describe('更新导入：列集、模板与导出', () => {
  const sharedSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/excel/shared.ts'), 'utf8');
  const templateSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/excel/template.ts'), 'utf8');
  const previewBody = routeBody("'/import-update/preview'");
  const exportBody = routeBody("'/import-update/batches/:id/export'");

  it('更新列集是 13 列：身份/联系字段 + 重点人群标签列', () => {
    const block = sharedSrc.slice(
      sharedSrc.indexOf('export const UPDATE_IMPORT_COLUMNS'),
      sharedSrc.indexOf('export const UPDATE_REQUIRED_COLUMNS')
    );
    for (const col of [
      '姓名',
      '身份证号',
      '性别',
      '出生日期',
      '手机号',
      '备用手机号',
      '户籍地址',
      '实际居住地址',
      '所属村庄',
      '网格编号',
      '人员类别',
      '依据/备注',
      '生效日期',
    ]) {
      expect(block, `列集缺 ${col}`).toContain(`'${col}'`);
    }
    expect(sharedSrc).toContain("export const UPDATE_REQUIRED_COLUMNS = ['姓名', '身份证号']");
  });

  it('预检按更新列集读表（不再套用 14 列人员模板）', () => {
    expect(previewBody).toContain(
      'readRowsByColumns(req.file.path, UPDATE_IMPORT_COLUMNS, UPDATE_REQUIRED_COLUMNS, {'
    );
    // 旧 5 列名单模板缺「性别/手机号」等列：必须严格按表头读，缺列按空，不能按位置读到别的列
    expect(previewBody).toContain('strictHeader: true');
    expect(previewBody).not.toContain('readRows(req.file.path)');
  });

  it('模板下载端点用的是同一份列集', () => {
    expect(templateSrc).toContain("router.get('/template/update'");
    expect(templateSrc).toContain('UPDATE_IMPORT_COLUMNS.map((c)');
  });

  it('模板同时含重点人群列，一份名单可两用', () => {
    expect(templateSrc).toContain('人员类别');
    expect(templateSrc).toContain('依据/备注');
    expect(templateSrc).toContain('生效日期');
  });

  it('导出走 plan_json，不重读已删除的临时文件', () => {
    expect(exportBody).toContain('plan_json');
    expect(exportBody).not.toContain('req.file');
  });

  it('导出带判定/原因附注，且身份证列按文本格式写', () => {
    // 工作簿构造已抽成纯函数 buildUpdatePreviewWorkbook，断言落在它身上（往返测试见文末）
    for (const col of ['行号', '判定', '原因']) expect(src).toContain(`header: '${col}'`);
    expect(src).toContain("getColumn('身份证号').numFmt = '@'");
    expect(exportBody).toContain('buildUpdatePreviewWorkbook(plan)');
    expect(exportBody).toContain('filename*=UTF-8');
  });

  it('预检时为每行留下原始值，改完回传不用重填', () => {
    expect(src).toContain('raw?: Record<string, string>');
    expect(src).toContain('raw: pickRaw(row)');
    expect(src).toContain('UPDATE_IMPORT_COLUMNS.map((c) => [c, normText(row[c])])');
  });
});

/**
 * 导出能被自己读回（往返测试）。
 *
 * 只用静态扫描守不住「导出的表长得对」：列顺序、附注列、身份证文本格式任一处错了，
 * 用户拿到文件改完传回来还是失败。这里直接构造工作簿 → 写临时文件 → 用同一条读表
 * 通道读回，断言值与列名都对得上。
 */
describe('更新导入：模板与导出结果的往返', () => {
  const tmp = path.join(os.tmpdir(), `upd_roundtrip_${process.pid}`);

  async function writeTemp(wb: ExcelJS.Workbook, name: string): Promise<string> {
    const file = path.join(tmp, name);
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(file, Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer));
    return file;
  }

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('模板按更新列集读回：示例行原样落地，附注表不影响解析', async () => {
    const { buildUpdateTemplateWorkbook } = await import('../src/modules/excel/template');
    const { readRowsByColumns, UPDATE_IMPORT_COLUMNS, UPDATE_REQUIRED_COLUMNS } =
      await import('../src/modules/excel/shared');
    const file = await writeTemp(buildUpdateTemplateWorkbook(), 'template.xlsx');
    const rows = await readRowsByColumns(file, UPDATE_IMPORT_COLUMNS, UPDATE_REQUIRED_COLUMNS);
    expect(rows).toHaveLength(1);
    expect(rows[0]['姓名']).toBe('张三');
    expect(rows[0]['身份证号']).toBe('320102199001011234');
    expect(rows[0]['所属村庄']).toBe('幸福村');
    expect(rows[0]['网格编号']).toBe('G001');
  }, 20000);

  it('导出的预检结果读回来只剩更新列集，判定/原因/行号被忽略', async () => {
    const { buildUpdatePreviewWorkbook } = await import('../src/modules/excel/importUpdate');
    const { readRowsByColumns, UPDATE_IMPORT_COLUMNS, UPDATE_REQUIRED_COLUMNS } =
      await import('../src/modules/excel/shared');
    const plan = [
      {
        rowNo: 3,
        action: 'UPDATE',
        name: '张三',
        idCard: '320102199001011234',
        changes: [],
        ignored: [],
        target: {},
        before: {},
        raw: { 姓名: '张三', 身份证号: '320102199001011234', 手机号: '13800000001', 所属村庄: '幸福村' },
      },
      {
        rowNo: 9,
        action: 'CONFLICT',
        name: '李四',
        idCard: '320102197508084321',
        reason: '手机号格式不对',
        changes: [],
        ignored: [],
        target: {},
        before: {},
        raw: { 姓名: '李四', 身份证号: '320102197508084321' },
      },
    ] as any;
    const file = await writeTemp(buildUpdatePreviewWorkbook(plan), 'preview.xlsx');
    const rows = await readRowsByColumns(file, UPDATE_IMPORT_COLUMNS, UPDATE_REQUIRED_COLUMNS);
    expect(rows).toHaveLength(2);
    expect(rows[0]['手机号']).toBe('13800000001');
    expect(rows[1]['姓名']).toBe('李四');
    expect(Object.keys(rows[0])).not.toContain('判定');
    expect(Object.keys(rows[0])).not.toContain('原因');
  }, 20000);
});

/**
 * 重点人群名单导入并入更新导入（v2.9.1）。
 *
 * 守的是合并后的几条边界：只打标签的批次 fields 可以为空；标签必须和字段同一事务、
 * 有撤销快照；互斥标签只跳过不替换；旧 5 列名单仍能读（严格按表头、缺列按空）。
 */
describe('更新导入：重点人群标签合并', () => {
  const apply = routeBody("'/import-update/apply'");
  const undo = routeBody("'/import-update/:id/undo'");

  it('预检解析人员类别，并支持默认类别与生效方式', () => {
    expect(src).toContain('resolveTagEntries(tagText, ctx.tagDict)');
    expect(src).toContain("applyMode: z.enum(['ACTIVE', 'AUDIT'])");
    expect(src).toContain('tagAdds');
    expect(src).toContain('tagSkips');
    expect(src).toContain('未填写人员类别，且未选择默认类别');
  });

  it('执行可只打标签（fields 为空），并与字段写入同一事务', () => {
    expect(src).toContain('fields: z.array(z.string()).default([])');
    expect(src).toContain('applyTags: z.boolean().default(true)');
    expect(apply).toContain('tagTargets');
    expect(apply).toContain('INSERT INTO person_tag');
    expect(apply).toContain('tags_json');
    expect(apply).toContain('tag_added_count');
    expect(apply).toContain('withTransaction(');
  });

  it('互斥标签只跳过并说明原因，不自动替换已有标签', () => {
    expect(src).toContain('未自动替换');
    expect(src).toContain('人员已持有该标签');
    expect(src).toContain('人口归属标签按口径跳过');
    expect(src).not.toContain('deactivateGroupPeers');
  });

  it('撤销只停用本批插入且状态未变的标签（有 CAS）', () => {
    expect(undo).toContain('tags_json');
    expect(undo).toContain("UPDATE person_tag SET status = 'INACTIVE'");
    expect(undo).toContain('WHERE id = ? AND person_id = ? AND status = ?');
    expect(undo).toContain('tagsRemoved');
  });

  it('V035 迁移为批次/快照补标签列', () => {
    const sql = fs.readFileSync(
      path.join(ROOT, 'backend/src/db/migrations/V035__merge_keygroup_into_update.sql'),
      'utf8'
    );
    expect(sql).toContain('ALTER TABLE `excel_update_batch` ADD COLUMN `tag_added_count`');
    expect(sql).toContain('ALTER TABLE `excel_update_backup` ADD COLUMN `tags_json`');
  });
});
