# Spec-001 — wx-bridge 个人微信机器人桥 MVP

## 背景

个人微信没有面向个人开发者的官方机器人 API；官方 clawbot 路线不满足需求。社区方案各有传输绑定且 2026 年生态收紧（见 `docs/research.md`）。用户需要一个自托管的「wx-bridge」：一个微信账号可以像 QQ 机器人一样自动收发消息，并尽可能从频率、行为模式上降低风控概率。

## 目标

交付一个可运行、可测试、可部署的 MVP：

1. 核心服务（Fastify + SQLite）管理账号、消息、自动回复规则、发送队列、风控状态、Bot 令牌与 Webhook。
2. 所有外发都经过统一 outbox 与 `SendGovernor`，实现可配置的防封策略。
3. 通过 Sidecar Protocol v1 接入真实微信传输（HTTP + SSE），并附 Windows wxauto 参考 sidecar。
4. 提供 Bot REST API 与 HMAC 签名 Webhook，外部机器人可收发消息。
5. 提供中文管理控制台：概览、消息、自动回复、发送队列、风控中心、账号、接入。
6. 完整的 SDD 文档、部署文件与测试。

## 非目标

- 不实现微信协议逆向、Hook 注入、验证码/人脸绕过；这些由用户选择的 sidecar 负责。
- 不支持富媒体外发（仅文本外发；入站的图片/文件等只入库展示）。
- 不做批量加好友、群发营销、多账号群控。
- 不在本 Spec 内完成真实微信账号的实测（环境限制见「验收标准」第 12 条）。

## 当前行为

仓库仅有 LICENSE；无任何业务代码与工程结构。

## 目标行为

### 1. 账号与适配器
- 账号字段：`name`、`adapter`（`sidecar` | `mock`）、`adapterConfig`（sidecar：`baseUrl`、可选 `apiKey`）、`status`（`online` | `offline` | `paused` | `risk_paused`）、`wxid`、`nickname`、`enabled`、`profile`（`cautious` | `balanced` | `custom`）、`limits`（custom 时完整覆盖）、`governor`（档案 + 有效限额 + 覆盖）、`warmupStartedAt`。
- 新建账号默认 `offline`；适配器连接成功后 `online`（若被手动暂停或风控暂停则不覆盖）；断开后 `online → offline`。
- 可人工暂停（`paused`）与恢复（恢复为在线/离线取决于适配器连接）；`enabled=false` 的账号不启动适配器且不可发送。停用时清除 `risk_until`/`risk_reason`/`pace_until`；停用后其已入队未发送的任务在调度时变为 `cancelled(account_disabled)`（不是守卫拦截的 `blocked`）。
- 可删除账号（`DELETE /api/accounts/:id`）：停止适配器并删除账号，外键级联清理联系人、消息、发送队列、风控事件，同时清理该账号涉及的 `rule_hits` / `rule_once` 会话记录；全局规则与其它账号不受影响；不存在返回 404。控制台提供带确认的删除入口。
- 适配器上线信号不覆盖 `paused` / `risk_paused`；`session_expired` 对 `paused` / `risk_paused` 只记录事件、不改变状态（见 §7）。
- `mock` 适配器仅当服务端允许（开发环境默认允许，生产 `WX_BRIDGE_ENABLE_MOCK` 未开时拒绝创建）时可用。

### 2. 入站消息
- 适配器上报入站消息 → 按 `(accountId, externalId)` 去重 → 写 `messages` → 更新/创建联系人 → 触发自动回复规则 → 触发 `message.inbound` Webhook → 推送 SSE 事件。
- `isSelf=true` 的消息只入库，不触发规则与 Webhook。
- 支持类型：`text`、`image`、`file`、`voice`、`video`、`other`；仅 `text` 参与规则匹配。

### 3. 自动回复规则
- 规则字段：`name`、`enabled`、`priority`（小者优先）、`matchType`（`exact` | `contains` | `prefix` | `regex` | `any`）、`pattern`、`scope`（`all` | `private` | `group`）、`scopeIds`（限定会话，空=不限）、`replyText`、`cooldownSec`、`maxPerDay`、`oncePerConversation`。
- 每条消息只取优先级最高（priority 升序，其次创建时间升序）的第一条**可回复**规则：文本匹配且在范围内，并且未触发冷却/每日上限/一次性限制；被节流的高优先级规则视为不命中，继续向后匹配（便于配置兜底规则）。群聊默认必须 @ 机器人（`limits.group.requireMention=true`），匹配前去除 `@昵称` 提及。
- 群聊 @ 提及按**完整昵称边界**识别：`@机器人昵称` 右侧必须为文本结尾或空白（含微信插入的 U+2005、NBSP）；左侧允许紧邻中文或标点（真实微信提及可紧跟正文，如「请@小桥 看下」），但左侧紧邻 ASCII 字母/数字/邮箱符号（`._%+-`）时不算提及（避免 `x@小桥`、`user.name@小桥` 等邮箱样式误判）。仅当存在该完整提及时才剥离（可位于消息任意位置、可重复出现）；提取后将其中的 U+2005/NBSP 归一为普通空格并折叠连续空格、去除首尾空白。`@小桥流水` 在机器人昵称「小桥」时属于 @ 其他成员，不视为提及，不触发任何规则（含 `any` 兜底）；`@小桥2` 同样不算；机器人昵称为空/纯空白时无法确认提及，群聊不命中。试跑复用同一 `extractTextForMatching` 语义。
- 冷却（同规则同会话，`cooldownSec=0` 关闭）、每日上限（同规则跨会话滚动 24 小时，`maxPerDay=0` 关闭）、每会话仅一次（`oncePerConversation`，跨天且**永久**生效）均在命中前检查；被守卫拦截的回复不计入命中。冷却/日上限使用 `rule_hits`（超过 35 天的记录滚动清理）；一次性标记独立持久化在 `rule_once(rule_id, conversation_id)`，不受 35 天清理影响，删除规则（级联）或删除账号（清理相关会话）时移除。
- 回复模板变量：`{{nickname}}`（发送者昵称）、`{{account}}`（机器人昵称）、`{{time}}`（HH:mm）。
- 试跑接口返回命中的规则与渲染后文本，不产生副作用；语义与线上一致：使用账号上下文（存在多个账号时必须提供 `accountId`，仅一个时可省略，无账号时按默认机器人名“wx-bridge”且不要求 @），以该账号昵称渲染 `{{account}}`、以其有效策略的时区渲染 `{{time}}`、按 `limits.group.requireMention` 校验并去除群聊 @ 提及（群聊未 @ 时返回 `matched=null` 与说明字段 `note`），并执行 `scopeIds` 会话限定匹配；仍不检查冷却/日上限。控制台试跑默认选择当前账号，可指定会话。
- 正则非法在创建/修改时返回 422。

### 4. 发送队列与 Governor
- 外发入口：规则回复、Bot API、控制台。全部写入 `outbox`；任何代码路径不得绕过 Governor 直接发送。
- 入队静态守卫：文本去首尾空白后非空；长度 ≤ `content.maxChars`；同会话在 `duplicateWindowMs` 内已存在相同内容的 pending/sending/sent 记录 → 拒绝并记录 `blocked/duplicate_content`；相同内容在 `broadcastWindowMs` 内已发往 ≥ `broadcastDistinctConversations` 个不同会话 → 拒绝并记录 `blocked/broadcast_pattern`。API 调用返回 429 且带 `outboxId` 与原因。
- 幂等：`idempotencyKey` 相同且账号相同 → 返回已有记录（不重复入队）。被守卫拦截的请求也写入 `blocked` 审计记录并保留其 `idempotencyKey`；相同键再次提交被拦截的请求 → 仍返回 429，`details.outboxId` 指向同一条 `blocked` 记录、`details.idempotent=true`，不新建记录。
- 发送时动态判定（按序）：
  1. 账号 `enabled=false` → 取消（`account_disabled`）。
  2. 账号不 `online`（offline/paused）→ 延迟（`adapter_offline` / `account_paused`），不消耗尝试次数。
  3. 回复资格：会话最近一条入站消息时间 ≥ `job.createdAt - replyWindowMs` 视为回复；回复超过 `replyTtlMs` 未发出 → `expired(reply_ttl_expired)`。
  4. 免打扰时段（按时区）：回复 → 若等到时段结束将超过回复有效期则过期，否则延迟至结束；主动消息 → 延迟至时段结束。
  5. 全局发送节奏 `paceUntil` 未到 → 延迟。
  6. 全局窗口（分钟/小时/24 小时）额度满 → 延迟至对应窗口释放（最早一条滑出窗口）；小时/日额度受养号系数缩放。
  7. 会话窗口（小时/24 小时）额度满 → 延迟。
  8. 会话最小间隔（回复用 `replyMinIntervalMs`，主动用 `minIntervalMs`）→ 延迟。
  9. 主动消息（非回复）日限额（受养号缩放）→ 延迟。
  10. 全部通过 → 发送。
- 成功：写 `messages(direction=out)`，outbox → `sent`，记录 `sentAt`，设置 `paceUntil = now + global.minGapMs + jitter`。
- 失败分类：`risk` → 账号进入 `risk_paused`（暂停 1h→4h→16h→24h 递增，7 天无风控重置计数），任务保留待恢复且**不受 `retry.maxAttempts` 限制**（`attempts` 仍累计；风险故障会继续逐级暂停），事件记录 `risk_triggered`；`transient` → 退避重试（最多 `retry.maxAttempts` 次，之后 `failed`）；`invalid`/`unsupported` → 直接 `failed`；`offline` → 延迟重试（受同一重试上限约束）。
- 风控信号去重：账号已处于 `risk_paused` 且距上次风控计数不超过 10 秒时，重复的 `risk` 信号（例如第三方 sidecar 同时通过 SSE `risk` 与发送错误返回 `risk`）不增加 strikes、不延长暂停、不重复记录事件；超过窗口或已恢复后的新信号正常计数。
- 风控暂停到期由调度器自动恢复（在线则 `online`，否则 `offline`）并把该账号 pending 任务的 `nextAttemptAt` 提前到当前时间；人工恢复同理但不重置连续风控次数。
- 规则命中的回复在入队时设置拟人延迟：`notBefore = now + clamp(800 + 45×字符数, 1200, 5000) + jitter(0..jitterMs)`。
- 调度器串行发送（同一时刻单账号最多一个 in-flight），默认每 300ms tick，可注入时钟与随机源以便测试。
- 可取消 pending 任务；可重试 failed 任务（重置为 pending、次数清零）。

### 5. 限额档案（默认值）
- `cautious`（默认）：全局 5/分、40/时、120/日；私聊 6/时、20/日、最小间隔 25s、回复间隔 3s；群聊 4/时、15/日、最小间隔 40s、回复间隔 4s；主动消息 50/日；全局最小间隔 2.5s；回复窗口 120s；回复有效期 300s；免打扰 23:00–07:30；养号 5 天曲线 [0.2,0.4,0.6,0.8,1.0]；重复窗口 10 分钟；群发阈值 5 个会话 / 10 分钟；重试 3 次退避 5s；风控暂停 1h 起、×4、上限 24h。
- `balanced`：全局 10/分、120/时、300/日；私聊 12/时、40/日、最小间隔 12s、回复 2s；群聊 8/时、30/日、最小间隔 20s、回复 3s；主动消息 150/日；全局最小间隔 1s；其余同 cautious。
- `custom`：完整覆盖 `GovernorLimits`，服务端 zod 校验。

### 6. Bot API 与 Webhook
- 令牌：`POST /api/tokens` 创建（返回明文一次，形如 `wxbr_<随机>`，库内存 SHA-256 与前 8 位前缀）；`GET /api/tokens` 只返回前缀与元信息；`DELETE /api/tokens/:id`。令牌可调用 `/api/v1/*`；管理会话也可调用 `/api/v1/messages`。
- `GET /api/v1/accounts`、`GET /api/v1/messages`（按 accountId / conversationId / since / limit 过滤）、`POST /api/v1/messages`（`accountId?`、`conversationId`、`text`、`idempotencyKey?`）、`GET /api/v1/outbox/:id`。
- `POST /api/v1/messages` 返回 202 + outbox 记录；账号禁用 409、暂停 409、内容非法 422、守卫拦截 429。
- Webhook：`POST /api/webhooks`（URL、事件数组默认 `["message.inbound"]`、可选 secret 否则生成）、`GET`、`PATCH`、`DELETE`、`GET /:id/deliveries`。投递在消息提交后异步发生：POST JSON，带 `X-WxBridge-Event`、`X-WxBridge-Timestamp`、`X-WxBridge-Signature: sha256=<hex(hmac_sha256(secret, timestamp + "." + rawBody))>`；2xx 视为成功；失败按 1s、5s、30s 退避重试（最多 3 次重试，加上首次共 4 次尝试），仍失败标记 `failed`。`next_attempt_at`、`attempts`、状态码、错误与投递记录均持久化；服务启动时把 `status=pending` 的投递按其 `next_attempt_at` 重新调度（关闭/崩溃后的下次启动继续重试直至 delivered 或 failed；已到期的立即尝试）。语义为 at-least-once：执行中崩溃可能导致同一 `X-WxBridge-Delivery` 被再投一次，接收方应按该 header 幂等处理。`GET /api/webhooks/:id/deliveries` 返回包含 `nextAttemptAt` 的投递记录。

### 7. Sidecar Protocol v1（核心为客户端）
- `GET {baseUrl}/health` → `{ ok, account?: { wxid, nickname }, version? }`（带 `Authorization: Bearer apiKey`）。
- `GET {baseUrl}/events` → SSE；事件 `message`、`risk`、`status`；注释心跳忽略。
- `POST {baseUrl}/messages` `{ conversationId, kind: "text", content, requestId }` → 200 `{ ok: true, messageId? }`；失败 `{ ok:false, error:{ code: "risk"|"transient"|"invalid"|"offline"|"unsupported", message } }`（HTTP 4xx/5xx 同样解析该结构，无法解析时按 5xx 归类 transient、4xx 归类 invalid）。
- 连接断开按 1s→30s 退避重连；断开时账号离线。
- `risk` 事件：`{ type: "rate_limited"|"verification_required"|"environment_abnormal"|"session_expired"|"other", message? }`。`session_expired` 不增加风控次数、不设暂停到期时间：对 `online`/`offline` 账号置离线并记录 `risk_reason=session_expired`，等待 sidecar 重新上线后自动清除；对 `paused`/`risk_paused` 账号保留原暂停状态、暂停到期时间与风控计数（只记录事件 `session_expired`），避免后续上线信号把账号恢复为可发送；其余类型（含 `other`）触发风控暂停。状态事件 `online:false/true` 来自 sidecar 时，同样通过账号状态机与发送唤醒流程生效。发送失败应以 `POST /messages` 的 `error.code=risk` 单一通道上报（同一故障同时发 SSE `risk` 也会被核心 10 秒去重窗口合并为一次）。
- `status` 事件：`{ online, wxid?, nickname? }`。

### 8. 管理端认证与实时
- `POST /api/auth/login {token}` → 设置 `wxbridge_session` HttpOnly Cookie；`GET /api/auth/session` 返回 `{authenticated:true}`；`POST /api/auth/logout` 清除 Cookie。`session` 与 `logout` 均需已认证（未认证返回 401）；控制台把 `session` 的 401 视为未登录并展示登录页；顶栏提供退出登录入口。
- 除 `/healthz`（健康检查，兼容别名 `/api/healthz`，均匿名可用）与 `/api/auth/login` 外，所有 `/api/*` 需要管理会话或管理 Bearer，未认证返回 401；`/api/v1/*` 另接受 Bot Token。
- SSE `GET /api/events` 推送 `message / account / rule / outbox / risk / webhook` 事件。

### 9. 管理控制台
- 登录页、概览、消息（会话 + 线程 + 经队列发送）、自动回复（列表 + 编辑 + 试跑，试跑基于当前账号与可选会话）、发送队列（筛选/取消/重试）、风控中心（状态、额度、档案与限额调整、事件、暂停/恢复）、账号（添加/编辑/删除/暂停/恢复/启停）、接入（令牌、Webhook、Sidecar 说明）；顶栏提供退出登录。
- 中文界面，按 `frontend-design.md` 组织；操作反馈统一 Message（含登录失败提示）；不出现演示面板或空泛文案。

### 10. 部署与文档
- `README.md`（英文）与 `README.zh-CN.md`（中文），含 Banner、居中徽章、快速开始、架构简述、文档链接、许可证。
- `docs/research.md`、`docs/architecture.md`、`docs/anti-ban.md`、`docs/sidecar-protocol.md`、`docs/deployment.md`、`docs/real-device-test.md`。
- `Dockerfile`、`docker-compose.yml`、`.env.example`、`sidecars/wxauto/` 参考实现与 README、`scripts/demo.mjs`、`scripts/smoke-sidecar.mjs`。

## 边界条件

- 空文本、纯空白、超过 1800 字符 → 422。
- 非法正则、未知策略档案、限额负数/非整数 → 422。
- 不存在的账号/规则/队列记录 → 404；跨账号操作不允许。
- 重复入站 `externalId` 只入库一次且不重复触发规则。
- 回复目标为机器人自己发送的回声（isSelf）→ 忽略。
- 账号暂停期间收到入站消息 → 入库、不生成自动回复。
- 调度器并发：同一 outbox 记录不会被并发发送（sending 状态 + 单进程 tick 互斥）。
- SQLite 重启后 outbox `sending` 状态复位为 `pending`（启动时恢复）。

## 技术约束

- Node.js ≥ 24（依赖 `node:sqlite`），ESM，TypeScript strict。
- 零原生编译依赖；`npm install` 后直接可运行。
- 所有 SQL 参数化；输出到日志不包含令牌明文。

## 兼容性要求

- 桌面 Chrome / Safari 最新版；控制台响应式支持 ≥ 1024px 桌面与平板窄屏（侧栏可收起）。

## 验收标准

- [ ] 1. 服务启动、`/healthz`、管理登录/登出、Bearer 与 Cookie 认证、未认证 401。
- [ ] 2. 账号 CRUD（含删除、级联清理与 404）、启用/停用、暂停/恢复；sidecar 与 mock 适配器状态机正确，`session_expired` 不解除暂停。
- [ ] 3. 入站消息去重、入库、联系人更新、isSelf 忽略、暂停时不自动回复。
- [ ] 4. 规则五种匹配、范围、@提及、冷却、日上限、每会话一次（永久）、模板变量、优先级、试跑（与线上 @/账号昵称/时区/范围一致）、正则校验全部符合。
- [ ] 5. Governor 全部动态判定按序生效；静态守卫（blocked 记录保留幂等键）、幂等、取消/重试、启用禁用终态（`cancelled/account_disabled`）、拟人延迟、全局节奏持久化符合。
- [ ] 6. 风控暂停升级 1h/4h/16h/24h、自动恢复、人工恢复、7 天重置；risk 失败不受普通重试上限、单次故障双通道信号只计一次；transient 重试与 failed；invalid 直接失败。
- [ ] 7. Bot 令牌（哈希存储、一次明文）、`/api/v1/*` 四个端点、错误码。
- [ ] 8. Webhook 签名可验证、重试、投递记录持久化、进程关闭/重启后 pending 投递按持久化计划恢复直至终态（at-least-once）。
- [ ] 9. Sidecar 适配器：health 连接、SSE 入站、发送成功/各类错误、风险事件、断线离线与重连。
- [ ] 10. 服务端自动化测试全部通过；`npm run typecheck`、`npm run build` 通过。
- [ ] 11. 控制台各页面功能可用（含删除账号、退出登录、账号感知试跑）、无控制台错误、构建产物由服务端生产模式正确托管（截图核验）。
- [ ] 12. 真实微信链路：本机 CUA 授权超时，未执行真实账号测试；如实记录于 `docs/real-device-test.md` 与验收记录，提供 Windows sidecar 代码、协议冒烟脚本与操作步骤。非阻塞项但必须披露。
- [ ] 13. 文档、Docker 部署文件、README 双语与徽章/Banner 完整一致。
- [ ] 14. `dev` 分支分部分提交，提交信息符合 `<type>: <中文说明>`；工作区干净。
- [ ] 15. 独立验收 Agent 依据本 Spec 出具 `acceptance.md` 结论；FAIL 则返工重验。

## 待确认问题

无（用户授予最高决策权，关键取舍已记录在 `.ai/decisions/0001`–`0006`；首轮独立验收 FAIL 的 9 项返工与修复证据见 `rework.md` 与 `acceptance-round1.md`）。
