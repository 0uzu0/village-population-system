-- =============================================================
-- 村级人口与重点人群精细化管理系统 - 数据库初始化脚本
-- 数据库：SQLite 3（v2.9.0 起；本文件已转为 SQLite 方言）
-- 说明：本脚本为版本化迁移 V001，由后端启动时的迁移器自动执行，
--       请勿用 MySQL 客户端导入（MySQL 客户端不认 SQLite 方言）。
-- =============================================================


-- -------------------------------------------------------------
-- 1. 系统用户表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `sys_user` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`username` TEXT NOT NULL,
`password_hash` TEXT NOT NULL,
`real_name` TEXT NOT NULL,
`phone` TEXT DEFAULT NULL,
`email` TEXT DEFAULT NULL,
`avatar` TEXT DEFAULT NULL,
`status` INTEGER NOT NULL DEFAULT 1,
`is_admin` INTEGER NOT NULL DEFAULT 0,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`username`)
);

-- -------------------------------------------------------------
-- 2. 角色表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `sys_role` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`code` TEXT NOT NULL,
`name` TEXT NOT NULL,
`data_scope` TEXT NOT NULL DEFAULT 'SELF',
`remark` TEXT DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`code`)
);

-- -------------------------------------------------------------
-- 3. 用户角色关联表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `sys_user_role` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`user_id` INTEGER NOT NULL,
`role_id` INTEGER NOT NULL,
UNIQUE (`user_id`,`role_id`)
);

-- -------------------------------------------------------------
-- 4. 权限表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `sys_permission` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`code` TEXT NOT NULL,
`name` TEXT NOT NULL,
`type` TEXT NOT NULL DEFAULT 'ACTION',
`parent_id` INTEGER DEFAULT NULL,
`sort` INTEGER NOT NULL DEFAULT 0,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`code`)
);

-- -------------------------------------------------------------
-- 5. 角色权限关联表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `sys_role_permission` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`role_id` INTEGER NOT NULL,
`permission_id` INTEGER NOT NULL,
UNIQUE (`role_id`,`permission_id`)
);

-- -------------------------------------------------------------
-- 6. 网格表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `grid` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`grid_no` TEXT NOT NULL,
`name` TEXT NOT NULL,
`manager` TEXT DEFAULT NULL,
`staff` TEXT DEFAULT NULL,
`description` TEXT DEFAULT NULL,
`status` INTEGER NOT NULL DEFAULT 1,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`grid_no`)
);

-- -------------------------------------------------------------
-- 8. 家庭表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `family` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`family_no` TEXT NOT NULL,
`head_person_id` INTEGER DEFAULT NULL,
`address` TEXT DEFAULT NULL,
`grid_id` INTEGER DEFAULT NULL,
`status` INTEGER NOT NULL DEFAULT 1,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`family_no`)
);

-- -------------------------------------------------------------
-- 9. 人员档案表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `person` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`person_no` TEXT NOT NULL,
`name` TEXT NOT NULL,
`former_name` TEXT DEFAULT NULL,
`gender` TEXT NOT NULL,
`birth_date` TEXT DEFAULT NULL,
`id_card` TEXT DEFAULT NULL,
`phone` TEXT DEFAULT NULL,
`hukou_address` TEXT DEFAULT NULL,
`live_address` TEXT DEFAULT NULL,
`village` TEXT DEFAULT NULL,
`grid_id` INTEGER DEFAULT NULL,
`family_id` INTEGER DEFAULT NULL,
`relation` TEXT DEFAULT NULL,
`status` TEXT NOT NULL DEFAULT 'NORMAL',
`remark` TEXT DEFAULT NULL,
`data_source` TEXT NOT NULL DEFAULT 'MANUAL',
`change_reason` TEXT DEFAULT NULL,
`created_by` INTEGER DEFAULT NULL,
`updated_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`person_no`),
UNIQUE (`id_card`)
);

-- -------------------------------------------------------------
-- 10. 家庭成员关联表（权威关系）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `family_member` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`family_id` INTEGER NOT NULL,
`person_id` INTEGER NOT NULL,
`relation` TEXT NOT NULL,
`is_householder` INTEGER NOT NULL DEFAULT 0,
`join_date` TEXT DEFAULT NULL,
`leave_date` TEXT DEFAULT NULL,
`status` INTEGER NOT NULL DEFAULT 1,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`family_id`,`person_id`)
);

-- -------------------------------------------------------------
-- 11. 标签分类表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `tag_category` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`code` TEXT NOT NULL,
`name` TEXT NOT NULL,
`sort` INTEGER NOT NULL DEFAULT 0,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`code`)
);

-- -------------------------------------------------------------
-- 12. 标签定义表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `tag_definition` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`category_id` INTEGER NOT NULL,
`name` TEXT NOT NULL,
`code` TEXT NOT NULL,
`alias` TEXT DEFAULT NULL,
`color` TEXT NOT NULL DEFAULT '#3978F6',
`description` TEXT DEFAULT NULL,
`object_type` TEXT NOT NULL DEFAULT 'PERSON',
`allow_duplicate` INTEGER NOT NULL DEFAULT 0,
`is_sensitive` INTEGER NOT NULL DEFAULT 0,
`need_audit` INTEGER NOT NULL DEFAULT 0,
`enabled` INTEGER NOT NULL DEFAULT 1,
`created_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`code`)
);

-- -------------------------------------------------------------
-- 13. 人员标签关联表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `person_tag` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`person_id` INTEGER NOT NULL,
`tag_id` INTEGER NOT NULL,
`effect_date` TEXT DEFAULT NULL,
`expire_date` TEXT DEFAULT NULL,
`status` TEXT NOT NULL DEFAULT 'ACTIVE',
`basis` TEXT DEFAULT NULL,
`created_by` INTEGER DEFAULT NULL,
`audited_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- -------------------------------------------------------------
-- 14. 家庭标签关联表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `family_tag` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`family_id` INTEGER NOT NULL,
`tag_id` INTEGER NOT NULL,
`effect_date` TEXT DEFAULT NULL,
`expire_date` TEXT DEFAULT NULL,
`status` TEXT NOT NULL DEFAULT 'ACTIVE',
`basis` TEXT DEFAULT NULL,
`created_by` INTEGER DEFAULT NULL,
`audited_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- -------------------------------------------------------------
-- 15. 人员变更记录表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `person_change_log` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`person_id` INTEGER NOT NULL,
`field_name` TEXT DEFAULT NULL,
`old_value` TEXT DEFAULT NULL,
`new_value` TEXT DEFAULT NULL,
`change_type` TEXT NOT NULL DEFAULT 'UPDATE',
`reason` TEXT DEFAULT NULL,
`operator_id` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- -------------------------------------------------------------
-- 16. 标签变更记录表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `tag_change_log` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`object_type` TEXT NOT NULL,
`object_id` INTEGER NOT NULL,
`tag_id` INTEGER NOT NULL,
`action` TEXT NOT NULL,
`operator_id` INTEGER DEFAULT NULL,
`remark` TEXT DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- -------------------------------------------------------------
-- 17. Excel 导入任务表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `excel_import_task` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`file_id` INTEGER DEFAULT NULL,
`batch_no` TEXT NOT NULL,
`status` TEXT NOT NULL DEFAULT 'PENDING',
`total_rows` INTEGER NOT NULL DEFAULT 0,
`success_count` INTEGER NOT NULL DEFAULT 0,
`fail_count` INTEGER NOT NULL DEFAULT 0,
`created_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`finished_at` TEXT DEFAULT NULL,
UNIQUE (`batch_no`)
);

-- -------------------------------------------------------------
-- 18. Excel 导入错误记录表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `excel_import_error` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`task_id` INTEGER NOT NULL,
`row_no` INTEGER NOT NULL,
`field_name` TEXT DEFAULT NULL,
`message` TEXT NOT NULL,
`raw_data` TEXT DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- -------------------------------------------------------------
-- 19. 导出任务表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `export_task` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`name` TEXT DEFAULT NULL,
`status` TEXT NOT NULL DEFAULT 'PENDING',
`file_id` INTEGER DEFAULT NULL,
`params` TEXT DEFAULT NULL,
`created_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`finished_at` TEXT DEFAULT NULL
);

-- -------------------------------------------------------------
-- 20. 文件信息表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `file_info` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`file_name` TEXT NOT NULL,
`storage_name` TEXT NOT NULL,
`file_type` TEXT DEFAULT NULL,
`file_size` INTEGER NOT NULL DEFAULT 0,
`storage_path` TEXT DEFAULT NULL,
`content_type` TEXT DEFAULT NULL,
`created_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- -------------------------------------------------------------
-- 21. 操作审计日志表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `audit_log` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`user_id` INTEGER DEFAULT NULL,
`username` TEXT DEFAULT NULL,
`action` TEXT NOT NULL,
`module` TEXT DEFAULT NULL,
`method` TEXT DEFAULT NULL,
`path` TEXT DEFAULT NULL,
`request` TEXT DEFAULT NULL,
`result` TEXT DEFAULT NULL,
`ip` TEXT DEFAULT NULL,
`duration_ms` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- -------------------------------------------------------------
-- 22. 系统字典表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `sys_dict` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`dict_type` TEXT NOT NULL,
`dict_label` TEXT NOT NULL,
`dict_value` TEXT NOT NULL,
`sort` INTEGER NOT NULL DEFAULT 0,
`enabled` INTEGER NOT NULL DEFAULT 1,
`remark` TEXT DEFAULT NULL,
UNIQUE (`dict_type`,`dict_value`)
);

-- -------------------------------------------------------------
-- 23. 迁移版本表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `schema_migrations` (
`version` TEXT NOT NULL,
`applied_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
PRIMARY KEY (`version`)
);

CREATE TRIGGER IF NOT EXISTS `trg_sys_user_updated_at` AFTER UPDATE ON `sys_user` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `sys_user` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE TRIGGER IF NOT EXISTS `trg_sys_role_updated_at` AFTER UPDATE ON `sys_role` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `sys_role` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE TRIGGER IF NOT EXISTS `trg_grid_updated_at` AFTER UPDATE ON `grid` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `grid` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE TRIGGER IF NOT EXISTS `trg_family_updated_at` AFTER UPDATE ON `family` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `family` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE TRIGGER IF NOT EXISTS `trg_person_updated_at` AFTER UPDATE ON `person` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `person` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE TRIGGER IF NOT EXISTS `trg_family_member_updated_at` AFTER UPDATE ON `family_member` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `family_member` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE TRIGGER IF NOT EXISTS `trg_tag_definition_updated_at` AFTER UPDATE ON `tag_definition` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `tag_definition` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE TRIGGER IF NOT EXISTS `trg_person_tag_updated_at` AFTER UPDATE ON `person_tag` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `person_tag` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE TRIGGER IF NOT EXISTS `trg_family_tag_updated_at` AFTER UPDATE ON `family_tag` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `family_tag` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE INDEX IF NOT EXISTS `idx_ur_role` ON `sys_user_role` (`role_id`);

CREATE INDEX IF NOT EXISTS `idx_rp_perm` ON `sys_role_permission` (`permission_id`);

CREATE INDEX IF NOT EXISTS `idx_grid_name` ON `grid` (`name`);

CREATE INDEX IF NOT EXISTS `idx_family_grid` ON `family` (`grid_id`);

CREATE INDEX IF NOT EXISTS `idx_family_head` ON `family` (`head_person_id`);

CREATE INDEX IF NOT EXISTS `idx_person_name` ON `person` (`name`);

CREATE INDEX IF NOT EXISTS `idx_person_grid` ON `person` (`grid_id`);

CREATE INDEX IF NOT EXISTS `idx_person_family` ON `person` (`family_id`);

CREATE INDEX IF NOT EXISTS `idx_person_status` ON `person` (`status`);

CREATE INDEX IF NOT EXISTS `idx_person_birth` ON `person` (`birth_date`);

CREATE INDEX IF NOT EXISTS `idx_person_gender` ON `person` (`gender`);

CREATE INDEX IF NOT EXISTS `idx_fm_person` ON `family_member` (`person_id`);

CREATE INDEX IF NOT EXISTS `idx_td_category` ON `tag_definition` (`category_id`);

CREATE INDEX IF NOT EXISTS `idx_td_object` ON `tag_definition` (`object_type`);

CREATE INDEX IF NOT EXISTS `idx_pt_person` ON `person_tag` (`person_id`);

CREATE INDEX IF NOT EXISTS `idx_pt_tag` ON `person_tag` (`tag_id`);

CREATE INDEX IF NOT EXISTS `idx_pt_status` ON `person_tag` (`status`);

CREATE INDEX IF NOT EXISTS `idx_ft_family` ON `family_tag` (`family_id`);

CREATE INDEX IF NOT EXISTS `idx_ft_tag` ON `family_tag` (`tag_id`);

CREATE INDEX IF NOT EXISTS `idx_pcl_person` ON `person_change_log` (`person_id`);

CREATE INDEX IF NOT EXISTS `idx_pcl_time` ON `person_change_log` (`created_at`);

CREATE INDEX IF NOT EXISTS `idx_tcl_object` ON `tag_change_log` (`object_type`,`object_id`);

CREATE INDEX IF NOT EXISTS `idx_tcl_tag` ON `tag_change_log` (`tag_id`);

CREATE INDEX IF NOT EXISTS `idx_eit_time` ON `excel_import_task` (`created_at`);

CREATE INDEX IF NOT EXISTS `idx_eie_task` ON `excel_import_error` (`task_id`);

CREATE INDEX IF NOT EXISTS `idx_et_time` ON `export_task` (`created_at`);

CREATE INDEX IF NOT EXISTS `idx_audit_user` ON `audit_log` (`user_id`);

CREATE INDEX IF NOT EXISTS `idx_audit_time` ON `audit_log` (`created_at`);

CREATE INDEX IF NOT EXISTS `idx_audit_action` ON `audit_log` (`action`);

CREATE INDEX IF NOT EXISTS `idx_dict_type` ON `sys_dict` (`dict_type`);
