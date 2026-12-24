# Decision 0003 — 存储、认证与实时通道

## Context

项目需要零外部依赖即可自托管，单机个人场景，数据量中等（消息数万级）；同时管理端与 Bot 调用需要明确的认证边界。

## Decision

- **存储**：SQLite 文件，经 Node 24 内置 `node:sqlite`（同步 API，WAL 模式）。不使用 ORM；仓储函数集中在 `server/src/services/*`，SQL 预编译。迁移用 `PRAGMA user_version` + 有序 SQL 列表。
- **管理端认证**：`ADMIN_TOKEN`（环境变量或首次启动随机生成，写入 `data/admin-token.txt`，权限 0600，日志只打印文件路径）。`POST /api/auth/login` 用常量时间比较后下发 HMAC 会话 Cookie（HttpOnly、SameSite=Strict、7 天）；同时接受 `Authorization: Bearer <ADMIN_TOKEN>` 便于脚本。
- **Bot API 认证**：`/api/v1/*` 使用独立的 API Token（`wxbr_` 前缀，数据库仅存 SHA-256 哈希与前缀；创建时一次性返回明文）。管理会话也可调用 `/api/v1/messages` 便于控制台发消息。
- **Sidecar 认证**：每个账号的 `adapterConfig.apiKey` 作为 Bearer 发给 sidecar；核心不校验入站 sidecar 请求（核心只主动连接 sidecar），因此无需暴露入站端口。
- **实时更新**：管理端用 SSE（`GET /api/events`）接收 `message / account / outbox / rule / risk / webhook` 事件；前端 React Query 在事件到达时失效对应查询。避免引入 WebSocket 服务端依赖。

## Consequences

- 单机部署简单：一个进程、一个数据文件；备份即复制 `data/`。
- 同步 SQLite 调用在单进程事件循环中天然串行，无并发写竞争；长事务不存在。
- 会话 Cookie 无状态，修改 ADMIN_TOKEN 即失效全部会话。
