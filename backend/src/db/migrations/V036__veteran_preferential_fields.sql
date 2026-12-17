-- =============================================================
-- V036 退役军人与优抚对象补充字段
-- =============================================================
-- 业务要求：
--   1) 退役军人档案补充「入伍时间」「退伍时间」——按填表说明精确到月（YYYY-MM），
--      只存到月：源表里大量是「1975年01月」这种写法，存日期只会凭空多出「1 日」。
--   2) 优抚对象补充「系统内身份类别」——即源表「优抚类别」列（残疾军人、
--      烈士遗属、因公牺牲军人遗属、病故军人遗属、在乡复员人员、带病回乡军人、
--      参战退役人员、60 周岁以上农村籍退役士兵、部分老年烈士子女），
--      存字典码，候选值由 sys_dict(preferential_identity) 维护；
--      字典文案与区退役军人事务局 2025 年核对统计表用词对齐。
--
-- 三列都允许 NULL：绝大多数在册人员既不是退役军人也不是优抚对象。
-- 新库从零建时 V001 建 person 表后本迁移追加列，与老库升级走同一条路径。
-- =============================================================

ALTER TABLE `person` ADD COLUMN `enlist_date` TEXT DEFAULT NULL;
ALTER TABLE `person` ADD COLUMN `discharge_date` TEXT DEFAULT NULL;
ALTER TABLE `person` ADD COLUMN `preferential_identity` TEXT DEFAULT NULL;

-- 字典：优抚对象「系统内身份类别」候选项（先删后插，可重复执行）
DELETE FROM `sys_dict` WHERE `dict_type` = 'preferential_identity';
INSERT INTO `sys_dict` (`dict_type`,`dict_label`,`dict_value`,`sort`) VALUES
  ('preferential_identity','残疾军人','DISABLED',1),
  ('preferential_identity','烈士遗属','MARTYR_FAMILY',2),
  ('preferential_identity','因公牺牲军人遗属','MARTYR_DUTY_FAMILY',3),
  ('preferential_identity','病故军人遗属','MARTYR_ILLNESS_FAMILY',4),
  ('preferential_identity','在乡复员人员','DEMOBILIZED',5),
  ('preferential_identity','带病回乡军人','RETURNED_SICK',6),
  ('preferential_identity','参战退役人员','COMBAT_PARTICIPANT',7),
  ('preferential_identity','60周岁以上农村籍退役士兵','RURAL_VETERAN_60',8),
  ('preferential_identity','部分老年烈士子女','MARTYR_CHILD',9);
