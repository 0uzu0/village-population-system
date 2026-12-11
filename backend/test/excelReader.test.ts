import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import ExcelJS from 'exceljs';
import { AppError } from '../src/utils/response';
import { probeExcelFile, explainUnreadableExcel, readRowsByColumns, IMPORT_COLUMNS } from '../src/modules/excel/shared';

/**
 * 这组测试盯的是一个真实故障：
 *   生产上 POST /api/excel/import-update/preview 报
 *   TypeError: Cannot read properties of undefined (reading 'getRow')
 *   ——ExcelJS 读「合法 zip 但没有 xl/workbook.xml」的文件时不抛错，
 *     而是返回 worksheets 为空的 workbook，然后 ws.getRow(1) 就炸了。
 * 现在的要求：任何读不了的文件都必须是 400 + 一句能照着做的话，不能是 500。
 */

// ===== 手搓一个最小 zip（只做 store 不压缩），避免测试依赖 jszip =====
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = -1;
  for (const b of buf) c = (c >>> 8) ^ CRC_TABLE[(c ^ b) & 0xff];
  return (c ^ -1) >>> 0;
}

function makeZip(entries: { name: string; data: string | Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = typeof e.data === 'string' ? Buffer.from(e.data, 'utf8') : e.data;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

let dir: string;
const file = (name: string, data: string | Buffer): string => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, data);
  return p;
};

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excel-probe-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('probeExcelFile：按内容认格式，扩展名不算数', () => {
  it('ExcelJS 写出的 xlsx 认成 XLSX', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('人口档案').addRow(IMPORT_COLUMNS);
    const p = path.join(dir, 'real.xlsx');
    await wb.xlsx.writeFile(p);
    expect(probeExcelFile(p).kind).toBe('XLSX');
  });

  it('合法 zip 但没有 xl/workbook.xml：认出是压缩包（就是这次报 500 的那类文件）', () => {
    const p = file('plain.zip.xlsx', makeZip([{ name: 'readme.txt', data: 'hi' }]));
    const probe = probeExcelFile(p);
    expect(probe.kind).toBe('ZIP');
    expect(explainUnreadableExcel(probe)).toContain('不是 Excel 表格');
  });

  it('Word 文档改扩展名：认成 DOCX', () => {
    const p = file('doc.docx.xlsx', makeZip([{ name: 'word/document.xml', data: '<w:document/>' }]));
    expect(probeExcelFile(p).kind).toBe('DOCX');
  });

  it('Excel 97-2003 的 .xls：认成 OLE2，并提示另存为 xlsx', () => {
    const buf = Buffer.alloc(512);
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(buf, 0);
    const p = file('old.xls', buf);
    const probe = probeExcelFile(p);
    expect(probe.kind).toBe('OLE2');
    const msg = explainUnreadableExcel(probe);
    expect(msg).toContain('另存为');
    expect(msg).toContain('.xlsx');
  });

  it('网页另存的表格（HTML）：认成 XML 而不是 xlsx', () => {
    const p = file('page.xls', '<html><body><table><tr><td>姓名</td></tr></table></body></html>');
    expect(probeExcelFile(p).kind).toBe('XML');
  });

  it('CSV 改名：认成 TEXT', () => {
    const p = file('list.xlsx', '姓名,身份证号\n张三,110101198001010011\n');
    expect(probeExcelFile(p).kind).toBe('TEXT');
  });

  it('0 字节：认成 EMPTY', () => {
    expect(probeExcelFile(file('zero.xlsx', Buffer.alloc(0))).kind).toBe('EMPTY');
    expect(explainUnreadableExcel(probeExcelFile(file('zero.xlsx', Buffer.alloc(0))))).toContain('空的');
  });
});

describe('readRowsByColumns：读不了就是 400，不能是 TypeError/500', () => {
  const expectAppError = async (p: string, code?: string) => {
    try {
      await readRowsByColumns(p, IMPORT_COLUMNS, ['姓名', '身份证号', '性别']);
      throw new Error('预期抛错，但成功返回了');
    } catch (err) {
      expect(err, `实际抛的是 ${(err as Error).constructor.name}`).toBeInstanceOf(AppError);
      const e = err as AppError;
      expect(e.status).toBe(400);
      if (code) expect(e.code).toBe(code);
      expect(e.message.length).toBeGreaterThan(10);
      return e;
    }
  };

  it('压缩包 → EXCEL_UNSUPPORTED_FORMAT', async () => {
    const p = file('a.zip.xlsx', makeZip([{ name: 'readme.txt', data: 'hi' }]));
    const e = await expectAppError(p, 'EXCEL_UNSUPPORTED_FORMAT');
    expect(e.message).toContain('下载模板');
  });

  it('旧版 .xls → EXCEL_UNSUPPORTED_FORMAT，消息可照做', async () => {
    const buf = Buffer.alloc(512);
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(buf, 0);
    const e = await expectAppError(file('b.xls', buf), 'EXCEL_UNSUPPORTED_FORMAT');
    expect(e.message).toContain('另存为');
  });

  it('自称 xlsx 但 workbook.xml 是垃圾 → 400（解析失败或无工作表）', async () => {
    const p = file('fake.xlsx', makeZip([{ name: 'xl/workbook.xml', data: 'not a workbook' }]));
    const e = await expectAppError(p);
    expect(['EXCEL_PARSE_FAILED', 'EXCEL_NO_SHEET']).toContain(e.code);
  });

  it('正常 xlsx 能读出行', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('人口档案');
    ws.addRow(IMPORT_COLUMNS);
    ws.addRow(['张三', '男', '1980-01-01', '110101198001010011']);
    const p = path.join(dir, 'ok.xlsx');
    await wb.xlsx.writeFile(p);
    const rows = await readRowsByColumns(p, IMPORT_COLUMNS, ['姓名', '身份证号', '性别']);
    expect(rows).toHaveLength(1);
    expect(rows[0]['姓名']).toBe('张三');
    expect(rows[0]['身份证号']).toBe('110101198001010011');
  });

  it('第一张是空白说明页时，读第一张有数据的工作表', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('说明'); // 空表
    const ws = wb.addWorksheet('人口档案');
    ws.addRow(IMPORT_COLUMNS);
    ws.addRow(['李四', '女', '1990-05-06', '110101199005060022']);
    const p = path.join(dir, 'two-sheets.xlsx');
    await wb.xlsx.writeFile(p);
    const rows = await readRowsByColumns(p, IMPORT_COLUMNS, ['姓名', '身份证号', '性别']);
    expect(rows).toHaveLength(1);
    expect(rows[0]['姓名']).toBe('李四');
  });

  it('表头完全不对 → TEMPLATE_MISMATCH', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('sheet1');
    ws.addRow(['A', 'B', 'C']);
    ws.addRow(['1', '2', '3']);
    const p = path.join(dir, 'wrong-header.xlsx');
    await wb.xlsx.writeFile(p);
    const e = await expectAppError(p, 'TEMPLATE_MISMATCH');
    expect(e.message).toContain('模板不匹配');
  });
});
