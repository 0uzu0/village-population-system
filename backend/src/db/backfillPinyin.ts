import { query } from '../config/db';
import { logger } from '../utils/logger';
import { toPinyinInitials } from '../utils/pinyin';

/**
 * 回填 `person.name_pinyin`（V032 新增列）。
 *
 * 为什么需要回填：拼音列只在「新增/改名」时写入，历史档案全是 NULL，
 * 上线后老数据依旧搜不到拼音，功能看起来像没生效。
 *
 * 幂等设计（可以每次启动都跑）：
 * - 只挑 `name_pinyin IS NULL OR name_pinyin = ''` 的行，补过的不会再被选中；
 * - 用自增主键做游标（`id > lastId`）而不是「LIMIT 500 循环查空为止」：
 *   姓名全是符号/生僻字时算出来是空串，写库后仍然满足筛选条件，
 *   那种写法会原地死循环；
 * - 单条失败不中断整批（外层 try/catch 只兜「表/列不存在」这类整体不可用）。
 */

const BATCH_SIZE = 500;

export async function backfillPersonPinyin(): Promise<void> {
  let lastId = 0;
  let filled = 0;

  try {
    for (;;) {
      const rows = await query<any>(
        `SELECT id, name FROM person
          WHERE (name_pinyin IS NULL OR name_pinyin = '') AND id > ?
          ORDER BY id LIMIT ${BATCH_SIZE}`,
        [lastId]
      );
      if (!rows?.length) break;

      for (const row of rows) {
        const id = Number(row.id);
        lastId = id;
        const py = toPinyinInitials(row.name);
        // 算不出拼音（纯符号姓名等）：跳过，下次启动也不会再反复写空串
        if (!py) continue;
        await query('UPDATE person SET name_pinyin = ? WHERE id = ?', [py, id]);
        filled += 1;
      }

      if (rows.length < BATCH_SIZE) break;
    }

    logger.info('人员姓名拼音回填完成', { filled });
  } catch (err: any) {
    // 列/表还没就绪（V032 未执行）或库暂时不可用：不能因此挡住服务启动
    logger.warn('人员姓名拼音回填跳过（请确认已执行 V032 迁移）', {
      error: err?.code || err?.message || String(err),
    });
  }
}
