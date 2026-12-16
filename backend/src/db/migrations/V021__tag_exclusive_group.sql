-- =============================================================
-- V021 标签互斥组（数据驱动）
-- =============================================================
-- 背景：户籍人口 / 流动人口「只能留一个」这条规则，此前在三个地方各写了一遍——
-- 后端 SQL 判定、PC 建档表单、APP 的标签 chip——而且都硬编码了
-- HUKOU_POP / FLOATING_POP 两个编码。将来再加一组互斥（例如低保户与特困供养）
-- 就要三端各改一次代码、各发一次版，任何一端漏改就会出现「前端拦住了、
-- 后端没拦」或「两屏数字对不上」。
--
-- 改成数据：标签自己声明属于哪个互斥组、组内优先级（越小越优先），
-- 判定逻辑统一读这两列。以后加互斥只要一条 UPDATE。
--
-- 默认值说明：exclusive_priority 默认 100，新增组内标签时不用显式赋值就排在
-- 已有标签之后，符合「新加的口径优先级低」的直觉；确需插队时再调小。
--
-- ⚠️ 本文件必须可重跑（历史事故教训，原文见仓库 git 历史）
-- 迁移执行器把整个文件包在一个事务里；SQLite 的 DDL 与 DML 同样在事务内，失败会整体回滚，
-- 因此这里不再需要 MySQL 时代的 information_schema + PREPARE 动态判断，
-- 直接 ALTER 即可（新版本只执行一次）。
--
-- 同时，存量收口在 SQLite 下写成「相关子查询」：SQLite 没有 MySQL 的多表 UPDATE ... JOIN
-- 语法，也不存在 MySQL 的 ER_UPDATE_TABLE_USED(1093) 限制。

-- 1a. 加列 exclusive_group
ALTER TABLE `tag_definition` ADD COLUMN `exclusive_group` VARCHAR(32) DEFAULT NULL;

-- 1b. 加列 exclusive_priority
ALTER TABLE `tag_definition` ADD COLUMN `exclusive_priority` INTEGER NOT NULL DEFAULT 100;

-- 2. 户籍优先：户籍是事实属性、流动是暂态，冲突时保留事实。
-- 这也是 v2.1.0 以来一直沿用的裁决规则，此处只是把它从代码搬到数据。
UPDATE `tag_definition` SET `exclusive_group` = 'HUKOU_FLOATING', `exclusive_priority` = 10
 WHERE `code` = 'HUKOU_POP';
UPDATE `tag_definition` SET `exclusive_group` = 'HUKOU_FLOATING', `exclusive_priority` = 20
 WHERE `code` = 'FLOATING_POP';

-- 3. 存量一次性收口：同组内有多枚生效标签的人员，只保留优先级最高的那枚。
-- 与 V017/V019 同样的口径：先留痕、再停用，operator_id 为 NULL 表示系统迁移自动处理。
-- 自连接会因「同一个人有多个更高优先级标签」而出现重复行，用 SELECT DISTINCT 去重。
-- 这里刻意不用 GROUP BY：DISTINCT 的去重语义完全够用，而且不依赖 sql_mode 里的
-- ONLY_FULL_GROUP_BY 是否认可「按主键分组 → 其余列函数依赖」这条推断。
INSERT INTO `tag_change_log` (object_type, object_id, tag_id, action, operator_id, remark)
SELECT DISTINCT 'PERSON', pt_lose.person_id, pt_lose.tag_id, 'REMOVE', NULL,
       '标签互斥组修复：同一人在同组内存在更高优先级的标签，按优先级停用本条'
FROM `person_tag` pt_lose
JOIN `tag_definition` td_lose ON td_lose.id = pt_lose.tag_id
JOIN `person_tag` pt_keep
  ON pt_keep.person_id = pt_lose.person_id AND pt_keep.status = 'ACTIVE'
JOIN `tag_definition` td_keep
  ON td_keep.id = pt_keep.tag_id
 AND td_keep.exclusive_group = td_lose.exclusive_group
 AND td_keep.exclusive_priority < td_lose.exclusive_priority
WHERE pt_lose.status = 'ACTIVE'
  AND td_lose.exclusive_group IS NOT NULL;

UPDATE `person_tag`
   SET `status` = 'INACTIVE', `expire_date` = CURDATE()
 WHERE `status` = 'ACTIVE'
   AND EXISTS (
     SELECT 1
     FROM `tag_definition` td_lose
     JOIN `tag_definition` td_keep
       ON td_keep.`exclusive_group` = td_lose.`exclusive_group`
      AND td_keep.`exclusive_priority` < td_lose.`exclusive_priority`
     WHERE td_lose.`id` = `person_tag`.`tag_id`
       AND td_lose.`exclusive_group` IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM `person_tag` pt_keep
         WHERE pt_keep.`person_id` = `person_tag`.`person_id`
           AND pt_keep.`status` = 'ACTIVE'
           AND pt_keep.`tag_id` = td_keep.`id`
       )
   );
