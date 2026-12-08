-- =============================================================
-- V032: 功能增强所需的结构变更
--   1. person.name_pinyin      姓名拼音首字母，供「拼音/首字母」检索
--   2. status_link_rule        「人员状态变更 → 标签启停」从代码硬编码抽成配置表
--   3. report_monthly_snapshot 月度快照报表
--   4. 新增两个菜单权限        quality:view / report:view
--
-- 说明：本文件由 backend/src/db/migrate.ts 按 schema_migrations 表保证只执行一次，
-- 因此 ALTER TABLE 不需要写存在性判断（沿用 V015 的约定，避免 MariaDB 扩展语法）。
-- =============================================================

-- 1. 姓名拼音检索列 -------------------------------------------------
-- 存「首字母小写串」，例如「张三」→ "zs"；检索时用 LIKE 'zs%' 命中。
-- 允许为 NULL：历史数据由启动时的一次性回填任务补齐（utils/pinyin.ts 的 backfillPersonPinyin）。
ALTER TABLE `person`
  ADD COLUMN `name_pinyin` VARCHAR(64) DEFAULT NULL COMMENT '姓名拼音首字母(小写，检索用)' AFTER `name`,
  ADD INDEX `idx_person_pinyin` (`name_pinyin`);

-- 2. 状态联动规则表 -------------------------------------------------
-- 原来「迁出→停用 户籍人口 标签、迁入→启用 户籍人口 标签」写死在
-- modules/person.ts 的 syncPopulationTagsOnStatusChange 里，改一条规则要发版。
-- 抽成表后可在界面上配置；表为空时后端回退到原硬编码逻辑，保证升级不改变既有行为。
CREATE TABLE IF NOT EXISTS `status_link_rule` (
  `id`          BIGINT       NOT NULL AUTO_INCREMENT,
  `from_status` VARCHAR(20)  DEFAULT NULL COMMENT '原状态；NULL 表示不限制原状态',
  `to_status`   VARCHAR(20)  NOT NULL COMMENT '变更后的状态',
  `tag_id`      BIGINT       NOT NULL COMMENT '要联动的人员标签',
  `action`      VARCHAR(16)  NOT NULL DEFAULT 'ENABLE' COMMENT 'ENABLE=启用标签 / DISABLE=停用标签',
  `enabled`     TINYINT      NOT NULL DEFAULT 1 COMMENT '规则是否启用',
  `remark`      VARCHAR(255) DEFAULT NULL COMMENT '说明',
  `created_at`  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_slr` (`to_status`, `tag_id`, `action`),
  KEY `idx_slr_to` (`to_status`),
  KEY `idx_slr_tag` (`tag_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='人员状态与标签联动规则';

-- 3. 月度快照 -------------------------------------------------------
-- 每月一行指标一行记录，便于「今年每月总人口」这类趋势查询不必每次全表扫描。
CREATE TABLE IF NOT EXISTS `report_monthly_snapshot` (
  `id`         BIGINT        NOT NULL AUTO_INCREMENT,
  `month`      CHAR(7)       NOT NULL COMMENT '月份 YYYY-MM',
  `metric`     VARCHAR(48)   NOT NULL COMMENT '指标编码，见 modules/reports.ts 的 METRICS',
  `value`      DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT '指标值',
  `created_at` DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_rms` (`month`, `metric`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='月度统计快照';

-- 4. 新增菜单权限 ---------------------------------------------------
-- 用 ON DUPLICATE KEY 保证可重复执行（uk_perm_code 是唯一键）。
INSERT INTO `sys_permission` (`code`, `name`, `type`, `sort`) VALUES
  ('quality:view', '数据质量', 'MENU', 21),
  ('report:view',  '报表中心', 'MENU', 22)
ON DUPLICATE KEY UPDATE `name` = VALUES(`name`);

-- 管理员角色（role_id=1）授予新权限；NOT EXISTS 保证不重复插入。
INSERT INTO `sys_role_permission` (`role_id`, `permission_id`)
SELECT 1, p.id FROM `sys_permission` p
WHERE p.code IN ('quality:view', 'report:view')
  AND NOT EXISTS (
    SELECT 1 FROM `sys_role_permission` rp
    WHERE rp.role_id = 1 AND rp.permission_id = p.id
  );

-- 5. 默认联动规则：与原硬编码行为完全一致 ---------------------------
-- 迁出 → 停用「户籍人口」标签
INSERT INTO `status_link_rule` (`from_status`, `to_status`, `tag_id`, `action`, `remark`)
SELECT NULL, 'MOVED_OUT', t.id, 'DISABLE', '迁出后停用「户籍人口」标签（沿用原硬编码行为）'
FROM `tag_definition` t
WHERE t.code = 'HUKOU_POP'
  AND NOT EXISTS (
    SELECT 1 FROM `status_link_rule` r
    WHERE r.to_status = 'MOVED_OUT' AND r.tag_id = t.id AND r.action = 'DISABLE'
  );

-- 迁入 → 启用「户籍人口」标签
INSERT INTO `status_link_rule` (`from_status`, `to_status`, `tag_id`, `action`, `remark`)
SELECT NULL, 'MOVED_IN', t.id, 'ENABLE', '迁入后启用「户籍人口」标签（沿用原硬编码行为）'
FROM `tag_definition` t
WHERE t.code = 'HUKOU_POP'
  AND NOT EXISTS (
    SELECT 1 FROM `status_link_rule` r
    WHERE r.to_status = 'MOVED_IN' AND r.tag_id = t.id AND r.action = 'ENABLE'
  );
