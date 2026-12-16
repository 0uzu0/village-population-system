-- V012: 村庄负责人 / 联系方式
-- 背景：网格管理「按小村庄」维度的村庄取自 person.village（导入时由户籍地址推导），
--       grid 表只有网格负责人（无手机号），村庄本身没有任何负责人数据。
--       原先该信息只存在浏览器 localStorage，换设备/清缓存即丢失、也无法多人共享，
--       现改为落库，按村庄名维护一份联系方式。
--
-- 设计取舍：
-- 1. 单独一张窄表 village_contact，不往 person 上挂（联系人是村庄级、不是人级），
--    也不改 grid 表（村庄与网格是多对多：一个村可能跨多个网格）。
-- 2. 村庄名即业务主键（uk_vc_village 唯一索引），配合 INSERT ... ON CONFLICT DO UPDATE
--    做幂等 upsert；不显式给 id（自增主键），迁移可重复执行。
-- 3. 权限复用已有 grid:manage，不新增权限项。

CREATE TABLE IF NOT EXISTS `village_contact` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`village_name` TEXT NOT NULL,
`manager` TEXT DEFAULT NULL,
`phone` TEXT DEFAULT NULL,
`created_by` INTEGER DEFAULT NULL,
`updated_by` INTEGER DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
`updated_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`village_name`)
);

CREATE TRIGGER IF NOT EXISTS `trg_village_contact_updated_at` AFTER UPDATE ON `village_contact` FOR EACH ROW WHEN NEW.`updated_at` IS OLD.`updated_at` BEGIN UPDATE `village_contact` SET `updated_at` = datetime('now','localtime') WHERE `id` = NEW.`id`; END;
