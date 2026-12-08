import { Router, Request, Response } from 'express';
import { query, queryOne } from '../config/db';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/rbac';
import { ok, okPage, PageResult } from '../utils/response';
import { z } from 'zod';

const router = Router();
router.use(authMiddleware);

/** 审计日志列表 */
router.get('/', requirePermission('audit:view'), async (req: Request, res: Response) => {
  const q = z.object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(500).default(20),
    keyword: z.string().optional(),
    action: z.string().optional(),
    result: z.string().optional(),
    start: z.string().optional(),
    end: z.string().optional(),
  }).parse(req.query);

  const where: string[] = ['1=1'];
  const params: any[] = [];
  if (q.keyword) { where.push('(a.username LIKE ? OR a.action LIKE ?)'); params.push(`%${q.keyword}%`, `%${q.keyword}%`); }
  if (q.action) { where.push('a.action = ?'); params.push(q.action); }
  if (q.result) { where.push('a.result = ?'); params.push(q.result); }
  if (q.start) { where.push('a.created_at >= ?'); params.push(q.start); }
  if (q.end) { where.push('a.created_at <= ?'); params.push(q.end); }
  const whereSql = where.join(' AND ');

  const totalRow = await queryOne<any>(`SELECT COUNT(*) AS cnt FROM audit_log a WHERE ${whereSql}`, params);
  const rows = await query<any>(
    `SELECT a.* FROM audit_log a WHERE ${whereSql} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`,
    [...params, q.pageSize, (q.page - 1) * q.pageSize]
  );
  const result: PageResult<any> = { list: rows, total: Number(totalRow?.cnt || 0), page: q.page, pageSize: q.pageSize };
  return okPage(res, result);
});

/** CSV 单元格转义：逗号/引号/换行都要包起来，否则一行会被拆成多列 */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/[\r\n]+/g, ' ');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * 审计日志导出（CSV）。
 *
 * 为什么要导出：补贴发放前复核、上级检查都要一份操作留痕的纸质归档，
 * 逐页翻屏幕截图不现实。上限 2 万行——再多就不是「核对」而是「搬数据」，
 * 那应该走数据库备份而不是这个接口。
 */
router.get('/export', requirePermission('audit:view'), async (req: Request, res: Response) => {
  const q = z
    .object({
      keyword: z.string().optional(),
      action: z.string().optional(),
      result: z.string().optional(),
      start: z.string().optional(),
      end: z.string().optional(),
    })
    .parse(req.query);

  const where: string[] = ['1=1'];
  const params: any[] = [];
  if (q.keyword) {
    where.push('(a.username LIKE ? OR a.action LIKE ?)');
    params.push(`%${q.keyword}%`, `%${q.keyword}%`);
  }
  if (q.action) {
    where.push('a.action = ?');
    params.push(q.action);
  }
  if (q.result) {
    where.push('a.result = ?');
    params.push(q.result);
  }
  if (q.start) {
    where.push('a.created_at >= ?');
    params.push(q.start);
  }
  if (q.end) {
    where.push('a.created_at <= ?');
    params.push(q.end);
  }

  const rows = await query<any>(
    `SELECT a.created_at, a.username, a.action, a.module, a.method, a.path, a.result, a.ip, a.duration_ms, a.request
       FROM audit_log a WHERE ${where.join(' AND ')}
      ORDER BY a.created_at DESC LIMIT 20000`,
    params
  );

  const header = ['时间', '用户', '动作', '模块', '方法', '路径', '结果', 'IP', '耗时(ms)', '请求参数'];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(
      [
        csvCell(r.created_at instanceof Date ? r.created_at.toISOString().slice(0, 19).replace('T', ' ') : r.created_at),
        csvCell(r.username),
        csvCell(r.action),
        csvCell(r.module),
        csvCell(r.method),
        csvCell(r.path),
        csvCell(r.result),
        csvCell(r.ip),
        csvCell(r.duration_ms),
        csvCell(r.request),
      ].join(',')
    );
  }

  const stamp = new Date().toISOString().slice(0, 10);
  // BOM：不加的话 Excel 打开中文全是乱码（Excel 不会猜 UTF-8）
  const body = `\uFEFF${lines.join('\r\n')}\r\n`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="audit-logs-${stamp}.csv"`);
  return res.send(body);
});

/** 字典查询 */
router.get('/dicts/:type', requirePermission('dashboard:view'), async (req: Request, res: Response) => {
  // dict_type 必须返回：系统设置的数据字典表格有「字典类型」列，
  // 之前只查 label/value/sort，该列永远是空的（前端按类型聚合展示需要它）
  const rows = await query<any>('SELECT dict_type, dict_label, dict_value, sort FROM sys_dict WHERE dict_type = ? AND enabled = 1 ORDER BY sort', [req.params.type]);
  return ok(res, rows);
});

export default router;
