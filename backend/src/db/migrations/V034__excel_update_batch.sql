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
  `id`            BIGINT       NOT NULL AUTO_INCREMENT,
  `batch_no`      VARCHAR(64)  NOT NULL COMMENT '批次号（幂等键）',
  `file_name`     VARCHAR(255) DEFAULT NULL COMMENT '上传的文件名',
  `total_rows`    INT          NOT NULL DEFAULT 0 COMMENT '文件总行数',
  `update_count`  INT          NOT NULL DEFAULT 0 COMMENT '预检：将更新',
  `same_count`    INT          NOT NULL DEFAULT 0 COMMENT '预检：与库一致，无需更新',
  `conflict_count` INT         NOT NULL DEFAULT 0 COMMENT '预检：身份冲突/无法匹配',
  `skipped_count` INT          NOT NULL DEFAULT 0 COMMENT '预检：身份证缺失或非法，跳过',
  `new_count`     INT          NOT NULL DEFAULT 0 COMMENT '预检：系统中没有此人（本通道不新增）',
  `plan_json`     MEDIUMTEXT   COMMENT '预检计划：每行的动作、字段差异与预览时的 row_version',
  `fields_json`   VARCHAR(500) DEFAULT NULL COMMENT '执行时实际更新的字段白名单',
  `updated_count` INT          NOT NULL DEFAULT 0 COMMENT '实际更新行数',
  `lock_skipped`  INT          NOT NULL DEFAULT 0 COMMENT '因并发修改（row_version 已变）而跳过的行数',
  `status`        VARCHAR(16)  NOT NULL DEFAULT 'PREVIEW' COMMENT 'PREVIEW/APPLIED/UNDONE/FAILED',
  `created_by`    BIGINT       DEFAULT NULL,
  `created_at`    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `applied_at`    DATETIME     DEFAULT NULL,
  `undone_at`     DATETIME     DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_eub_batch` (`batch_no`),
  KEY `idx_eub_status` (`status`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='批量更新导入批次';

-- 逐行变更快照：执行成功一行写一行，撤销时按「after 仍是当前值」做 CAS 再改回 before。
-- before/after 存 {字段: {raw, text}}：raw 用于 SQL 还原（网格存 grid.id，其余存文本或 NULL），
-- text 用于变更记录与提示文案（网格要写编号，不能把 id 甩给用户看）。
CREATE TABLE IF NOT EXISTS `excel_update_backup` (
  `id`          BIGINT       NOT NULL AUTO_INCREMENT,
  `batch_id`    BIGINT       NOT NULL COMMENT '所属批次 excel_update_batch.id',
  `person_id`   BIGINT       NOT NULL COMMENT '被更新的人员 person.id',
  `row_no`      INT          NOT NULL DEFAULT 0 COMMENT '来源文件行号（Excel 行号，含表头）',
  `fields_json` VARCHAR(500) NOT NULL COMMENT '本行实际更新的字段键（JSON 数组）',
  `before_json` MEDIUMTEXT   COMMENT '更新前快照：{字段: {raw, text}}',
  `after_json`  MEDIUMTEXT   COMMENT '更新后快照：{字段: {raw, text}}，撤销时用它判断该格是否被人改过',
  `created_at`  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_eubk_batch` (`batch_id`),
  KEY `idx_eubk_person` (`person_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='批量更新导入的逐行变更快照（撤销依据）';

-- 批次互斥锁：执行/撤销是「读计划 → 逐行写 → 改状态」的复合动作，
-- 两个请求同时进来会各自读到 PREVIEW，把 row_version 加两次、变更记录写两份，
-- 而撤销只能还原一次。用主键唯一性做互斥：插得进去的持锁，撞键的立刻失败退出。
-- 进程崩溃时 finally 不执行，锁行会残留，所以 acquired_at 超过 5 分钟的锁可被抢占。
CREATE TABLE IF NOT EXISTS `excel_update_lock` (
  `batch_id`    BIGINT      NOT NULL COMMENT '被占用的批次 excel_update_batch.id',
  `lock_token`  VARCHAR(64) NOT NULL COMMENT '占用者令牌（本次请求的随机串），释放时校验，避免误删别人的锁',
  `acquired_at` DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '加锁时间；超时视为崩溃遗留',
  PRIMARY KEY (`batch_id`),
  UNIQUE KEY `uk_eul_token` (`lock_token`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='批量更新导入的批次互斥锁';
