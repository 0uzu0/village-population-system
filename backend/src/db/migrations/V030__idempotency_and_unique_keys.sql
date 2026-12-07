-- V030: 数据正确性加固
--   1) person_tag 补 (person_id, tag_id) 唯一键，防止并发打标签产生重复关联；
--      存量重复行保留最早一条，其余置为 INACTIVE，历史日志不受影响。
--   2) person.id_card 空字符串归一化为 NULL，并显式保证唯一索引存在
--      （V001 建表时已有 uk_person_idcard，用于修复历史库被手工删索引的情况）。
--   3) 幂等键表：写接口用 X-Idempotency-Key 防重复提交。
-- MySQL 没有 CREATE INDEX IF NOT EXISTS，这里用 information_schema + PREPARE 保证可重复执行。

UPDATE person_tag pt
  JOIN (
    SELECT person_id, tag_id, MIN(id) AS keep_id
    FROM person_tag
    GROUP BY person_id, tag_id
    HAVING COUNT(*) > 1
  ) dup ON dup.person_id = pt.person_id AND dup.tag_id = pt.tag_id
SET pt.status = 'INACTIVE', pt.expire_date = NOW()
WHERE pt.id <> dup.keep_id;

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

SET @idx_exists = (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'person_tag'
    AND INDEX_NAME = 'uk_pt_person_tag');
SET @sql = IF(@idx_exists = 0,
  'CREATE UNIQUE INDEX uk_pt_person_tag ON person_tag (person_id, tag_id)',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

UPDATE person SET id_card = NULL WHERE id_card = '';

SET @idx_exists = (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'person'
    AND INDEX_NAME = 'uk_person_idcard');
SET @sql = IF(@idx_exists = 0,
  'CREATE UNIQUE INDEX uk_person_idcard ON person (id_card)',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  `key` VARCHAR(191) NOT NULL PRIMARY KEY,
  user_id INT NOT NULL,
  scope VARCHAR(64) NOT NULL,
  response JSON DEFAULT NULL,
  created_at DATETIME DEFAULT NULL,
  expires_at DATETIME DEFAULT NULL,
  INDEX idx_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
