import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { idempotent } from '../src/middleware/idempotency';

// 不连真实数据库：只 mock config/db 暴露的 pool.query，验证中间件的抢占、
// 冲突判定与响应回放逻辑。真实 INSERT/UPDATE SQL 由 migrationSql.test.ts 文本断言覆盖。
vi.mock('../src/config/db', () => ({ pool: { query: vi.fn() } }));
import { pool } from '../src/config/db';

function makeRes() {
  const res: any = {
    statusCode: 200,
    body: undefined as unknown,
    headersSent: false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    setHeader() {
      return this;
    },
  };
  return res as Response & { statusCode: number; body: unknown };
}

function makeReq(key: string | null, path = '/api/persons', method = 'POST') {
  return {
    method,
    path,
    get: (name: string) => (name === 'X-Idempotency-Key' ? key : undefined),
    user: { id: 42 },
  } as unknown as Request;
}

const flush = () => new Promise<void>((r) => setImmediate(r));

describe('X-Idempotency-Key middleware（无 DB，mock pool.query）', () => {
  beforeEach(() => {
    vi.mocked(pool.query).mockReset();
  });
  afterEach(() => {
  });

  it('无请求头时直接放行，不查询数据库', async () => {
    const next = vi.fn().mockResolvedValue(undefined) as unknown as NextFunction;
    await idempotent('CREATE_PERSON')(makeReq(null), makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('新键抢占后缓存业务响应，重复请求回放 {status, body}', async () => {
    vi.mocked(pool.query)
      // 抢占前 SELECT
      .mockResolvedValueOnce([[], [] as any] as any)
      // INSERT 抢占成功
      .mockResolvedValueOnce([{ affectedRows: 1 }, [] as any] as any)
      // 缓存 UPDATE（setImmediate 中异步执行）
      .mockResolvedValueOnce([{ affectedRows: 1 }, [] as any] as any);

    const mw = idempotent('CREATE_PERSON');
    const res1 = makeRes();
    await mw(
      makeReq('abc'),
      res1,
      (async () => {
        res1.status(201).json({ code: 0, data: { id: 7 } });
      }) as unknown as NextFunction
    );
    // 缓存写在 setImmediate 中排队，且其 mock 已完成；setImmediate 让出一次事件循环即可。
    await flush();
    expect(res1.statusCode).toBe(201);
    expect(res1.body).toEqual({ code: 0, data: { id: 7 } });
    const cached = vi.mocked(pool.query).mock.calls[2];
    expect(cached[0]).toContain('UPDATE idempotency_keys SET response');
    const payload = JSON.parse(String(cached[1][0]));
    expect(payload).toEqual({ status: 201, body: { code: 0, data: { id: 7 } } });

    vi.mocked(pool.query).mockReset();
    vi.mocked(pool.query).mockResolvedValueOnce([
      [
        {
          user_id: 42,
          scope: 'CREATE_PERSON:POST:/api/persons:42',
          response: JSON.stringify(payload),
          expires_at: new Date(Date.now() + 60 * 60 * 1000),
        },
      ],
      [] as any,
    ] as any);
    const res2 = makeRes();
    const next2 = vi.fn() as unknown as NextFunction;
    await idempotent('CREATE_PERSON')(makeReq('abc'), res2, next2);
    expect(next2).not.toHaveBeenCalled();
    expect(res2.statusCode).toBe(201);
    expect(res2.body).toEqual({ code: 0, data: { id: 7 } });
  });

  it('同键不同用户/范围返回 409，且不执行业务', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce([
      [
        {
          user_id: 99,
          scope: 'CREATE_PERSON:POST:/api/persons:99',
          response: null,
          expires_at: new Date(Date.now() + 60 * 60 * 1000),
        },
      ],
      [] as any,
    ] as any);
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;
    await idempotent('CREATE_PERSON')(makeReq('abc'), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
    expect((res.body as any).errorCode).toBe('IDEMPOTENCY_CONFLICT');
    expect((res.body as any).message).toContain('重复请求');
  });

  it('命中未过期但业务尚未缓存响应时返回 409，避免重复写入', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce([
      [
        {
          user_id: 42,
          scope: 'CREATE_PERSON:POST:/api/persons:42',
          response: null,
          expires_at: new Date(Date.now() + 60 * 60 * 1000),
        },
      ],
      [] as any,
    ] as any);
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;
    await idempotent('CREATE_PERSON')(makeReq('abc'), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
  });

  it('无登录用户时拒绝请求', async () => {
    const req = { method: 'POST', path: '/api/persons', get: () => 'abc', user: undefined } as unknown as Request;
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;
    // middleware 直接写响应，交由统一 errorHandler 之外的此处兜底
    await idempotent('CREATE_PERSON')(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect((res.body as any).errorCode).toBe('UNAUTHORIZED');
  });
});
