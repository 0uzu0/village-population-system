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
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`token` TEXT NOT NULL,
`user_id` INTEGER NOT NULL,
`action` TEXT NOT NULL DEFAULT 'BATCH_STATUS',
`payload` TEXT NOT NULL,
`used` INTEGER NOT NULL DEFAULT 0,
`expires_at` TEXT NOT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`token`)
);

CREATE INDEX IF NOT EXISTS `idx_batch_undo_expiry` ON `person_batch_undo` (`expires_at`);
