-- V029 「人员档案 ↔ 家庭成员」两表对账修复
--
-- 背景：person.relation / person.family_id 与 family_member 是同一事实的两份存储。
-- 现在六条写入路径（新建人员、编辑人员、建户、并户、导入归户、移出成员）都会同时
-- 维护两张表，但那是逐步收口的；更早的导入批次只写了 person，家庭成员表是后来
-- 批量归户补出来的。于是库里会留下“人员列表说他在 A 户、家庭页说他在 B 户”这类
-- 错位，且不会抛任何异常，只会让家庭人数、按户筛选、导出名单三者互相对不上。
--
-- 本迁移只做**无歧义**的两类，方向固定：
--   family_member 是权威，person 是它的冗余副本（与 family.ts / person.ts 现有的
--   写同步方向一致：先写关联表，再回写人员表）。
--
-- 不修的（对账接口 GET /api/families/reconcile 会列出来）：
--   有归属却无在户记录、两表指向不同家庭、一人在多户、户主数不是 1、
--   已迁出却仍标记在户。这五类无论怎么改都是“猜”，猜错会造出更难看的数据，
--   必须由人确认。
--
-- 幂等：两条 UPDATE 的条件都收在“还没对齐”的状态上，第二次执行影响 0 行。
-- 纯 DML：不含 DDL，迁移器事务回滚有效。
-- 判定条件必须与 services/familyReconcile.ts 的 relation_diff / member_without_family
-- 保持一致，familyReconcile.test.ts 会逐条比对——只改一边，对账接口报的和迁移修的就
-- 不是同一批人。
--
-- 口径收紧（2026-10-29 首次部署后复盘）：线上第一次跑完对账，「有归属却无在户记录」
-- 报的 72 条**全部是 DEAD**。死亡/迁出只改状态、不置空 family_id，关联行则在状态变更时
-- 关闭，于是他们被当成「人在户里、档案却没关联」。这是正常的历史形态，不是错位。
-- 因此两条修复语句都限定在册人员，与 services/familyReconcile.ts 的 activeSql 过滤一致。
-- 本文件已按“不限定状态”的版本在线上执行过一次；收紧只影响新环境，旧环境无需补跑
-- （在册是原集合的子集，已被覆盖过）。

-- ---------- 1. 关系值不一致：以家庭成员表回写人员档案 ----------
-- 覆盖“person 有值但不同”与“person 为 NULL 而关联表有值”两种，
-- 用 NULL 安全比较（IS / NOT EXISTS）而不是普通 <>，否则 NULL 那半会被漏掉。
-- 只处理在册人员：非在册人员的关系值不属于「错位」，改它等于给历史添噪声。
-- SQLite 没有多表 UPDATE ... JOIN，这里写成相关子查询（person_id + family_id 在
-- family_member 上受 uk_fm 约束至多一行，取值确定）。
UPDATE `person`
   SET `relation` = (
     SELECT fm.`relation`
       FROM `family_member` fm
      WHERE fm.`person_id` = `person`.`id`
        AND fm.`status` = 1
        AND fm.`family_id` = `person`.`family_id`
   )
 WHERE `family_id` IS NOT NULL
   AND `status` IN ('NORMAL','MOVED_IN')
   AND EXISTS (
     SELECT 1
       FROM `family_member` fm
       JOIN `family` f ON f.`id` = fm.`family_id`
      WHERE fm.`person_id` = `person`.`id`
        AND fm.`status` = 1
        AND fm.`family_id` = `person`.`family_id`
   )
   AND NOT EXISTS (
     SELECT 1
       FROM `family_member` fm
      WHERE fm.`person_id` = `person`.`id`
        AND fm.`status` = 1
        AND fm.`family_id` = `person`.`family_id`
        AND fm.`relation` IS `person`.`relation`
   );

-- ---------- 2. 在户却没有家庭归属：补 family_id 与 relation ----------
-- 只处理“恰好只在一个家庭在户”的人。一人在多户属于歧义（对账接口的
-- multi_family 会列出来），自动挑一户等于替人做主，这里不做。
-- 只补在册人员：已死亡/迁出的人即使有在户残留行，补归属也只是给历史添噪声，
-- 且那本身属于 status_drift（人员状态与关联不一致），该由人确认。
UPDATE `person`
   SET `family_id` = x.`family_id`,
       `relation`  = x.`relation`
  FROM (
    SELECT fm.`person_id` AS person_id,
           MIN(fm.`family_id`) AS family_id,
           MIN(fm.`relation`) AS relation,
           COUNT(*) AS n
      FROM `family_member` fm
      JOIN `family` f ON f.`id` = fm.`family_id` AND f.`status` = 1
     WHERE fm.`status` = 1
     GROUP BY fm.`person_id`
  ) AS x
 WHERE x.`person_id` = `person`.`id`
   AND x.n = 1
   AND `person`.`family_id` IS NULL
   AND `person`.`status` IN ('NORMAL','MOVED_IN');
