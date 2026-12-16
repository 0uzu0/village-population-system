-- V004: 导入待核查人员
-- Excel 导入时「身份证号为空」或「身份证号非法」的行不进入 person 正式档案，
-- 单独落入 import_pending 待核查表，供人工补录、确认入库或忽略。

CREATE TABLE IF NOT EXISTS `import_pending` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`batch_no` TEXT DEFAULT NULL,
`row_no` INTEGER DEFAULT NULL,
`reason` TEXT NOT NULL DEFAULT 'ID_CARD_MISSING',
`reason_text` TEXT DEFAULT NULL,
`name` TEXT DEFAULT NULL,
`gender` TEXT DEFAULT NULL,
`birth_date` TEXT DEFAULT NULL,
`id_card` TEXT DEFAULT NULL,
`phone` TEXT DEFAULT NULL,
`phone_backup` TEXT DEFAULT NULL,
`hukou_address` TEXT DEFAULT NULL,
`live_address` TEXT DEFAULT NULL,
`village` TEXT DEFAULT NULL,
`grid_no` TEXT DEFAULT NULL,
`family_no` TEXT DEFAULT NULL,
`relation` TEXT DEFAULT NULL,
`raw_data` TEXT,
`status` TEXT NOT NULL DEFAULT 'PENDING',
`handle_note` TEXT DEFAULT NULL,
`handled_by` INTEGER DEFAULT NULL,
`handled_at` TEXT DEFAULT NULL,
`created_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 导入任务增加待核查行数统计
ALTER TABLE `excel_import_task` ADD COLUMN `pending_count` INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER IF NOT EXISTS `trg_import_pending_updated_at` AFTER UPDATE ON `import_pending` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `import_pending` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE INDEX IF NOT EXISTS `idx_ip_batch` ON `import_pending` (`batch_no`);

CREATE INDEX IF NOT EXISTS `idx_ip_status` ON `import_pending` (`status`);

CREATE INDEX IF NOT EXISTS `idx_ip_name` ON `import_pending` (`name`);
