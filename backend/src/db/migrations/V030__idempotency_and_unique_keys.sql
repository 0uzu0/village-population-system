-- V030: 数据正确性加固
--   1) person_tag 补 (person_id, tag_id) 唯一键，防止并发打标签产生重复关联；
--      存量重复行保留最早一条，其余置为 INACTIVE，历史日志不受影响。
--   2) person.id_card 空字符串归一化为 NULL，并显式保证唯一索引存在
--      （V001 建表时已有 uk_person_idcard，用于修复历史库被手工删索引的情况）。
--   3) 幂等键表：写接口用 X-Idempotency-Key 防重复提交。
-- SQLite 支持 CREATE UNIQUE INDEX IF NOT EXISTS，无需 information_schema + PREPARE。

UPDATE person_tag
   SET status = 'INACTIVE', expire_date = CURDATE()
  FROM (
    SELECT person_id, tag_id, MIN(id) AS keep_id
    FROM person_tag
    GROUP BY person_id, tag_id
    HAVING COUNT(*) > 1
  ) AS dup
 WHERE dup.person_id = person_tag.person_id
   AND dup.tag_id = person_tag.tag_id
   AND person_tag.id <> dup.keep_id;

DELETE FROM person_tag
WHERE id IN (
  SELECT id FROM (
    SELECT pt.id
    FROM person_tag pt
    JOIN (
      SELECT person_id, tag_id, MIN(id) AS keep_id
      FROM person_tag
      GROUP BY person_id, tag_id
      HAVING COUNT(*) > 1
    ) dup ON dup.person_id = pt.person_id AND dup.tag_id = pt.tag_id
    WHERE pt.id <> dup.keep_id
      AND pt.id NOT IN (SELECT object_id FROM tag_change_log WHERE object_type = 'PERSON_TAG')
  ) AS orphan_rows
);

CREATE UNIQUE INDEX IF NOT EXISTS `uk_pt_person_tag` ON `person_tag` (`person_id`, `tag_id`);

UPDATE person SET id_card = NULL WHERE id_card = '';

CREATE UNIQUE INDEX IF NOT EXISTS `uk_person_idcard` ON `person` (`id_card`);

CREATE TABLE IF NOT EXISTS `idempotency_keys` (
`key` TEXT NOT NULL PRIMARY KEY,
user_id INTEGER NOT NULL,
scope TEXT NOT NULL,
response TEXT DEFAULT NULL,
created_at TEXT DEFAULT NULL,
expires_at TEXT DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS `idx_expires` ON `idempotency_keys` (expires_at);
