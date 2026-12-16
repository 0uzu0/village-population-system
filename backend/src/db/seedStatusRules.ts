import { query, execute } from '../config/db';
import { logger } from '../utils/logger';
import { HUKOU_POP_CODE } from '../config/tagCodes';

/**
 * 状态联动规则的默认种子。
 *
 * 为什么要种子：规则表上线时是空的，而「表为空 → 回退硬编码」只是**兜底**，
 * 不是常态。种子把原来写死在代码里的两条规则显式落到表里，运维打开管理页
 * 就能看到、能改、能加，而不是对着空列表猜「到底有没有生效」。
 *
 * 幂等设计（每次启动都能跑）：
 * - 先 COUNT：表里已有任何规则就整体跳过，不覆盖运维的手工配置；
 * - 插入用 INSERT OR IGNORE，配合 uk_slr(to_status, tag_id, action) 兜住并发；
 * - 标签按 code 查（不写死自增 ID，换环境/重灌数据都对）；
 * - 表/标签缺失、库不可用一律 warn 后返回，不挡服务启动。
 *
 * 只种两条（迁出→停用户籍人口、迁入→启用户籍人口），其余组合由
 * modules/statusRules.ts 的不变式兜底（死亡同样不留人口标签、改回正常同样恢复）。
 */
export async function seedStatusLinkRules(): Promise<void> {
  try {
    const counted = await query<any>('SELECT COUNT(*) AS cnt FROM status_link_rule');
    const existing = Number(counted?.[0]?.cnt || 0);
    if (existing > 0) {
      logger.info('状态联动规则已存在，跳过种子', { existing });
      return;
    }

    const tags = await query<any>('SELECT id, code FROM tag_definition WHERE code = ?', [HUKOU_POP_CODE]);
    const hukouTagId = Number(tags?.[0]?.id || 0);
    if (!hukouTagId) {
      // 标签字典还没初始化（V016 之前的环境）：静默跳过，等下次启动再种
      logger.warn('未找到户籍人口标签，跳过状态联动规则种子', { code: HUKOU_POP_CODE });
      return;
    }

    const defaults = [
      { from: null, to: 'MOVED_OUT', action: 'DISABLE', remark: '迁出后不再计入户籍人口' },
      { from: null, to: 'MOVED_IN', action: 'ENABLE', remark: '迁入后恢复户籍人口归属' },
    ];

    let inserted = 0;
    for (const rule of defaults) {
      const result = await execute(
        `INSERT OR IGNORE INTO status_link_rule (from_status, to_status, tag_id, action, remark, enabled)
         VALUES (?,?,?,?,?,1)`,
        [rule.from, rule.to, hukouTagId, rule.action, rule.remark]
      );
      inserted += Number(result.affectedRows || 0);
    }

    logger.info('状态联动规则种子完成', { inserted, tagId: hukouTagId });
  } catch (err: any) {
    logger.warn('状态联动规则种子跳过（请确认数据库可用）', {
      error: err?.code || err?.message || String(err),
    });
  }
}
