-- =============================================================
-- V034 批量更新导入（按身份证号匹配、只改白名单列、可撤销）
-- =============================================================
-- 背景：POST /api/excel/import 只做「新增」，身份证号已存在就整行失败。现场拿回来的
-- 是重新核对过的名单（一批手机号、地址改了），几千行不可能逐条手改，于是单开一条
-- 「按身份证号匹配已有档案 → 只更新指定列」的通道：
--   预检（不写库，可反复上传）→ 确认执行（写库并留痕）→ 30 天内可撤销。
--
-- 三张表的分工：
--   excel_update_batch  批次主表：预检统计、预检计划 plan_json、执行与撤销状态；
--   excel_update_backup 逐行变更快照：撤销的唯一依据（before/after 成对存放）；
--   excel_update_lock   批次互斥锁：同一批次同时只允许一个执行/撤销请求进入。
--
-- 为什么撤销要另存 before/after，而不复用 person_change_log：
-- 变更记录是按「字段」留痕的流水，撤销需要的是「这一批动了哪些人的哪些格子」的
-- 精确集合；而且撤销动作本身也要写变更记录，两者混在一张表里会互相污染。
-- =============================================================

CREATE TABLE IF NOT EXISTS `excel_update_batch` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`batch_no` TEXT NOT NULL,
`file_name` TEXT DEFAULT NULL,
`total_rows` INTEGER NOT NULL DEFAULT 0,
`update_count` INTEGER NOT NULL DEFAULT 0,
`same_count` INTEGER NOT NULL DEFAULT 0,
`conflict_count` INTEGER NOT NULL DEFAULT 0,
`skipped_count` INTEGER NOT NULL DEFAULT 0,
`new_count` INTEGER NOT NULL DEFAULT 0,
`plan_json` TEXT,
`fields_json` TEXT DEFAULT NULL,
`updated_count` INTEGER NOT NULL DEFAULT 0,
`lock_skipped` INTEGER NOT NULL DEFAULT 0,
`status` TEXT NOT NULL DEFAULT 'PREVIEW',
`created_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`applied_at` TEXT DEFAULT NULL,
`undone_at` TEXT DEFAULT NULL,
UNIQUE (`batch_no`)
);

-- 逐行变更快照：执行成功一行写一行，撤销时按「after 仍是当前值」做 CAS 再改回 before。
-- before/after 存 {字段: {raw, text}}：raw 用于 SQL 还原（网格存 grid.id，其余存文本或 NULL），
-- text 用于变更记录与提示文案（网格要写编号，不能把 id 甩给用户看）。
CREATE TABLE IF NOT EXISTS `excel_update_backup` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`batch_id` INTEGER NOT NULL,
`person_id` INTEGER NOT NULL,
`row_no` INTEGER NOT NULL DEFAULT 0,
`fields_json` TEXT NOT NULL,
`before_json` TEXT,
`after_json` TEXT,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 批次互斥锁：执行/撤销是「读计划 → 逐行写 → 改状态」的复合动作，
-- 两个请求同时进来会各自读到 PREVIEW，把 row_version 加两次、变更记录写两份，
-- 而撤销只能还原一次。用主键唯一性做互斥：插得进去的持锁，撞键的立刻失败退出。
-- 进程崩溃时 finally 不执行，锁行会残留，所以 acquired_at 超过 5 分钟的锁可被抢占。
CREATE TABLE IF NOT EXISTS `excel_update_lock` (
`batch_id` INTEGER NOT NULL,
`lock_token` TEXT NOT NULL,
`acquired_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
PRIMARY KEY (`batch_id`),
UNIQUE (`lock_token`)
);

CREATE INDEX IF NOT EXISTS `idx_eub_status` ON `excel_update_batch` (`status`, `created_at`);

CREATE INDEX IF NOT EXISTS `idx_eubk_batch` ON `excel_update_backup` (`batch_id`);

CREATE INDEX IF NOT EXISTS `idx_eubk_person` ON `excel_update_backup` (`person_id`);
