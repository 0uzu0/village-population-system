-- =============================================================
-- V033: 批量状态变更撤销令牌
--   批量变更状态（迁出/死亡等）属于高影响操作，原来只能逐人改回来，
--   且逐人改回会漏掉家庭成员关联与标签联动。这里存一份逆操作快照，
--   让前端在成功后的一段时间内提供「撤销」入口，撤销时复用与正向完全相同的
--   状态/家庭/标签联动函数，避免两套口径。
--
-- 说明：只支持批量状态变更的撤销。批量删除明确提示不可恢复，不提供撤销；
-- 单条状态变更可在详情页自行改回，不走令牌。
-- =============================================================
CREATE TABLE IF NOT EXISTS `person_batch_undo` (
  `id`         BIGINT       NOT NULL AUTO_INCREMENT,
  `token`      CHAR(48)     NOT NULL COMMENT '撤销令牌（随机 hex）',
  `user_id`    INT          NOT NULL COMMENT '操作者，只允许本人撤销',
  `action`     VARCHAR(32)  NOT NULL DEFAULT 'BATCH_STATUS' COMMENT '操作类型',
  `payload`    JSON         NOT NULL COMMENT '逆操作快照：items[{id,oldStatus,oldStatusDate,oldReason,newStatus}]',
  `used`       TINYINT      NOT NULL DEFAULT 0 COMMENT '是否已使用',
  `expires_at` DATETIME     NOT NULL COMMENT '令牌过期时间',
  `created_at` DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_batch_undo_token` (`token`),
  KEY `idx_batch_undo_expiry` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='批量操作撤销令牌';
