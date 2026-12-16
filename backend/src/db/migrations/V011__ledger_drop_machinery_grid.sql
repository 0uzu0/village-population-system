-- V011: 专项台账去除「机械费」与「所属网格」
-- 背景：需求调整——专项台账不再记录机械费，也不再关联网格
--       （网格维度在人口主表 person 已体现，台账无需重复）。
-- 依赖：V010 已建表并含这两列；SQLite 删除被索引引用的列前必须先 DROP INDEX idx_lr_grid。
-- 幂等：本迁移在 V010 之后执行，列必已存在；若将来全新部署，V010 建列后本迁移随即删列，最终一致。

DROP INDEX IF EXISTS `idx_lr_grid`;
ALTER TABLE `ledger_record` DROP COLUMN `machinery_cost`;
ALTER TABLE `ledger_record` DROP COLUMN `grid_id`;
