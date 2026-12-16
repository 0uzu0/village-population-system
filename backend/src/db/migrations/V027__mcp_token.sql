-- =============================================================
-- V027 MCP 长期访问令牌
-- =============================================================
-- 背景：MCP 端点是 POST /api/mcp，鉴权完全复用网页登录的 JWT（7 天有效）。
-- 这对「偶尔用 AI 查一次」没问题，但对真实用法（Claude Desktop / Cherry Studio
-- 这类客户端把配置存成 JSON 常驻）很别扭：每 7 天要去改一次配置文件里的
-- token，改密码会让所有客户端静默失效，而且没地方单独吊销某一台设备。
--
-- 做法：单开一张表存长期令牌，与 JWT 并存（不是替换）。
--   - JWT：给人用，短命，跟着浏览器会话走
--   - mcp_token：给机器用，长命，可单独吊销，可限定只读
--
-- 四个安全决定（每一个都是刻意的，改动前先看这里）：
-- 1. **库中不存明文**，只存 sha256。明文仅在创建响应里返回一次，之后任何接口
--    都拿不回来。库被拖走也不能直接冒充 AI 客户端。
-- 2. **不绑邮箱手机号之类的身份，强制绑 user_id**：每次调用按 user_id 重新加载
--    权限集合，所以管理员在网页上给某人降权，那台设备的令牌下一次调用就降权了，
--    不需要吊销重发。
-- 3. **绑签发时的 token_version**：改密码 / 停用账号会把 sys_user.token_version +1，
--    所有令牌随之失效（与 JWT 同一套失效语义）。「长期」指的是不像 JWT 那样
--    固定 7 天到期，而不是「改密码也杀不掉」——否则手机丢了改密码会发现 AI 还能用。
-- 4. **scope 默认 read**：长期令牌泄露的代价远大于短命 JWT，默认只给只读；
--    要写入必须显式创建 write 令牌，且仍受 MCP_WRITE_LEVEL 全局开关约束
--    （两个开关取更严的那个）。
--
-- 无外键（全库统一约定）。本系统不提供删除用户的接口，停用账号会把
-- sys_user.token_version +1，名下令牌随之全部失效，所以不存在「孤儿令牌」。
-- CREATE TABLE IF NOT EXISTS，本文件可重跑。

CREATE TABLE IF NOT EXISTS `mcp_token` (
`id` INTEGER PRIMARY KEY AUTOINCREMENT,
`user_id` INTEGER NOT NULL,
`name` TEXT NOT NULL,
`token_hash` TEXT NOT NULL,
`token_prefix` TEXT NOT NULL,
`scope` TEXT NOT NULL DEFAULT 'read',
`token_version` INTEGER NOT NULL DEFAULT 0,
`expires_at` TEXT NULL DEFAULT NULL,
`last_used_at` TEXT NULL DEFAULT NULL,
`last_used_ip` TEXT NULL DEFAULT NULL,
`revoked_at` TEXT NULL DEFAULT NULL,
`created_at` TEXT NOT NULL DEFAULT (datetime('now','localtime')),
UNIQUE (`token_hash`)
);

CREATE INDEX IF NOT EXISTS `idx_mcp_token_user` ON `mcp_token` (`user_id`, `revoked_at`);
