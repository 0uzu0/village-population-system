-- V010: 专项条口台账 + 通用附件归属
-- 背景：新增「专项条口台账」业务（水利/民政/… 各条口的工作记录与人工/机械/发票费用），
--       以及一套「通用附件」能力（合同 PDF、发票图片等可挂到任意业务记录上）。
--
-- 设计取舍：
-- 1. 台账用一张宽表 ledger_record 表达，费用固定为 人工费/机械费/发票费 三列，
--    汇总统计直接 GROUP BY + SUM，最简单也最好维护；条口/工作类型用代码存储，
--    中文名由后端 LEDGER_CATEGORIES 配置映射（新增条口只改 TS 配置，与导入类型同一套路）。
-- 2. 附件归属复用已有 file_info 表，仅加 biz_type/biz_id 两个可空列作为通用锚点，
--    任何模块（台账/人员/家庭）都能挂附件，无需额外关联表。

-- =============================================================
-- 1. 专项条口台账记录表
-- =============================================================
CREATE TABLE IF NOT EXISTS `ledger_record` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`category` TEXT NOT NULL,
`work_type` TEXT NOT NULL,
`record_date` TEXT NOT NULL,
`location` TEXT DEFAULT NULL,
`grid_id` INTEGER DEFAULT NULL,
`title` TEXT NOT NULL,
`detail` TEXT DEFAULT NULL,
`labor_cost` REAL NOT NULL DEFAULT 0,
`machinery_cost` REAL NOT NULL DEFAULT 0,
`invoice_cost` REAL NOT NULL DEFAULT 0,
`invoice_no` TEXT DEFAULT NULL,
`responsible` TEXT DEFAULT NULL,
`remark` TEXT DEFAULT NULL,
`created_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- =============================================================
-- 2. file_info 扩展通用归属字段
-- =============================================================
ALTER TABLE `file_info` ADD COLUMN `biz_type` TEXT DEFAULT NULL;
ALTER TABLE `file_info` ADD COLUMN `biz_id` INTEGER DEFAULT NULL;
CREATE INDEX IF NOT EXISTS `idx_file_biz` ON `file_info` (`biz_type`,`biz_id`);

-- =============================================================
-- 3. 权限：台账查看(菜单) 与 台账管理(增删改/配置)
--    不显式给 id：依赖唯一索引 uk_perm_code 保证幂等（同 V009）。
-- =============================================================
INSERT INTO `sys_permission` (`code`, `name`, `type`, `sort`) VALUES
  ('ledger:view',  '专项台账', 'MENU',   90),
  ('ledger:manage','台账管理', 'ACTION', 91)
ON CONFLICT(code) DO UPDATE SET `name` = excluded.`name`, `type` = excluded.`type`;

-- 仅授予系统管理员（幂等：INSERT OR IGNORE + uk_rp 唯一索引防重复）
INSERT OR IGNORE INTO `sys_role_permission` (`role_id`, `permission_id`)
SELECT r.id, p.id
FROM `sys_role` r, `sys_permission` p
WHERE r.code = 'SYSTEM_ADMIN' AND p.code IN ('ledger:view', 'ledger:manage');

CREATE TRIGGER IF NOT EXISTS `trg_ledger_record_updated_at` AFTER UPDATE ON `ledger_record` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `ledger_record` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;

CREATE INDEX IF NOT EXISTS `idx_lr_cat_wt` ON `ledger_record` (`category`,`work_type`);

CREATE INDEX IF NOT EXISTS `idx_lr_date` ON `ledger_record` (`record_date`);

CREATE INDEX IF NOT EXISTS `idx_lr_grid` ON `ledger_record` (`grid_id`);
