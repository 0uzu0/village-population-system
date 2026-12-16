-- V005：导入任务区分类型（人口档案 / 重点人群名单）
ALTER TABLE `excel_import_task` ADD COLUMN `task_type` TEXT NOT NULL DEFAULT 'PERSON';

-- 历史任务全部视为人口档案导入
UPDATE `excel_import_task` SET `task_type` = 'PERSON' WHERE `task_type` IS NULL OR `task_type` = '';
