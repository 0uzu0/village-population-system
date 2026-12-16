-- =============================================================
-- V035 重点人群名单导入并入「更新导入」（同一份名单同时更新字段 + 打标签）
-- =============================================================
-- 背景：v2.8.x 里「重点人群导入」只能打标签、「更新导入」只能改 6 个联系字段，
-- 现场同一份核对名单往往两件事都要做，于是合并成一条通道（预检 → 执行 → 30 天撤销）。
--
-- 本迁移只加两列，不改写历史数据：
--   - excel_update_batch.tag_added_count：本批次新增了多少条标签关联
--     （预检时写计划数，执行时改成实际写入数；旧批次默认 0）。
--   - excel_update_backup.tags_json：本批次每行新增的标签关联快照
--     （撤销时按 linkId + 写入时的状态做 CAS 停用；旧批次为 NULL）。
-- =============================================================

ALTER TABLE `excel_update_batch` ADD COLUMN `tag_added_count` INTEGER NOT NULL DEFAULT 0;

ALTER TABLE `excel_update_backup` ADD COLUMN `tags_json` TEXT DEFAULT NULL;
