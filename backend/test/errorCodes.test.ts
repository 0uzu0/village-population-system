import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { errorHandler } from '../src/middleware/error';

function makeRes(): any {
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: any) => {
    res.body = body;
    return res;
  };
  return res;
}

function makeReq(): any {
  return { id: 'req-test', method: 'GET', path: '/api/test' };
}

describe('统一错误码', () => {
  it('Zod 参数错误带 VALIDATION_ERROR', () => {
    const parsed = z.object({ name: z.string().min(1) }).safeParse({ name: '' });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const res = makeRes();
    errorHandler(parsed.error, makeReq(), res, () => undefined);
    expect(res.statusCode).toBe(400);
    expect(res.body.errorCode).toBe('VALIDATION_ERROR');
  });

  it('JSON 语法错误带 INVALID_JSON', () => {
    const res = makeRes();
    errorHandler(new SyntaxError('Unexpected token'), makeReq(), res, () => undefined);
    expect(res.statusCode).toBe(400);
    expect(res.body.errorCode).toBe('INVALID_JSON');
  });

  it('文件过大带 FILE_TOO_LARGE', () => {
    const res = makeRes();
    errorHandler({ code: 'LIMIT_FILE_SIZE' }, makeReq(), res, () => undefined);
    expect(res.statusCode).toBe(400);
    expect(res.body.errorCode).toBe('FILE_TOO_LARGE');
  });

  it('multer 的其它错误（字段名不对等）是 400，不能算 500', () => {
    const res = makeRes();
    const err = Object.assign(new Error('Unexpected field'), { name: 'MulterError', code: 'LIMIT_UNEXPECTED_FILE' });
    errorHandler(err, makeReq(), res, () => undefined);
    expect(res.statusCode).toBe(400);
    expect(res.body.errorCode).toBe('UPLOAD_ERROR');
    expect(res.body.message).toContain('上传失败');
  });

  it('未知错误带 INTERNAL_ERROR 并写日志', () => {
    const res = makeRes();
    errorHandler(new Error('boom'), makeReq(), res, () => undefined);
    expect(res.statusCode).toBe(500);
    expect(res.body.errorCode).toBe('INTERNAL_ERROR');
  });
});
