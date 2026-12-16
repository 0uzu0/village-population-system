import type { NextFunction, Request, Response } from 'express';
import { pool } from '../config/db';

const DEFAULT_TTL_SECONDS = Number(process.env.IDEMPOTENCY_TTL_SECONDS ?? 86400);
const KEY_COLUMN = '`key`';

interface CachedResponse {
  status: number;
  body: unknown;
}

interface IdempotencyRow {
  user_id: number;
  scope: string;
  response: string | CachedResponse | null;
  expires_at: Date | string | null;
}

function parseResponse(raw: unknown): CachedResponse | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.status === 'number' && 'body' in parsed) {
        return parsed as CachedResponse;
      }
    } catch {
      return null;
    }
    return null;
  }
  if (typeof raw === 'object' && typeof (raw as any).status === 'number') return raw as CachedResponse;
  return null;
}

/** 抢占幂等键：返回 true 表示当前请求获得执行权 */
async function acquire(
  key: string,
  userId: number,
  scope: string
): Promise<{ acquired: boolean; cached: CachedResponse | null; expired: boolean }> {
  const expiresAt = new Date(Date.now() + DEFAULT_TTL_SECONDS * 1000);
  const [rows] = await pool.query<any>(
    `SELECT user_id, scope, response, expires_at FROM idempotency_keys WHERE ${KEY_COLUMN} = ?`,
    [key]
  );
  const existing = (rows as any[])[0] as IdempotencyRow | undefined;
  if (existing) {
    const expired = existing.expires_at ? new Date(existing.expires_at).getTime() <= Date.now() : true;
    if (!expired) {
      return { acquired: false, cached: parseResponse(existing.response), expired: false };
    }
  }

  // 原子抢占：键不存在时插入；存在且已过期时由下面的条件 UPDATE 接管，
  // 避免两个请求同时看到过期记录后都以为自己拿到了执行权。
  // SQLite：ON CONFLICT DO NOTHING 插入成功时 changes=1、冲突时 changes=0，
  // 与旧 MySQL 的无操作 ON DUPLICATE KEY UPDATE（affectedRows 1/0）语义一致。
  const [insertResult] = await pool.query<any>(
    `INSERT INTO idempotency_keys (${KEY_COLUMN}, user_id, scope, created_at, expires_at)
     VALUES (?, ?, ?, NOW(), ?)
     ON CONFLICT(${KEY_COLUMN}) DO NOTHING`,
    [key, userId, scope, expiresAt]
  );
  if (Number((insertResult as any)?.affectedRows ?? 0) === 1) {
    return { acquired: true, cached: null, expired: false };
  }

  const [freshRows] = await pool.query<any>(
    `SELECT user_id, scope, response, expires_at FROM idempotency_keys WHERE ${KEY_COLUMN} = ?`,
    [key]
  );
  const current = (freshRows as any[])[0] as IdempotencyRow | undefined;
  if (!current) return { acquired: false, cached: null, expired: true };
  const stillExpired = current.expires_at ? new Date(current.expires_at).getTime() <= Date.now() : true;
  if (stillExpired) {
    const [claimResult] = await pool.query<any>(
      `UPDATE idempotency_keys
          SET user_id = ?, scope = ?, response = NULL, created_at = NOW(), expires_at = ?
        WHERE ${KEY_COLUMN} = ? AND expires_at IS NOT NULL AND expires_at <= NOW()`,
      [userId, scope, expiresAt, key]
    );
    if (Number((claimResult as any)?.affectedRows ?? 0) === 1) {
      return { acquired: true, cached: null, expired: false };
    }
    const [winnerRows] = await pool.query<any>(
      `SELECT user_id, scope, response, expires_at FROM idempotency_keys WHERE ${KEY_COLUMN} = ?`,
      [key]
    );
    const winner = (winnerRows as any[])[0] as IdempotencyRow | undefined;
    return { acquired: false, cached: winner ? parseResponse(winner.response) : null, expired: false };
  }
  return { acquired: false, cached: parseResponse(current.response), expired: false };
}

/**
 * 写接口幂等保护：未过期记录直接回放缓存响应；未缓存时返回 409，
 * 避免第一次处理结果未知的情况下重复写库。
 */
export function idempotent(scopeName: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.get('X-Idempotency-Key');
    if (!header || !String(header).trim()) {
      await next();
      return;
    }
    const key = String(header).trim().slice(0, 191);
    const user = (req as any).user;
    if (!user || !user.id) {
      res.status(401).json({ code: 401, message: '登录状态无效', data: null, errorCode: 'UNAUTHORIZED' });
      return;
    }
    // 上传类接口 multipart 的 req.body 可能晚到，scope 只用 method + path + user.id。
    const providedScope = `${scopeName}:${req.method}:${req.path}:${user.id}`;
    const scope = providedScope.slice(0, 64);

    if (scope !== providedScope) {
      res.status(400).json({ code: 400, message: '幂等键范围过长，请使用更短的键名', data: null, errorCode: 'IDEMPOTENCY_SCOPE_TOO_LONG' });
      return;
    }
    let state: Awaited<ReturnType<typeof acquire>>;
    try {
      state = await acquire(key, Number(user.id), scope);
    } catch (err: any) {
      // 基础设施故障不能绕过幂等保护，否则重复请求可能写两遍。
      res.status(500).json({ code: 500, message: `幂等键校验失败: ${err?.message || String(err)}`, data: null, errorCode: 'IDEMPOTENCY_ERROR' });
      return;
    }
    if (!state.acquired) {
      if (!state.expired && state.cached) {
        res.status(state.cached.status).json(state.cached.body);
        return;
      }
      res.status(409).json({
        code: 409,
        message: '重复请求正在处理中，请勿使用相同幂等键重复提交',
        data: null,
        errorCode: 'IDEMPOTENCY_CONFLICT',
      });
      return;
    }

    let status = 200;
    const originalStatus = res.status.bind(res);
    const originalJson = res.json.bind(res);
    (res as any).status = (code: number) => {
      status = code;
      return originalStatus(code);
    };
    (res as any).json = (body: unknown) => {
      // 首次响应可能是错误（例如 409 版本冲突）。错误也应回放，否则重放请求会
      // 再次执行业务并可能与第一次不同；只有 5xx 不缓存，留给客户端重试。
      if (status >= 200 && status < 500) {
        // 先回放给客户端，再异步落库；缓存失败不能改变本次业务响应。
        const snapshot: CachedResponse = { status, body };
        setImmediate(() => {
          pool
            .query(
              `UPDATE idempotency_keys SET response = ?, expires_at = ? WHERE ${KEY_COLUMN} = ?`,
              [JSON.stringify(snapshot), new Date(Date.now() + DEFAULT_TTL_SECONDS * 1000), key]
            )
            .catch(() => undefined);
        });
      }
      return originalJson(body);
    };

    // 注意：Express 的 next() 对 async 路由处理函数会立即返回，真正写响应是在
    // 之后某个 await 完成后。若在 next() 返回后马上恢复原方法（旧写法），路由里
    // 稍后调用 res.json 时拦截器已经被换掉，响应永远不会落库，重复请求只能拿到
    // 409。这里改为在响应 finish/close 时恢复；单测里的假 res 没有事件方法，
    // 退化为 next() 结束时恢复。
    const restore = () => {
      (res as any).status = originalStatus;
      (res as any).json = originalJson;
    };
    const resAny = res as any;
    const hasEvents = typeof resAny.once === 'function';
    if (hasEvents) {
      resAny.once('finish', restore);
      resAny.once('close', restore);
    }
    try {
      await next();
    } catch (err) {
      restore();
      next(err);
      return;
    }
    if (!hasEvents) restore();
  };
}
