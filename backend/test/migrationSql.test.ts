import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const MIG_DIR = path.resolve(__dirname, '../src/db/migrations');
const read = (f: string) => fs.readFileSync(path.join(MIG_DIR, f), 'utf8');

/** 去掉 SQL 注释再做方言检查：注释里写「以前 MySQL 是 …」不应被当成残留语法 */
function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/**
 * 迁移 SQL 的静态回归。
 *
 * 历史事故（MySQL 时代）：V009 曾写成
 *   INSERT INTO sys_permission (id, ...) VALUES ((SELECT MAX(id)+1 FROM sys_permission), ...)
 *   ON DUPLICATE KEY UPDATE ...
 * MySQL 不允许在 INSERT 的 VALUES 子查询中引用目标表自身（即便带 ON DUPLICATE KEY），
 * 报 ER_UPDATE_TABLE_USED(1093)，导致容器反复崩溃重启、服务完全不可用。
 *
 * v2.9.0 起数据库是 SQLite（better-sqlite3），迁移方言与幂等写法整体换了：
 *   - 唯一约束用 `UNIQUE (...)` 或 `CREATE UNIQUE INDEX [IF NOT EXISTS]`，不再查 information_schema + PREPARE；
 *   - 幂等写入用 `ON CONFLICT (...) DO UPDATE ...` / `INSERT OR IGNORE`；
 *   - SQLite 没有多表 `UPDATE ... JOIN`，一律改写为子查询或 `UPDATE ... FROM`；
 *   - 时间函数 NOW()/CURDATE()/DATE_FORMAT()/TIMESTAMPDIFF() 由 config/db.ts 注册成 SQLite 自定义函数。
 * 下面这些静态断言守住「同一类坑不要再踩」。
 */

describe('V009 人员删除权限', () => {
  const sql = read('V009__person_delete_permission.sql');

  it('新增 person:delete 权限', () => {
    expect(sql).toContain("'person:delete'");
    expect(sql).toContain('删除人员');
  });

  /**
   * 核心回归：不得出现「INSERT ... VALUES ((SELECT ... FROM 目标表)」。
   * sys_permission.id 是自增主键，完全不需要显式给 id。
   */
  it('不在VALUES 中用子查询读取目标表自身的 id', () => {
    // 匹配形如 VALUES ((SELECT ... FROM `sys_permission`
    expect(
      /VALUES\s*\(\s*\(\s*SELECT[^)]*FROM\s+`?sys_permission`?/i.test(sql),
      'VALUES 里用子查询读 sys_permission 会触发 MySQL 1093（且没有任何必要）'
    ).toBe(false);
  });

  it('依赖自增主键，不显式插入 id 列', () => {
    expect(
      /INSERT\s+INTO\s+`?sys_permission`?\s*\(\s*`?id`?/i.test(sql),
      'sys_permission.id 是自增主键，显式插入 id 是多余且易错的'
    ).toBe(false);
  });

  it('靠唯一索引 + ON CONFLICT 保证幂等（迁移可重复执行）', () => {
    expect(sql).toMatch(/ON\s+CONFLICT\s*\(\s*code\s*\)\s+DO\s+UPDATE/i);
  });

  it('角色授权用 INSERT OR IGNORE（uk_rp 唯一索引防重复插入）', () => {
    expect(sql).toMatch(/INSERT\s+OR\s+IGNORE\s+INTO/i);
    expect(sql).toContain('SYSTEM_ADMIN');
  });

  it('是纯 DML，无 DDL —— 迁移器事务回滚对它有效，不会留半完成状态', () => {
    expect(
      /^\s*(ALTER|CREATE|DROP|TRUNCATE|RENAME)\s/im.test(sql),
      '含 DDL 时迁移失败会留下半完成结构，迁移应保持纯 DML'
    ).toBe(false);
  });
});

describe('全部迁移的方言与自引用子查询检查', () => {
  function migrationFiles(): string[] {
    return fs.readdirSync(MIG_DIR).filter((f) => /^V\d+__.+\.sql$/.test(f));
  }

  it('任何迁移都不在 INSERT VALUES 中引用目标表自身', () => {
    const violations: string[] = [];
    for (const f of migrationFiles()) {
      const sql = read(f);
      // 抓取 INSERT INTO <table> ... VALUES ((SELECT ... FROM <同表>
      const re = /INSERT\s+(?:IGNORE\s+)?INTO\s+`?(\w+)`?[^;]*?VALUES\s*\(\s*\(\s*SELECT\b[^;]*?\bFROM\b\s*`?(\w+)`?/gis;
      let m: RegExpExecArray | null;
      while ((m = re.exec(sql)) !== null) {
        if (m[1].toLowerCase() === m[2].toLowerCase()) {
          violations.push(`${f}: ${m[1]}`);
        }
      }
    }
    expect(violations, '存在 INSERT VALUES 引用目标表自身的迁移').toEqual([]);
  });

  it('不含 MySQL 专有写法（SQLite 方言守卫）', () => {
    const bad: string[] = [];
    const checks: Array<[string, RegExp]> = [
      ['ON DUPLICATE KEY', /ON\s+DUPLICATE\s+KEY/i],
      ['INSERT IGNORE', /INSERT\s+IGNORE\b/i],
      ['ENGINE=InnoDB', /ENGINE\s*=\s*InnoDB/i],
      ['AUTO_INCREMENT 关键字', /\bAUTO_INCREMENT\b/i],
      ['ON UPDATE CURRENT_TIMESTAMP', /ON\s+UPDATE\s+CURRENT_TIMESTAMP/i],
      ['information_schema', /information_schema/i],
      ['PREPARE ... FROM', /PREPARE\s+\w+\s+FROM/i],
      ['DATE_SUB/DATE_ADD', /\bDATE_(?:SUB|ADD)\s*\(/i],
      ['STR_TO_DATE', /\bSTR_TO_DATE\s*\(/i],
      ['CHAR_LENGTH', /\bCHAR_LENGTH\s*\(/i],
      ['CAST ... AS UNSIGNED', /AS\s+UNSIGNED\b/i],
      ['GROUP_CONCAT ... ORDER BY/SEPARATOR', /GROUP_CONCAT\s*\([^)]*(?:ORDER\s+BY|SEPARATOR)/i],
      ['多表 UPDATE ... JOIN', /^\s*UPDATE\s+`?\w+`?(?:\s+(?:AS\s+)?\w+)?\s+JOIN\b/im],
    ];
    for (const f of migrationFiles()) {
      const sql = stripSqlComments(read(f));
      for (const [label, re] of checks) {
        if (re.test(sql)) bad.push(`${f}: ${label}`);
      }
    }
    expect(bad, `迁移中残留 MySQL 专有写法：\n${bad.join('\n')}`).toEqual([]);
  });

  it('权限/角色相关迁移均有幂等保障', () => {
    const v009 = read('V009__person_delete_permission.sql');
    expect(v009).toMatch(/ON\s+CONFLICT|INSERT\s+OR\s+IGNORE/i);
  });
});

describe('V024 人口标签随状态联动', () => {
  const sql = read('V024__population_tags_status_sync.sql');
  const code = stripSqlComments(sql);

  it('给 import_pending 补 person_status 列（SQLite 迁移事务内只执行一次，无需动态守卫）', () => {
    expect(sql).toContain('`import_pending`');
    expect(sql).toContain('`person_status`');
    expect(sql).toMatch(/ALTER\s+TABLE\s+`import_pending`\s+ADD\s+COLUMN\s+`person_status`/i);
    // 旧 MySQL 写法（查元数据 + PREPARE）在 SQLite 不可用，也不应再出现
    expect(code).not.toContain('information_schema');
    expect(code).not.toMatch(/PREPARE\s+\w+\s+FROM/i);
  });

  it('先留痕再停用（顺序错了就追溯不到本来要动哪些行）', () => {
    const logAt = sql.indexOf('INSERT INTO tag_change_log');
    const updateAt = sql.indexOf('UPDATE person_tag');
    expect(logAt).toBeGreaterThan(-1);
    expect(updateAt).toBeGreaterThan(logAt);
  });

  it('只处理非在册人员，且按编码定位而不是硬编码主键', () => {
    expect(sql).toMatch(/p\.status\s+IN\s*\('MOVED_OUT',\s*'DEAD'\)/);
    expect(sql).toContain("td.code IN ('HUKOU_POP', 'FLOATING_POP')");
    // 硬编码标签 id 会在换了环境（自增序列不同）后静默改错标签
    expect(sql).not.toMatch(/tag_id\s*=\s*\d+/);
    expect(sql).not.toMatch(/pt\.tag_id\s*IN\s*\(\s*\d/);
  });

  it('停用条件收敛到 ACTIVE，重复执行影响 0 行', () => {
    expect(sql).toMatch(/WHERE status = 'ACTIVE'/);
  });
});

describe('V025 家庭成员关联随人员状态收口', () => {
  const sql = read('V025__family_member_status_reconcile.sql');

  it('已迁出/死亡的成员标记离开，离户日期取人员档案的状态日期', () => {
    expect(sql).toMatch(/person WHERE status IN \('MOVED_OUT', 'DEAD'\)/);
    expect(sql).toMatch(/SET status = 0/);
    expect(sql).toContain('leave_date = COALESCE(leave_date, (SELECT p.status_date FROM person p WHERE p.id = family_member.person_id))');
  });

  it('反向收口必须排除「手工移出家庭」（那是有意解除归属）', () => {
    // 手工移除会同时清空 person.family_id，状态联动不会——两者的区别只在这一点
    expect(sql).toContain('p.family_id IS NOT NULL');
  });

  it('可重跑：条件收敛到当前状态，第二次执行影响 0 行', () => {
    expect(sql).toContain('WHERE status = 1');
    expect(sql).toContain('WHERE status = 0');
  });

  it('不再使用多表 UPDATE ... JOIN（SQLite 不支持），也不删除任何档案', () => {
    expect(sql).not.toMatch(/^\s*UPDATE\s+family_member\s+fm\s*\n?JOIN\s+person/im);
    expect(sql).not.toMatch(/DELETE\s+FROM/i);
  });
});

describe('V026 下线家庭标签功能', () => {
  const sql = read('V026__drop_family_tags.sql');

  it('先删引用（family_tag、变更流水）再删定义（tag_definition）', () => {
    const dropTag = sql.indexOf('DROP TABLE IF EXISTS `family_tag`');
    const delLog = sql.indexOf("DELETE FROM `tag_change_log` WHERE `object_type` = 'FAMILY'");
    const delDef = sql.indexOf("DELETE FROM `tag_definition` WHERE `object_type` = 'FAMILY'");
    expect(dropTag).toBeGreaterThan(-1);
    expect(delLog).toBeGreaterThan(dropTag);
    expect(delDef).toBeGreaterThan(delLog);
  });

  it('可重跑：DROP 带 IF EXISTS，DELETE 不依赖先决状态', () => {
    expect(sql).toContain('DROP TABLE IF EXISTS');
    // 删除条件都是静态值，第二次执行影响 0 行
    expect(sql).toMatch(/WHERE `object_type` = 'FAMILY'/);
  });

  it('只删家庭维度，不触碰人口标签与家庭档案', () => {
    expect(sql).not.toMatch(/DELETE FROM `?person_tag`?/i);
    expect(sql).not.toMatch(/DELETE FROM `?family`?\s*;|DELETE FROM `?family`?\s*\n/i);
    expect(sql).not.toMatch(/DROP TABLE IF EXISTS `?(family|person)`/);
  });
});

describe('V030 唯一索引与幂等键表', () => {
  const sql = read('V030__idempotency_and_unique_keys.sql');
  const code = stripSqlComments(sql);

  it('person_tag 存量重复先留痕停用，再清理孤儿行，最后建唯一索引', () => {
    expect(sql).toMatch(/UPDATE `?person_tag`?\s/);
    expect(sql).toContain('DELETE FROM person_tag');
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS `uk_pt_person_tag` ON `person_tag` \(`person_id`, `tag_id`\)/i);
    // SQLite 用 IF NOT EXISTS 保证可重跑，不再查 information_schema + PREPARE
    expect(code).not.toContain('information_schema');
    expect(code).not.toMatch(/PREPARE\s+\w+\s+FROM/i);
    // 多表 UPDATE ... JOIN 不可用
    expect(sql).not.toMatch(/^\s*UPDATE\s+person_tag\s+pt\s*\n?\s*JOIN/im);
  });

  it('id_card 空字符串归一化为 NULL 后再保证唯一索引', () => {
    expect(sql).toContain("UPDATE person SET id_card = NULL WHERE id_card = ''");
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS `uk_person_idcard` ON `person` \(`id_card`\)/i);
  });

  it('幂等键表字段满足 middleware 的抢占与回放需求', () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS `idempotency_keys`/);
    expect(sql).toMatch(/`key` TEXT NOT NULL PRIMARY KEY/);
    expect(sql).toContain('user_id INTEGER NOT NULL');
    expect(sql).toContain('scope TEXT NOT NULL');
    expect(sql).toContain('response TEXT');
    expect(sql).toContain('expires_at TEXT');
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS `idx_expires` ON `idempotency_keys` \(expires_at\)/);
  });
});
