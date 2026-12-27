# 架构说明

wx-bridge 是一个单进程、自托管的 Node.js 服务，前端为同源托管的 React 单页应用，数据落在本地 SQLite 文件。微信传输通过 sidecar 解耦（见 [sidecar-protocol.md](sidecar-protocol.md)）。

## 1. 组件总览

```text
┌──────────────────────────── 浏览器（管理控制台）────────────────────────────┐
│ React 19 + Vite + Ant Design 6 + beUI 动效组件 + TanStack Query             │
│ 登录 Cookie 会话 · SSE /api/events 失效刷新 · 管理 API                        │
└───────────────────────────────────┬──────────────────────────────────────────┘
                                    │ HTTP（同源）
┌───────────────────────────────────▼──────────────────────────────────────────┐
│ Fastify 5（server/src/app.ts）                                                │
│  认证钩子：管理 Cookie/Bearer、Bot Token（/api/v1/*）                          │
│  路由：auth · accounts · messages · rules · agent · outbox · integrations     │
│        overview · bot-api · events(SSE) · dev(仅开发路由开关)                  │
├──────────────────────────────────────────────────────────────────────────────┤
│ Bridge 组合根（server/src/bridge.ts）                                          │
│  AccountService   账号状态机 / 风控熔断 / 风险事件                              │
│  MessageService   入站去重入库 / 出站记录 / 联系人缓存 / 会话与搜索              │
│  RuleService      自动回复匹配 / 试跑 / 冷却与上限                              │
│  OutboxService    入队校验 / outbox 状态机 / 幂等                           │
│  SendScheduler    调度循环 / 调用策略 / 失败分类 / 设置节奏                      │
│  TokenService     Bot 令牌（SHA-256 哈希存储）                                  │
│  WebhookService   订阅 / HMAC 签名投递 / 指数退避重试 / 投递记录                 │
│  InsightsService  额度快照 / 24h 趋势 / 概览聚合                                │
│  AccountRuntime   适配器启停 / 入站分发 / 恢复唤醒                              │
│  EventBus         进程内事件 → SSE 与风控 Webhook                               │
├──────────────────────────────────────────────────────────────────────────────┤
│ AdapterRegistry                                                                │
│   MockAdapter（开发测试）    SidecarAdapter（HTTP + SSE 客户端，自动重连）        │
└───────────────────────────────────┬──────────────────────────────────────────┘
                                    │ HTTP + SSE（Bearer apiKey）
                       ┌────────────▼─────────────┐
                       │ sidecar（native_core）   │── wx CLI/daemon ──▶ wx-bridge 原生内核协议 ──▶ 微信
                       └──────────────────────────┘
```

`server/src/db/` 使用 Node 24 内置 `node:sqlite`（`DatabaseSync`，WAL，外键开启）；迁移为 `PRAGMA user_version` 驱动的有序 SQL 列表（`migrations.ts`），每个迁移在事务中执行。数据库文件默认 `data/wx-bridge.sqlite`（CLI 管理时为 `~/.local/share/wx-bridge/core/wx-bridge.sqlite`）。当前 schema 版本 16（v2 新增 `rule_once` 表与 `webhook_deliveries.next_attempt_at` 持久化重试计划；v3 新增以 `(account_id, wxid)` 为主键的 `users` 用户目录、旧消息回填与消息插入触发器；v4 新增 `users` 的 `note/tags_json/profile_json` 与 `user_memories` 用户记忆表；v5 新增 `onebot_entities` OneBot v11 数字 ID 映射表；v6 新增 `agent_sessions`、`agent_messages`、`agent_runs`；v7 重建 `outbox`，扩展 `kind` 为 `text/image/file` 并增加 `media_path`；v8 为 `messages` 增加 `media_path` 供出站图片预览；v9 扩展 `outbox.kind` 支持 `voice/video`；v10 为 `agent_runs` 增加 `attachment_message_ids` 保存运行附件 ID 以支持多轮图片上下文；v11 合并历史出站消息与自身回声重复并回填 external_id；v12 重建 outbox 扩展 `kind=sticker` 并保留外键级联删除；v13 为 `messages` 增加 `role`（user/agent/system，按历史 outbox `meta.agent` 回填 Agent 消息）与 `meta_json` 结构元数据；v14 新增 `agent_reply_overrides` 保存按会话/群聊的自动回复覆盖，随账号外键级联删除；v15 新增 `messages` AFTER INSERT 触发器 `trg_messages_new_conversation_reply_off`，会话首次出现且无显式覆盖时写入 `mode=off`，使新会话/新群聊默认关闭自动回复；已有会话与后续显式 `on`/`inherit` 不被覆盖；v16 新增 `social_actions`（社交写动作审计、幂等键唯一索引、pending/completed/failed/unknown 状态）与 `friend_request_rejections`（原生内核不支持远端拒绝时的本地拒绝/取消记录，按 requestId+version 隐藏）。

## 2. 关键数据流

### 2.1 入站消息

```text
adapter 回调 / SSE message
  → AccountRuntime.handleInbound(accountId, inbound)
      → MessageService.ingest：externalId 去重 → 写 messages → upsert contacts → emit "message"
      → isSelf ? 结束 : RuleService.onInbound(account, message)
            → 群聊 @ 检查 → 规则按优先级遍历 → 冷却/日上限/一次性检查 → 渲染模板
            → OutboxService.enqueue(source=rule, priority=10, humanDelay=true)
      → WebhookService.publish("message.inbound", {accountId, message})
```

重复的 `externalId` 直接返回已有消息，不触发规则或 Webhook。

### 2.2 外发消息

```text
规则 / Bot API / 控制台
  → OutboxService.enqueue：账号存在且启用、非暂停；内容规范与长度；幂等键；重复内容；群发模式
      → outbox(pending, notBefore, nextAttemptAt)
SendScheduler.tick（setInterval tickMs，单飞互斥）
  → AccountRuntime.autoResumeDue()：到期 risk_paused → online/offline 并唤醒队列
  → OutboxService.duePending(now)：pending 且 nextAttemptAt<=now，按 priority DESC, created_at ASC
  → policy.evaluateSend（纯函数）：
        defer   → outbox 保持 pending，写 decision/reason，nextAttemptAt=until
        expire  → status=expired
        block   → status=blocked
        send    → markSending（attempts+1，status=sending，条件更新防并发）
  → Adapter.send（Mock 或 Sidecar POST /messages）
        成功 → MessageService.recordOutbound + outbox=sent/sent_at/sent_as_reply/policy reason
               + accounts.paceUntil = sentAt + minGapMs + jitter
        risk → AccountService.reportRisk（暂停 + 事件）→ 任务待恢复重试或失败
        transient/offline → 指数退避重试或 failed
        invalid/unsupported → failed
```

一次 tick 成功发送一条后即结束本轮，等待全局节奏到期后的下一轮；失败/延迟的任务继续处理后续到期任务。

### 2.3 风控与恢复

```text
sidecar risk 事件 / 发送返回 risk
  → AccountService.reportRisk：strikes 计算（7 天无风控重置）、pauseUntil = now + min(base×factor^(strikes-1), max)
  → status=risk_paused、risk 事件写入 risk_events、EventBus 广播
  → EventBus "risk"(action=triggered) → WebhookService.publish("risk.triggered")
SendScheduler.tick → autoResumeDue → completeResume(online?, 'auto') → wakeAccount（pending.nextAttemptAt=now）
控制台「提前恢复」→ AccountRuntime.resume → completeResume(..., 'manual') → wakeAccount
```

### 2.4 Webhook 投递与重启恢复

`WebhookService.publish` 在事件提交后为每个启用的订阅写入 `webhook_deliveries(status=pending, attempts=0, next_attempt_at=now)`，并调度即时尝试。每次失败按 `webhookRetryDelaysMs[attempts-1]`（默认 `[1000, 5000, 30000]`）更新 `attempts / last_status_code / last_error / next_attempt_at` 后再调度；第 4 次尝试仍失败则 `failed` 并清空 `next_attempt_at`，成功则 `delivered`。`next_attempt_at` 保留在 SQLite 中：服务启动时 `Bridge.init` 调用 `WebhookService.recoverPending()` 把 `status=pending` 的投递按（已到期的立即）重新调度。投递语义为 at-least-once——在请求已发出但结果未落库时进程退出，重启后会再次投递同一 `X-WxBridge-Delivery`，接收方应按该 header 幂等处理。`close()` 只清理内存定时器，不丢弃 pending 记录。

### 2.5 管理端实时更新

`EventBus` 事件类型：`message / account / rule / outbox / risk / webhook / agent`。`GET /api/events` 以 SSE 推送给已认证的管理端；前端 `useBridgeEvents` 在收到任意事件后 120ms 防抖失效全部非会话查询（React Query 重新拉取），SSE 作为「失效信号」而非数据源。

## 3. 账号状态机

| 当前状态 | 事件 | 新状态 |
| --- | --- | --- |
| offline（新建/初始） | 适配器上线 | online（enabled 且非暂停） |
| online | 适配器离线 | offline |
| online / offline | 手动暂停 | paused |
| paused | 手动恢复 | 适配器已连接 → online，否则 offline |
| online / offline / paused | 风控信号或发送返回 risk | risk_paused |
| risk_paused | 到达 pauseUntil（自动）或人工恢复 | 适配器已连接且 enabled → online，否则 offline（风控次数保留） |
| 任意 | 停用（`enabled=false`） | offline，适配器断开；再启用后重连 → online |
| 任意（enabled） | sidecar 上报 `session_expired` | offline，`risk_reason=session_expired`；重新上线后清除原因 |

补充规则：

- `enabled=false`（停用）会断开适配器、清除 `risk_until/risk_reason/pace_until`；调度时账号 `enabled=false` 的策略动作是 `cancel`（`account_disabled`），已入队待发任务变为 `cancelled`（与守卫拦截的 `blocked` 区分）。
- `session_expired`：对 `online/offline` 置 `offline` 并记录 `risk_reason=session_expired`；对 `paused`/`risk_paused` 只记录事件，保留原状态、`risk_until` 与风控计数（随后适配器上线的 `online` 也不会覆盖暂停）。
- 适配器离线事件只把 `online` 改为 `offline`，不会降级 `paused`/`risk_paused`。
- 删除账号：`DELETE /api/accounts/:id` 先停止适配器（停止重连与 SSE），再删除账号行；联系人、消息、outbox、风控事件由外键级联删除，`rule_hits`/`rule_once` 中该账号涉及的会话记录被清理，规则本身（全局）保留。

账号状态只由 `AccountService` 变更；适配器、调度器、路由均通过它写入状态。

## 4. 数据表

| 表 | 用途 | 关键约束 / 索引 |
| --- | --- | --- |
| `accounts` | 账号、适配器配置、状态、策略档案、自定义限额、风控字段、发送节奏 | 主键 `id` |
| `contacts` | 每个账号的联系人/群缓存（名称、备注、类型、成员数） | 主键 `(account_id, id)`，账号级联删除 |
| `users` | 自有用户目录与画像（wxid 主键、昵称缓存、首末出现时间、消息数、备注、标签、扩展画像 JSON） | 主键 `(account_id, wxid)`，账号级联删除；消息插入触发器自动维护统计 |
| `user_memories` | 用户级记忆（可选 key、内容、来源 command/api/cli/system） | 主键 `id`；`(account_id, wxid, key)` 部分唯一索引；按 `(account_id, wxid, updated_at)` 查询；用户删除级联 |
| `onebot_entities` | OneBot v11 数字 ID ↔ wxid / 群会话 ID 映射 | 主键 `onebot_id`；唯一 `(account_id, entity_type, entity_id)`；账号级联删除 |
| `agent_sessions` | 每个 `(account_id, conversation_id)` 一个服务端 Agent 会话 | 主键 `id`；唯一 `(account_id, conversation_id)`；账号级联删除 |
| `agent_messages` | Agent 会话消息（user/assistant/tool 与 tool_calls） | 主键 `id`；`(session_id, created_at)`；会话级联删除 |
| `agent_runs` | 每次 Agent 运行（输入、状态、回复、错误、步数、outbox、投递错误） | 主键 `id`；`(session_id, created_at)`、`(status, created_at)`；会话级联删除 |
| `messages` | 已发生的入站/出站消息（出站仅成功发送时写入；v8 起出站媒体记录 `media_path`；v13 起 `role` 区分 user/agent/system、`meta_json` 保存引用/文件/聊天记录/链接/撤回结构；`kind` 另含 `chat_history`、`link`、`system`；`meta.recall` 标记原消息已被撤回但保留正文/类型/归档附件） | 唯一 `(account_id, external_id)` 部分索引；`(account_id, conversation_id, created_at)`；`created_at` |
| `agent_reply_overrides` | 按 `(account_id, conversation_id)` 保存自动回复覆盖 `mode=on/off`（v14）；v15 触发器在新会话首条消息时默认写入 `off`，已有会话无记录仍继承全局默认，恢复跟随全局后不会因后续消息被重置；外键级联随账号删除 | 主键 `(account_id, conversation_id)`；`account_id` 索引并级联删除 |
| `social_actions` | 社交写操作审计与幂等（v16）：`domain/action/idempotency_key/status/request_json/result_json/error_code` | 主键 `id`；唯一 `(account_id, idempotency_key)` 部分索引；`(account_id, created_at)`；账号级联删除 |
| `friend_request_rejections` | 好友申请本地拒绝/取消记录（v16）：`request_id/expected_version/rejected_at/remote_applied` | 主键 `(account_id, request_id)`；账号级联删除 |
| `messages.direction` | schema v17 起规范化：`is_self=1` 的自消息（含手机端发送）统一 `direction=out`；迁移 v17 修正历史 `direction=in` 行 | 保留原 `role` 与 `external_id`，不改变消息内容 |
| `rules` | 自动回复规则 | 主键 `id` |
| `rule_hits` | 规则命中历史（冷却/日上限/一次性判定依据） | `(rule_id, conversation_id, hit_at)`、`(rule_id, hit_at)`，规则级联删除 |
| `rule_once` | 一次性规则（`oncePerConversation`）的永久命中标记，与滚动清理的 `rule_hits` 分离 | 主键 `(rule_id, conversation_id)`，`rule_id` 级联删除；删除账号时清理该账号会话的记录 |
| `outbox` | 发送队列与审计（`kind=text/sticker/image/file/voice/video`；本地媒体有 `media_path` 与 `meta_json.media.{sha256,size,name}`；表情包在 `meta_json.sticker.{id,pack}` 保存稳定身份；caption 为独立文本项并由 `meta.captionOutboxId` 关联） | 唯一 `(account_id, idempotency_key)` 部分索引（blocked 记录同样保留幂等键）；`(status, next_attempt_at)`；`(account_id, status, sent_at)`；`(account_id, conversation_id, created_at)`；`(account_id, created_at)` |
| `api_tokens` | Bot API 令牌元数据与哈希 | 唯一 `token_hash` |
| `webhooks` | Webhook 订阅（URL、密钥、事件、启用） | 主键 `id` |
| `webhook_deliveries` | 投递记录（状态、尝试次数、状态码、错误、payload、`next_attempt_at` 重试计划） | `(webhook_id, created_at)`、`(status, next_attempt_at)`，Webhook 级联删除 |
| `risk_events` | 风控/恢复/暂停/拦截事件时间线 | `(account_id, created_at)`，账号级联删除 |
| `settings` | 预留键值表（当前未使用） | 主键 `key` |

所有 SQL 均参数化；`outbox.meta_json` 保存规则 id、回复目标消息 id 等上下文；`webhook_deliveries.payload_json` 保存完整投递体。

## 5. 认证与安全边界

- **管理端**：`ADMIN_TOKEN`（环境变量或 `data/admin-token.txt`，权限 0600）用于 API/CLI；Web 控制台另有管理密码 `WX_BRIDGE_ADMIN_PASSWORD`（默认 `1234`）。`POST /api/auth/login` 接受 `{password}`（默认 1234）或 `{token}`（管理令牌），常量时间比较成功后下发 `wxbridge_session` HttpOnly + SameSite=Strict Cookie（7 天）；服务端用 `HMAC-SHA256(adminToken, "wxbridge-session:v1")` 校验，无状态；修改管理令牌即失效所有会话。同时接受 `Authorization: Bearer <ADMIN_TOKEN>` 便于脚本/测试。
- **Bot API**：`/api/v1/*` 额外接受 `Authorization: Bearer wxbr_…`。令牌只在创建时返回明文，数据库保存 SHA-256 哈希与前 8 位前缀（`wxbr_` + 3 位）；删除立即失效；`last_used_at` 记录最近使用时间。管理会话同样可调用 `/api/v1/*`。
- **OneBot v11**：`/onebot/v11/*`、`/<action>` 与 `/onebot/v11/ws` 独立使用 OneBot Access Token（`WX_BRIDGE_ONEBOT_TOKEN`；CLI 自动生成 `onebot.token`，未配置时回退 `ADMIN_TOKEN`），支持 `Authorization: Bearer/Token`、`X-Access-Token`、`?access_token=`。动作仍调用 `OutboxService.enqueue`，没有新的发送旁路。
- **sidecar**：核心向 sidecar 出示账号配置里的 `apiKey`（Bearer）。核心不开放给 sidecar 的入站端口，攻击面只在本机/内网发起的出站连接。
- **未认证可访问**：仅 `GET /healthz`（兼容别名 `GET /api/healthz`）、`GET /readyz`、`POST /api/auth/login` 以及静态资源；`/api/auth/session` 与 `/api/auth/logout` 同样要求已认证（匿名返回 401，前端把 `session` 的 401 视为未登录）。
- **凭证不落日志**：启动日志只打印 `admin-token.txt` 的路径；SSE 事件不含 Bot 令牌明文；Webhook 列表接口仅管理端可读（含签名密钥，用于复制与验签）。
- **SSRF 说明**：Webhook URL 与 sidecar 地址由已认证的管理员配置，属于可信管理面；仍建议不要把管理令牌暴露到公网。

## 6. HTTP 接口一览

管理端（Cookie 或 Bearer 管理令牌）：

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/auth/login` `{token}` | 登录并设置会话 Cookie（唯一匿名的 `/api/auth/*` 端点） |
| `POST /api/auth/logout` | 清除 Cookie（需已认证） |
| `GET /api/auth/session` | `{authenticated: true}`（需已认证；未认证 401） |
| `GET /healthz`、`GET /api/healthz` | 存活检查（无需认证，互为别名） |
| `GET /readyz` | 就绪检查（无需认证、只读）：数据库可查且发送调度器运行中返回 200，否则 503；仅返回 `ok/ready/name/version/uptimeSec/checks{database,scheduler}`，不泄露账号/队列/令牌 |
| `GET /api/overview` | 全局概览、版本、时区、功能开关 |
| `GET/POST /api/accounts`、`GET/PATCH/DELETE /api/accounts/:id` | 账号列表/创建/详情/更新（名称、适配器配置、养号起始时间）/删除（停止适配器并级联清理）。本机 CLI 模式（核心由 `ensureCore` 注入本机 sidecar 与 `wx`/sidecar 启动配置）下，`POST /api/accounts` 可只提交 `{name}`：核心为账号分配独立 `wx` alias、空闲端口与 sidecar 进程，并在 `<dataDir>/local-accounts.json` 记录注册表，支持多个本机账号；删除账号时停止对应 sidecar 并清理注册表/二维码目录 |
| `GET /api/onboarding` | 本机 onboarding 状态：`local.available`、`local.canAdd`、`local.accountIds`（不返回地址/密钥） |
| `POST /api/onboarding/login`、`GET /api/onboarding/login`、`GET /api/onboarding/login/qr.png`、`DELETE /api/onboarding/login` | 按 `accountId` 启动/轮询/取消扫码登录（主账号复用 `wx-bridge login`，新增账号直接编排 `wx auth login` 并启动独立 sidecar）；二维码 PNG 以 `no-store` 代理 |
| `POST /api/accounts/:id/{enable,disable,pause,resume}` | 启停/暂停/恢复 |
| `GET /api/accounts/:id/overview` | 账号概览（额度、趋势、最近消息、风控事件） |
| `GET /api/accounts/:id/governor`、`PUT /api/accounts/:id/governor` | 策略与限额读取/更新（`{profile}` 或 `{profile:'custom', limits}`） |
| `GET /api/governor/defaults` | 内置档案默认限额 |
| `GET /api/accounts/:id/risk-events?limit=` | 风控事件 |
| `GET /api/conversations?accountId=&limit=` | 会话列表（最后一条消息） |
| `GET /api/messages?accountId=&conversationId=&direction=&search=&since=&before=&limit=` | 消息记录（时间升序） |
| `POST /api/messages/send` `{accountId?, conversationId, kind?, text?, mediaPath?, idempotencyKey?}` | 经队列发送文本/图片/文件/语音/视频（202）；媒体 caption 作为独立文本项入队；支持 `Idempotency-Key` 头 |
| `POST /api/media` `{fileName, kind, contentBase64}` | 管理认证；`kind=image/file/voice/video`，Base64（可带 data URL 前缀）上传到 `media/uploads/`，返回 `{media:{mediaPath,name,size,sha256}}`；请求体上限随 `WX_BRIDGE_MEDIA_MAX_BYTES` 计算 |
| `GET /api/outbox?accountId=&status=&limit=` | 发送队列与各状态计数 |
| `GET /api/outbox/:id`、`POST /api/outbox/:id/{cancel,retry}` | 队列详情/取消 pending/重试 failed |
| `GET /api/outbox/:id/media` | 管理端图片预览（仅 image 且 mediaPath 仍在允许目录/大小/格式内；返回二进制流；供 Outbox 页缩略图与点击查看） |
| `GET /api/outbox/:id/file` | 管理端文件附件下载：仅 file，按 outbox `media_path` 重新校验目录/大小/可执行签名后返回 `Content-Disposition: attachment` 二进制流 |
| `GET /api/stickers?accountId=`、`GET /api/stickers/:id/preview?accountId=`、`POST /api/stickers/send` | 已保存表情列表/PNG 预览（经 sidecar；预览 PNG 私有缓存 1h）；按 stickerId 以 outbox `kind=sticker` 入队（202） |
| `GET /api/chats/info`、`POST /api/chats/action`、`GET /api/groups/members`、`POST /api/messages/recall` | 通过 sidecar 读取会话信息、变更会话状态（read/unread/mute/unmute/pin/unpin）、读取群成员、撤回自己的消息；仅 sidecar 支持，其他适配器返回 422 |
| `GET /api/social/capabilities`、`GET /api/social/actions`、`GET /api/social/actions/:id` | 社交适配器能力声明、动作审计查询（含 pending/completed/failed/unknown 与 actionId） |
| `/api/contacts*`、`/api/contact-labels*`、`/api/friend-requests*`、`/api/moments*`、`/api/groups*` | 社交扩展完整 API：联系人/标签、好友申请（搜索/发送/同意/隐私、原生 reject 或明确本地回退、本地取消）、朋友圈（列表/详情/媒体/文章/通知/点赞/评论/发布/删除/置顶/download）、群组（列表/查找/详情/创建/改名/备注/成员/管理员/公告/置顶/审批/二维码/退群/通讯录显示）；写动作落 `social_actions` 并保留原生内核错误码，`uncertain` 错误标记 unknown 并阻止同幂等键盲重试 |
| `GET /api/messages/:id/media` | 管理端图片/视频/表情/文件消息预览与下载：优先按 `messages.media_path` 校验目录/大小后从项目本地媒体目录流式返回（含入站归档 `media/inbound/`）；无本地副本时经 sidecar `POST /media` 下载并调用 `MediaArchiveService.cacheDownloaded` 落盘补存；视频支持单段 HTTP Range（`Accept-Ranges: bytes`、`206`/`416`）；表情/图片返回归档 contentType（JPEG/GIF/WebP/PNG/MP4）；文件保留原始文件名与缓存类型 |
| `GET /api/avatars?accountId=&kind=self\|contact\|group&target=` | 管理端真实头像：通过 SidecarAdapter `fetchAvatar` 调用侧车 `POST /avatar`，返回图片二进制并带私有缓存；不可用时前端回退首字母头像 |
| `GET/POST /api/rules`、`PUT/DELETE /api/rules/:id` | 规则 CRUD |
| `POST /api/rules/test` `{text, conversationType, nickname?, conversationId?, accountId?}` | 规则试跑：与线上相同的 @ 提及处理、账号昵称/时区渲染与会话范围匹配；有多个账号时必须传 `accountId`；未 @ 时返回 `note` |
| `GET/POST /api/tokens`、`DELETE /api/tokens/:id` | Bot 令牌管理（创建返回一次性明文） |
| `GET/POST /api/webhooks`、`PATCH/DELETE /api/webhooks/:id`、`GET /api/webhooks/:id/deliveries` | Webhook 管理与投递记录 |
| `GET /api/events` | 管理端 SSE 事件流 |

Bot API v1（Bot 令牌或管理会话）：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/v1/accounts` | 账号摘要 |
| `POST /api/v1/messages` `{accountId?, conversationId, kind?, text?, mediaPath?, idempotencyKey?}` | 入队发送文本/图片/文件/语音/视频（媒体需 `kind=image|file|voice|video` + `mediaPath`，路径需在 Agent 工作目录或媒体目录内）；单账号时 `accountId` 可省略；返回 202 `{outbox}` |
| `GET /api/v1/messages?accountId=&conversationId=&direction=&since=&limit=` | 查询消息 |
| `GET /api/v1/outbox/:id` | 查询发送状态 |

OneBot v11（OneBot Access Token；详见 [onebot.md](onebot.md)）：

| 方法与路径 | 说明 |
| --- | --- |
| `POST /onebot/v11/:action`、`POST /<action>`、`POST /onebot/v11` | HTTP 动作调用，返回 `{status, retcode, data, message, wording}` |
| `GET /onebot/v11/ws` | 正向 WebSocket：推送事件、接收动作（带 `echo`） |
| `WX_BRIDGE_ONEBOT_REVERSE_WS` | 反向 WebSocket：核心主动连接，携带 `Authorization`、`X-Self-ID`、`X-Client-Role: Universal` |

OneBot 事件由 `EventBus` 的入站 `message` 事件转换（`message.private` / `message.group`）；动作包括
`send_private_msg` / `send_group_msg` / `send_msg`、查询类动作与已读 `get_msg`，详见专用文档。

服务端 Agent（管理端认证；详见 [agent.md](agent.md)）：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/agent/tools` | Agent 启用状态、全局 `autoReply`、provider/model 与工具定义 |
| `GET /api/agent/settings`、`PUT /api/agent/settings`（`{autoReply?, systemPrompt?, temperature?, maxSteps?, historyLimit?}`） | 读取/更新 Agent 设置（SQLite `settings` 的 `agent.auto_reply` / `agent.system_prompt` / `agent.temperature` / `agent.max_steps` / `agent.history_limit`）；`autoReply` 为全局默认（仅影响 inherit 会话），参数在下次运行生效 |
| `GET /api/agent/conversation-replies?accountId=`、`PUT /api/agent/conversation-replies`、`PUT /api/agent/conversation-replies/bulk` | 按会话回复策略：读取 `mode/effective`、设置单会话 `inherit/on/off`、批量全部开启/关闭/跟随全局；覆盖优先于全局默认，Agent 与规则共享判定 |
| `POST /api/agent/chat` | 同步运行一次 Agent；可传 `deliver` 决定是否将最终回复入队 |
| `GET /api/agent/sessions`、`GET /api/agent/sessions/:id/messages`、`POST /api/agent/sessions/:id/reset` | 会话列表、消息历史与删除重置 |
| `GET /api/agent/runs?accountId=&sessionId=&limit=`、`GET /api/agent/runs/:id` | 最近运行列表与单次运行状态/投递信息（管理 API/自动化使用；控制台的 Agent 详情/工具区域已按需求移除） |

入站优先级为：内置命令 → 会话回复策略（单会话 on/off 优先于全局默认）→ AgentService（策略允许且 provider 可用时接受所有允许的私聊与群聊，群聊无需 @，消息内的 @机器人昵称会被剥离）→ RuleService（仅在策略允许且 Agent 不可用时兜底）。策略不允许的会话只处理命令，不触发 Agent 或规则。Agent 接受文本与图片/文件/语音/视频入站；图片经 sidecar `/media` 下载后以 `image_url` 内容块直接送入配置的多模态模型（无需独立视觉模型开关），非图片附件保存到 `inbox/` 并把路径说明写入提示；会话历史不保存图片二进制，但在同会话后续纯文本轮次自动重放最近最多 4 张历史图片，
同一 `(accountId, conversationId)` 串行运行；最终回复（Markdown→微信纯文本、按 `content.maxChars` 分段）与 `wx_send_message`/`wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video` 工具都调用
`OutboxService.enqueue(source=api)`，不新增发送旁路；媒体 caption 会被拆为独立文本 outbox 项并经过同一 Governor。工具注册表位于 `server/src/agent/`，包含 DSH 风格
`read/write/edit/apply_patch/glob/grep/web_fetch`、可选 `bash` 和 wx-bridge 的 `wx_*` 工具（含 `wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video`/`wx_get_media`）；默认不启用 `bash`。`wx_get_media` 通过 SidecarAdapter 的可选 `fetchMedia` 调用侧车 `POST /media`，把附件写入 Agent 工作目录 `inbox/`。媒体消息仍由 `SendScheduler`/`SendGovernor` 统一限流、风控与记录。

错误统一格式：`{ "error": { "code": "机器可读码", "message": "中文说明", "details"?: … } }`。常见状态码：400 缺少参数、401 未认证、404 不存在、409 账号暂停/停用或队列状态不允许、422 校验失败（zod）、429 守卫拦截（`details.outboxId` 指向被拦截的 outbox 记录）。

开发路由（仅 `WX_BRIDGE_ENABLE_DEV_ROUTES=1`，仅对 mock 账号生效）：`POST /api/dev/accounts/:id/{inbound,fault,risk,disconnect,connect}`。

## 7. 可扩展点

- **新传输**：实现 Sidecar Protocol v1 的 sidecar 即可，无需修改核心。若需要新的入站事件类型或消息种类，在协议中扩展字段并同步 `SidecarAdapter` 与 `MessageKind`。
- **新规则能力**：`RuleService` 的 `matchesText / scopeApplies / renderReply` 均为纯函数，可独立扩展匹配器或模板变量并补单测。
- **新策略维度**：`evaluateSend` 为纯函数；新增判定时同步扩展 `PolicyContext`、`buildWindowCounts`、`InsightsService` 与测试。
- **顶栏式应用外壳与无标题版式**：不再使用页内 `PageHeader`/大标题/页面说明。`ROUTE_META` 在顶栏左侧渲染小号路由面包屑（`工作台 / 概览`、`设置 / 回复管理` 等，最后一级为唯一的 `h1`）与账号切换；`PageActions` 通过 `PageActionSlotContext` + `createPortal` 把页面主操作与上下文标签注入顶栏右侧（概览策略/适配器、消息 Agent 设置、发送媒体、调整限额/暂停发送、返回消息、添加账号等），内容区从顶栏下边线直接进入工作台（1440×1000 下首个区块从 (228,56) 开始，无外层 padding 与最大宽度）。设置折叠控件右侧使用 Ant Design `DownOutlined` 线性 chevron（11px，展开旋转 180°），替代旧的文字三角。顶栏高 56px，窄屏时右侧容器 `display:contents`，操作插槽换行成独立整行并可横向滚动。
- **无卡片容器的全幅平铺画布**：右侧不再用 `.wb-card` 包住主区域（页面与状态组件的 `.wb-card` 使用数为 0）。`.wb-content` 取消 `max-width` 与全部外层内外边距，`.wb-main` 以 `#f7f9f7` 铺满整块右侧并撑满视口，内容直接贴合侧栏与顶栏边线。概览/风控 `wb-ov-surface` 的指标带（`padding:24px 30px 26px`）、面板（`26px 30px 28px`）与内部细线全宽；Agent 设置改为单栏全幅画布：顶部一条「全局设置 · 对所有账号生效 / Agent 状态 / 模型 / 管理会话例外」摘要，随后是「自动回复」Switch 行与「提示词与模型」显式保存表单，不再有页内双栏侧栏、锚点或嵌套灰底参数卡；未保存时顶栏 `PageActions` 才出现「未保存 / 放弃 / 保存修改」，字段说明与控件统一字号层级，窄屏摘要折行且参数改单列；回复管理移除顶部全局默认大条带，仅保留全宽 `wb-reply-table-card`（`padding:26px 30px 14px`），全局开关只保留在 Agent 设置，一键全部开启/关闭/跟随全局仍在表格头部；发送队列 `wb-table-surface` 工具条与表格贴边（首末列 30px 内边距）；消息 `wb-chat` 在桌面端以 `calc(100dvh - 56px)` 铺满顶栏以下高度；账号平铺行全宽、内边距 `24px 30px`。加载/错误/空态使用无边框 `wb-state` / `wb-loading-state` 并在桌面撑满高度；窄屏只收紧分区内边距（≤960 设置单栏，≤760 指标/面板/表格 16–18px），不恢复外层画框。只有输入框、消息气泡、弹层与菜单保留白色表面。
- **统一消息时间线**：`/messages` 左侧一份微信会话列表，右侧单一时间线同时展示真实消息、排队中的 outbox 与 Agent 回复，不再有聊天/Agent 页签；出站消息按 `role=agent` 显示 Agent 标签。时间线将微信文本表情短码渲染为内联彩色 emoji，并将 `system` 及历史 `other` 通知显示为居中系统提示或原文；时间线渲染引用块（`meta.quote`）、分享链接卡片（`kind=link` 或历史 `[Link]` 文本，`meta.link`）、文件下载卡片（`kind=file`，`meta.file` 缓存名称）、合并聊天记录卡片（`kind=chat_history`，`meta.chatHistory`）、表情包与图片/视频；撤回原消息保留并显示「已撤回」标记；旧数据中可下载的未知附件回退尝试内联预览。「Agent 设置」入口位于顶栏右侧，独立页面 `/agent-settings`（同时挂在设置侧栏）集中放置全局默认自动回复开关、自定义系统提示词与模型参数（temperature、最大工具步数、历史条数），原运行记录与工具目录区域已删除；新增 `/reply-settings`「回复管理」页（同样挂在设置侧栏），以表格列出会话与群聊，支持逐行「跟随全局/开启/关闭」、生效状态、搜索及一键全部开启/关闭/跟随全局；消息输入区支持图片/文件上传并经 `/api/media` → `/api/messages/send` → outbox 外发，展示原始文件名；消息图片、表情与发送队列图片缩略图统一调用全局 `ImagePreviewProvider`（beUI `ImageViewer` / `morphing-lightbox` 源码，带遮罩、关闭、缩放与键盘/焦点管理），不新开标签页；账号卡片增加「编辑」弹窗，可修改账号名称与内置发送策略（`PATCH /api/accounts/:id` 与 `PUT /api/accounts/:id/governor`）；发送队列页签对单次队列快照做本地筛选，切换不触发网络请求或加载态；旧 `/agent`、`/rules` 重定向 `/messages`；共享逻辑在 `components/ui.tsx`、`components/AgentViews.tsx` 与 `state/AppState.tsx`。
- **新会话默认关闭自动回复**：v15 的 `trg_messages_new_conversation_reply_off` 在 `messages` 首次插入某 `(account_id, conversation_id)` 且无 `agent_reply_overrides` 时写入 `mode=off`，覆盖新私聊与新群聊；该会话的后续消息不再触发默认写入，所以用户显式恢复 `inherit` 后仍跟随全局。规则兜底与 Agent 共用 `isAutoReplyEnabledFor` 判定，内置命令不受影响；回复管理页把新会话显示为「关闭」，可手动开启。
- **入站附件归档与撤回保留**：`MediaArchiveService` 在消息首次入库后异步经 sidecar `/media` 下载附件，写入 `dataDir/media/inbound/<message_id>.<ext>`（0600），并通过 `MessageService.attachMedia` 写入 `media_path` 与 `meta.archive.{contentType,size,sha256,savedAt}`（文件合并 `meta.file.name/size/contentType`）；图片/表情按字节魔数识别格式，视频按 mp4、语音/文件保留安全扩展名，超 `mediaMaxBytes` 或失败仅记录 debug 不阻断入库。消息查看路由首次下载成功也会补存，`wx_get_media` 与 Agent 图片加载优先复用本地归档。原生 sidecar 将 `message.recalled` 转为带 `meta.recall` 的 `message` 事件；`MessageService.ingest` 识别 `meta.recall.targetExternalId` 后只合并原消息的 `meta.recall`（保留 `kind/content/media_path`，不新增重复消息、不触发规则/Agent），若原消息从未入库则保存一条 `externalId=recall:<target>` 的系统提示。`/messages` 对带 `meta.recall` 的原消息显示「已撤回」标记与提示（附件未归档时明确提示），会话预览显示 `已撤回 · <原预览>`；分享卡片 `kind=link`（含历史 `other` 中 `[Link] 标题\nURL` 兼容解析）渲染为来源/标题/摘要/外链卡片，URL 仅允许 http(s) 并在新标签打开。
- **社交扩展（Sidecar Protocol 1.1 + 核心 + 控制台）**：`SocialService` 统一调用 sidecar 的 `/contacts`、`/contact-labels`、`/friend-requests`、`/moments`、`/groups` 与自有扩展域 `/native/{me,favorites,transfers,miniprogram,account-operations}`（核心 `/api/native/{domain}/{action}` + `wx_native_protocol`）显式动作白名单，读操作直通，写操作在 `social_actions` 记录幂等键/结果/错误，原生内核返回 `*_uncertain`、`*_unknown`、超时等将动作标为 `unknown` 并禁止同键自动重试；`/api/moments/:id/media/:index`、`/api/groups/:id/qr-code` 与 `/api/moments/download` 代理二进制，朋友圈发帖图片/视频复用 `POST /api/media` 与 `resolveSendableMedia` 校验本地文件。好友申请支持 `expectedVersion` 乐观并发与隐私 flags；自有原生内核通过 verifyuser opcode 4 真实拒绝好友申请并仅在收到 accepted 确认时记 `remoteRejected:true/remote_applied:1`，旧内核缺失能力时明确回退本地 `delete`；`cancel`/`ignore` 仅本地清理并写入 `friend_request_rejections` 过滤同版本申请。SSE `/events` 新增 `social` 事件（好友申请、联系人/标签、群组、朋友圈 feed/notice），控制台「社交」二级菜单下四个独立页面（`/social/requests`、`/social/contacts`、`/social/moments`、`/social/groups`；`/social` 兼容重定向）提供全部读写入口，朋友圈媒体复用 beUI 遮罩预览；Agent 新增社交与 `wx_native_protocol` 工具（默认 32 个，含 `bash` 33 个）。**原生好友拒绝实现**：旧版内核仅有 accept/delete 而无 reject 路由；协议 verifyuser opcode 4 实现已并入仓库自有 `native-core/` 源码（协议/核心/API/CLI），sidecar 实测能力后调用真实拒绝并仅在收到 accepted 回复时记 `remoteRejected:true/remote_applied=1`；旧版内核缺失能力时回退本地删除并明确 `remoteRejected:false`；取消仍仅本地。探测证据、构建脚本和限制见 [native-core-protocol.md](native-core-protocol.md)。
- **概览与图表**：顶部四个指标卡移除全部副文案；24 小时节奏图由滑动堆叠条改为 24 个本地自然整点桶（`series24h` 带 `HH:00` 标签）的收到/发出并列柱状图，含纵轴刻度、底部总计与逐小时提示。概览与风控中心使用单一分区画布（`wb-ov-surface`）：指标带、图表/额度、消息/风控事件通过内部分隔线组织，不在每个区块重复套卡片。

## 8. 已知设计取舍

- SQLite 单写者模型满足个人/小团队单实例；不支持多实例共享数据目录或水平扩展。
- 仅支持文本外发；富媒体需要新的协议字段、限额维度与模板，未纳入当前 Spec。
- 管理端没有多用户/RBAC；管理员令牌即最高权限，适合自托管个人使用。
- 调度器使用轮询（默认 300ms）而非事件定时器，牺牲毫秒级精度换取简单性与可持久化重启恢复。
- mock 适配器仅用于开发/测试；生产构建默认关闭（`NODE_ENV=production` 时 `WX_BRIDGE_ENABLE_MOCK` 未显式开启则拒绝创建）。
