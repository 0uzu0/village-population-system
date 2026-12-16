import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/**
 * 批量状态变更撤销的静态回归。
 *
 * 撤销不能另写一套口径：正向与逆向都必须经过
 * markFamilyMemberOnStatusChange + syncPopulationTagsOnStatusChange，
 * 否则「批量迁出后又撤销，人回来了但不在家庭/标签里」这类 bug 只会在现场发现。
 */
describe('批量状态变更撤销', () => {
  const migration = read('src/db/migrations/V033__batch_status_undo.sql');
  const person = read('src/modules/person.ts');
  const api = read('../frontend/src/api/index.ts');
  const dialog = read('../frontend/src/components/StatusChangeDialog.vue');

  it('V033 建撤销令牌表：令牌唯一、校验操作者/使用状态/过期时间', () => {
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS `person_batch_undo`');
    expect(migration).toMatch(/UNIQUE\s*\(`token`\)/);
    expect(migration).toMatch(/`token` TEXT NOT NULL/);
    expect(migration).toContain('`user_id`');
    expect(migration).toContain('`used`');
    expect(migration).toContain('`expires_at`');
    expect(migration).toContain('`payload`');
  });

  it('批量状态成功响应带回撤销令牌与有效期', () => {
    expect(person).toContain('undoToken');
    expect(person).toContain('undoExpiresInSeconds');
    expect(person).toMatch(/BATCH_UNDO_TTL_SECONDS/);
  });

  it('撤销路由存在、只允许本人一次、校验过期，并复用家庭/标签联动', () => {
    expect(person).toContain("router.post('/batch-status/undo'");
    expect(person).toMatch(/UPDATE person_batch_undo SET used = 1 WHERE token = \? AND used = 0/);
    expect(person).toContain('UNDO_ALREADY_USED');
    expect(person).toContain('UNDO_EXPIRED');
    expect(person).toContain('UNDO_FORBIDDEN');
    const undoStart = person.indexOf("router.post('/batch-status/undo'");
    const undoEnd = person.indexOf('/** 变更历史 */', undoStart);
    const undo = person.slice(undoStart, undoEnd);
    expect(undo).toContain('markFamilyMemberOnStatusChange');
    expect(undo).toContain('syncPopulationTagsOnStatusChange');
    // 期间被手工改过的人不能被令牌覆盖
    expect(undo).toContain('current !== payload.newStatus');
  });

  it('前端有撤销 API 调用与限时撤销入口', () => {
    expect(api).toContain("undoBatchStatus: (token: string) => post('/persons/batch-status/undo', { token })");
    expect(dialog).toContain('undoToken');
    expect(dialog).toContain('notifyUndo');
    expect(dialog).toContain('duration: Math.max(5000, ttlSeconds * 1000)');
  });
});
