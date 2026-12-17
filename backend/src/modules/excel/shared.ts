import path from 'path';
import fs from 'fs';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { query, execute } from '../../config/db';
import { AppError } from '../../utils/response';
import { env } from '../../config/env';
import { formatDate } from '../../utils/date';

// ===== 以下内容自 modules/excel.ts 机械搬迁，未改动逻辑 =====

// 上传目录
export const UPLOAD_DIR = path.resolve(env.uploadDir);
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) =>
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${path.extname(file.originalname)}`),
});
export const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === '.xlsx' || ext === '.xls') cb(null, true);
    else cb(new AppError('仅支持 .xlsx / .xls 文件', 400, 'INVALID_FILE_TYPE'));
  },
});

/**
 * 导入模板字段定义。
 * 第 12 列「备用手机号」为后加字段，旧的 11 列表格仍可正常导入，该列按空处理。
 *
 * 「户籍归属」「人员状态」是 v2.3 追加在**末尾**的两列（不能插在中间：
 * 按表头匹配时缺列会回退到模板位置取值，插中间会让旧模板的列整体错位）：
 * - 户籍归属：户籍人口 / 流动人口，空表示不打人口标签（导入结果会单独报数）；
 * - 人员状态：正常 / 迁入 / 迁出 / 死亡，空按「正常」处理。
 * 旧模板没有这两列时按空处理，行为与升级前一致。
 */
export const IMPORT_COLUMNS = [
  '姓名',
  '性别',
  '出生日期',
  '身份证号',
  '手机号',
  '户籍地址',
  '实际居住地址',
  '所属村庄',
  '网格编号',
  '家庭编号',
  '与户主关系',
  '备用手机号',
  '户籍归属',
  '人员状态',
];

/**
 * 重点人群名单导入模板列。
 * 与人口档案导入的区别：本导入不新建人员，只按身份证号（或唯一姓名）匹配已有人员并打标签。
 */
export const KEYGROUP_COLUMNS = ['姓名', '身份证号', '人员类别', '依据/备注', '生效日期'];

/**
 * 更新导入的列集：身份列 + 6 个可更新字段 + 3 个重点人群名单列。
 *
 * v2.9.1 起「重点人群名单导入」并进这里：一份名单可以同时更新联系信息和打重点人群标签，
 * 模板见 template.ts；旧的 9 列更新模板、5 列名单模板、14 列人员模板照样能读
 * （按表头匹配，缺列按空处理）。
 *
 * 为什么不复用整张人员模板（IMPORT_COLUMNS 14 列）：更新导入只改 6 个字段，
 * 家庭编号/与户主关系/人员状态不能从这里改，摆出来只会让人误以为可以改。
 */
export const UPDATE_IMPORT_COLUMNS = [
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
  // 退役军人与优抚对象补充字段（V036）：按填表说明精确到月，填 YYYY-MM
  '入伍时间',
  '退伍时间',
  '系统内身份类别',
  '人员类别',
  '依据/备注',
  '生效日期',
];

/** 更新导入必填的两列（性别/出生日期可缺，缺了就跳过一致性校验） */
export const UPDATE_REQUIRED_COLUMNS = ['姓名', '身份证号'];

/**
 * 内置别名：覆盖村务台账里的常见叫法（五保户/特困供养、低保户…）。
 * 仅作兜底补充——系统在「人口标签」里新增的标签会自动参与匹配
 * （按 编码 / 名称 / 别名 命中），无需改动这里的代码。
 */
export const KEYGROUP_ALIASES: Record<string, string[]> = {
  PARTY_MEMBER: ['党员', '中共党员', '共产党员', '正式党员'],
  PARTY_PROBATIONARY: ['预备党员', '中共预备党员'],
  LEAGUE_MEMBER: ['共青团员', '团员'],
  VETERAN: ['退役军人', '退伍军人', '退役', '退伍', '退役士兵'],
  PREFERENTIAL_OBJECT: ['优抚', '优抚对象', '抚恤', '优待'],
  LOW_INCOME_PERSON: ['低保', '低保对象', '低保户', '低收入'],
  EXTREME_POVERTY_PERSON: ['五保', '五保户', '特困', '特困供养', '特困人员', '特困供养对象'],
  DISABLED_PERSON: ['残疾', '残疾人', '持证残疾'],
  ELDERLY: ['老年人', '老人', '60岁以上', '老龄'],
  MINOR: ['未成年人', '未成年'],
};

/** 名单导入可识别的一条类别（来自 tag_definition） */
export interface KgTagEntry {
  id: number;
  code: string;
  name: string;
  enabled: boolean;
  needAudit: boolean;
  /** 互斥组（null = 不参与互斥）；合并导入的预检要据此判断「会不会顶掉已有标签」 */
  exclusiveGroup: string | null;
  /** 组内优先级，越小越优先 */
  exclusivePriority: number;
}

/**
 * 从标签定义表构建「类别词典」：编码、名称、别名、内置别名全部指向同一条定义。
 * 这样在「人口标签」中新增的标签，名单导入时即可按名称或编码填写，无需改代码。
 */
export async function loadKeyGroupTagDict(): Promise<Map<string, KgTagEntry>> {
  const rows = await query<any>(
    "SELECT id, code, name, alias, enabled, need_audit, exclusive_group, exclusive_priority FROM tag_definition WHERE object_type = 'PERSON'"
  );
  return loadKeyGroupTagDictFromRows(rows);
}

/** 纯函数版词典构建，便于单测覆盖（含停用标签，导入时另给提示） */
export function loadKeyGroupTagDictFromRows(rows: any[]): Map<string, KgTagEntry> {
  const dict = new Map<string, KgTagEntry>();
  const put = (token: any, entry: KgTagEntry) => {
    const k = String(token ?? '')
      .trim()
      .toLowerCase();
    if (k) dict.set(k, entry);
  };
  for (const r of rows) {
    const entry: KgTagEntry = {
      id: Number(r.id),
      code: String(r.code),
      name: String(r.name),
      enabled: !!r.enabled,
      needAudit: !!r.need_audit,
      exclusiveGroup: r.exclusive_group ? String(r.exclusive_group) : null,
      exclusivePriority: Number(r.exclusive_priority ?? 100),
    };
    put(r.code, entry);
    put(r.name, entry);
    String(r.alias || '')
      .split(/[,，、;；/|]/)
      .forEach((a: string) => put(a, entry));
    (KEYGROUP_ALIASES[entry.code.toUpperCase()] || []).forEach((a) => put(a, entry));
  }
  return dict;
}

/** 把「人员类别」单元格解析为标签定义；无法识别的部分原样返回供报错 */
export function resolveTagEntries(
  text: string,
  dict: Map<string, KgTagEntry>
): { defs: KgTagEntry[]; unknown: string[] } {
  const parts = String(text || '')
    .split(/[,，、;；/|]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const defs: KgTagEntry[] = [];
  const unknown: string[] = [];
  for (const p of parts) {
    const hit = dict.get(p.toLowerCase());
    if (hit) {
      if (!defs.some((d) => d.id === hit.id)) defs.push(hit);
    } else if (!unknown.includes(p)) {
      unknown.push(p);
    }
  }
  return { defs, unknown };
}

/** 词典中所有可填写的类别名（用于报错提示与模板说明） */
export function kgTagLabels(dict: Map<string, KgTagEntry>): string[] {
  return [...new Set([...dict.values()].map((d) => d.name))];
}

// ===== 上传文件的真实格式识别 =====
//
// 为什么要在进 ExcelJS 之前先认格式：`wb.xlsx.readFile()` 遇到「是合法 zip、
// 但没有 xl/workbook.xml」的文件**不抛错**，而是返回一个 worksheets 为空的
// workbook，随后的 `ws.getRow(1)` 直接
// `TypeError: Cannot read properties of undefined (reading 'getRow')` ——
// 用户看到「服务器内部错误」，真正的原因（他传的是 .zip / .docx / 网页另存的表格，
// 只是扩展名叫 .xlsx）一个字都没露出来。先认格式，再决定读不读。
//
// 扩展名完全不可信：Excel / WPS / 浏览器 / 微信传文件都可能改名。
// 判断只看文件头 + zip 中央目录里的条目名（条目名不压缩，直接搜字节就够）。

export type ExcelKind = 'XLSX' | 'XLSB' | 'DOCX' | 'PPTX' | 'ZIP' | 'OLE2' | 'XML' | 'TEXT' | 'EMPTY' | 'UNKNOWN';

export interface ExcelProbe {
  /** 文件字节数 */
  size: number;
  /** 内容真实类型（与扩展名无关） */
  kind: ExcelKind;
  /** 给人看的类型名，用于拼报错 */
  label: string;
}

/** zip 本地文件头 / OLE2（Excel 97-2003、加密 xlsx）复合文档头 */
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** 按内容识别文件真实类型；只读一次，失败时消息里带上大小便于排查 */
export function probeExcelFile(filePath: string): ExcelProbe {
  const buf = fs.readFileSync(filePath);
  const size = buf.length;
  const startsWith = (magic: number[]): boolean => buf.length >= magic.length && magic.every((b, i) => buf[i] === b);

  if (size === 0) return { size, kind: 'EMPTY', label: '空文件（0 字节）' };

  if (startsWith(OLE2_MAGIC)) {
    // 老 .xls 与「加了打开密码的 .xlsx」都是这个头，ExcelJS 两种都读不了
    return { size, kind: 'OLE2', label: 'Excel 97-2003 旧格式（.xls）或已加密的 Excel 文件' };
  }

  if (!startsWith(ZIP_MAGIC)) {
    const head = buf
      .subarray(0, 256)
      .toString('latin1')
      .replace(/^\uFEFF/, '')
      .trimStart();
    if (!head) return { size, kind: 'EMPTY', label: '空文件' };
    if (head.startsWith('<'))
      return { size, kind: 'XML', label: 'XML / 网页表格（.xml、.html，或把网页另存成的 .xls）' };
    if (/[,\t;]/.test(head)) return { size, kind: 'TEXT', label: '文本表格（CSV / TSV）' };
    return { size, kind: 'UNKNOWN', label: '无法识别的二进制内容' };
  }

  // zip 家族：条目名在本地文件头里是明文，直接子串搜索即可判断里面装了什么
  const raw = buf.toString('latin1');
  const has = (entry: string): boolean => raw.indexOf(entry) !== -1;
  if (has('xl/workbook.xml')) return { size, kind: 'XLSX', label: 'Excel 工作簿（.xlsx）' };
  if (has('xl/workbook.bin')) return { size, kind: 'XLSB', label: 'Excel 二进制工作簿（.xlsb）' };
  if (has('word/document.xml')) return { size, kind: 'DOCX', label: 'Word 文档（.docx）' };
  if (has('ppt/presentation.xml')) return { size, kind: 'PPTX', label: 'PowerPoint 演示文稿（.pptx）' };
  return { size, kind: 'ZIP', label: '普通压缩包（.zip）或空的工作簿' };
}

/** 把「这个文件读不了」翻译成用户能照着做的下一步 */
export function explainUnreadableExcel(probe: ExcelProbe): string {
  const kb = `${Math.max(1, Math.round(probe.size / 1024))}KB`;
  const rename = '请用 Excel 或 WPS 打开它，「文件 → 另存为」选「Excel 工作簿(*.xlsx)」，再上传另存后的文件。';
  switch (probe.kind) {
    case 'EMPTY':
      return `上传的文件是空的（${kb}，0 字节），多半是下载或传输中断，请重新下载模板后填写。`;
    case 'OLE2':
      return `这个文件是 ${probe.label}，本系统只能读 .xlsx。${rename}`;
    case 'XLSB':
      return `这个文件是 ${probe.label}，读不了。${rename}`;
    case 'XML':
    case 'TEXT':
      return `这个文件其实是${probe.label}，不是真正的 .xlsx（常见于把网页或系统导出结果直接改了扩展名）。${rename}`;
    case 'DOCX':
    case 'PPTX':
    case 'ZIP':
      return `上传的不是 Excel 表格：内容是${probe.label}（${kb}），只是扩展名写成了 .xlsx /.xls。请选真正的 .xlsx 文件，可先点上面的「下载模板」。`;
    default:
      return `无法识别这个文件的内容（${kb}），扩展名可能是改过的。请上传 Excel 另存的 .xlsx 文件。`;
  }
}

export interface ReadColumnsOptions {
  /**
   * 表头至少命中多少列才按表头定位（默认：模板列数的一半）。
   * 合并导入要兼容 5 列名单模板 / 9 列更新模板 / 13 列新模板，传一个较小的值即可。
   */
  minHeaderMatches?: number;
  /**
   * 按表头定位时，表中没有的列一律按空处理，**不**再回退到模板中的位置。
   * 合并导入必须开启：5 列旧名单模板缺「性别」等列，若回退到位置会读到「人员类别」，
   * 把标签当手机号/地址写进档案。
   */
  strictHeader?: boolean;
  /**
   * 表头别名：规范列名 → 可接受的其它表头写法。
   * 用于兼容业务原表里的同义表头（如「退役时间」→「退伍时间」），
   * 避免用户拿着原表直接上传时新列整列读空。
   */
  headerAliases?: Record<string, string[]>;
}

/**
 * 读取并解析 Excel 行（只读一张工作表：取第一张有内容的，跳过表头）。
 *
 * 列定位策略：**优先按表头文字匹配**，表头对不上时才退回按列位置取值。
 *
 * 为什么要按表头匹配：模板改版后（旧模板文件里没有新加的列），
 * 纯按列位置解析会整体错位——残疾等级被当成银行账号、供养方式被当成残疾类别，
 * 而且**全程不报错**，表现为「导入成功但详情页没有数据」，极难排查。
 *
 * @param requiredColumns 必须在表中存在的列（其余列缺失时按空值处理）
 * @throws 表头与模板完全不符时抛错，避免静默导入错误数据
 */
export async function readRowsByColumns(
  filePath: string,
  columns: string[],
  requiredColumns?: string[],
  options: ReadColumnsOptions = {}
): Promise<Record<string, any>[]> {
  // 1. 先认格式：不是 xlsx 直接 400，别让 ExcelJS 抛 TypeError 变成 500
  const probe = probeExcelFile(filePath);
  if (probe.kind !== 'XLSX') {
    throw new AppError(explainUnreadableExcel(probe), 400, 'EXCEL_UNSUPPORTED_FORMAT');
  }

  // 2. 解析失败（文件损坏、非标准实现写出的 xlsx）也要变成人话
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.readFile(filePath);
  } catch (err) {
    throw new AppError(
      `这个 Excel 文件解析失败（${(err as Error).message}）。请用 Excel 或 WPS 打开、` +
        `「另存为」成新的 .xlsx 后重新上传。`,
      400,
      'EXCEL_PARSE_FAILED'
    );
  }

  // 3. 取工作表：优先「有数据的第一个」，避免第一张是空白的说明页时读成空表
  const ws = wb.worksheets.find((sheet) => sheet.actualRowCount > 0) ?? wb.worksheets[0];
  if (!ws) {
    // 正常 xlsx 至少有一个工作表；走到这里说明工作簿里只有图表页之类
    throw new AppError(
      '这个工作簿里没有可读的工作表（可能只有图表页）。请在 Excel 里新建一个工作表，' + '按模板填好后再上传。',
      400,
      'EXCEL_NO_SHEET'
    );
  }
  const rows: Record<string, any>[] = [];

  // 读表头，建立「表头文字 → 列号」映射（容忍空格与全角空格）
  const headerMap = new Map<string, number>();
  const headerRow = ws.getRow(1);
  headerRow.eachCell((cell, colNumber) => {
    const text = cell.value == null ? '' : String(cell.value).replace(/[\s　]/g, '');
    if (text && !headerMap.has(text)) headerMap.set(text, colNumber);
  });

  // 表头定位：先按规范列名找，找不到再按别名找（见 ReadColumnsOptions.headerAliases）
  const aliasOf = options.headerAliases ?? {};
  const findCol = (canonical: string): number | undefined => {
    const key = canonical.replace(/[\s　]/g, '');
    if (headerMap.has(key)) return headerMap.get(key);
    for (const alias of aliasOf[canonical] ?? []) {
      const aliasKey = alias.replace(/[\s　]/g, '');
      if (headerMap.has(aliasKey)) return headerMap.get(aliasKey);
    }
    return undefined;
  };

  // 表头识别度校验：至少要能对上模板的一半列，否则说明文件根本不是这个模板
  const matched = columns.filter((c) => findCol(c) !== undefined).length;
  const minHeaderMatches = options.minHeaderMatches ?? Math.ceil(columns.length / 2);
  const useHeader = matched > 0 && matched >= minHeaderMatches;

  if (!useHeader && requiredColumns?.length) {
    throw new AppError(
      `模板不匹配：表头应为「${columns.join('、')}」，请从系统重新下载最新模板后填写`,
      400,
      'TEMPLATE_MISMATCH'
    );
  }

  /**
   * 按表头定位时，必填列必须在表中真实存在，否则拒绝导入。
   *
   * 只校验「半数以上」不够：模板改版后旧文件仍可能过半匹配，
   * 此时缺失的列会按**模板位置**取值——把相邻列（如银行账号）
   * 误当成残疾类别写进档案，比直接报错危险得多。
   */
  if (useHeader && requiredColumns?.length) {
    const missing = requiredColumns.filter((c) => findCol(c) === undefined);
    if (missing.length) {
      throw new AppError(
        `模板缺少必需的列：${missing.join('、')}。该模板可能是旧版本，请重新下载后再导入`,
        400,
        'TEMPLATE_MISSING_COLUMNS'
      );
    }
  }

  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return; // 跳过表头
    const obj: Record<string, any> = {};
    columns.forEach((c, i) => {
      // 按表头取列号；表头没有该列时，默认回退到模板中的预期位置（兼容末尾追加列的旧模板）。
      // 合并导入启用 strictHeader：缺列就是空，绝不按位置读别的列。
      const colNumber = useHeader ? (findCol(c) ?? (options.strictHeader ? 0 : i + 1)) : i + 1;
      const raw = colNumber > 0 ? row.getCell(colNumber).value : '';
      // 日期单元格直接取 YYYY-MM-DD，避免变成序列号
      const v = raw instanceof Date ? formatDate(raw) : raw == null ? '' : String(raw).trim();
      obj[c] = v;
    });
    if (Object.values(obj).some((v) => v !== '')) rows.push(obj);
  });
  return rows;
}

/** 人员导入专用：按人员模板的列清单读取，身份三列为必填 */
export async function readRows(filePath: string): Promise<Record<string, any>[]> {
  return readRowsByColumns(filePath, IMPORT_COLUMNS, ['姓名', '身份证号', '性别']);
}

/** 批量写入分片大小：逐行 INSERT 在万行级导入时会产生上万次数据库往返 */
export const WRITE_CHUNK = 500;

/** 删除临时文件，删除失败不影响主流程（文件残留在 uploads 目录，可定期清理） */
export function safeUnlink(filePath?: string): void {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

/** 批量写入导入错误行 */
export async function insertImportErrors(
  taskId: number,
  errors: { rowNo: number; message: string; raw: string }[]
): Promise<void> {
  for (let i = 0; i < errors.length; i += WRITE_CHUNK) {
    const chunk = errors.slice(i, i + WRITE_CHUNK);
    await execute(
      `INSERT INTO excel_import_error (task_id, row_no, message, raw_data)
       VALUES ${chunk.map(() => '(?,?,?,?)').join(', ')}`,
      chunk.flatMap((e) => [taskId, e.rowNo, e.message, e.raw])
    );
  }
}
