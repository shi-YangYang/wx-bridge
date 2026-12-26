# Sidecar Protocol v1

wx-bridge 核心不直接实现微信协议。**sidecar** 是运行在微信所在环境中的小服务，负责登录、收消息、发消息；核心服务作为 HTTP 客户端主动连接 sidecar。本协议版本为 `v1`，当前原生协议适配器见 [`sidecars/native_core/`](../sidecars/native_core/)。

- 传输：HTTP/1.1 + Server-Sent Events（SSE）。
- 认证：可选 Bearer。账号配置里的 `adapterConfig.apiKey` 会作为 `Authorization: Bearer <apiKey>` 发送到 sidecar：`/health`、`/events`、`/messages`、`/media`、`/avatar`，以及可选的 `/stickers`、`/stickers/preview`、`/chats`、`/group-members`、`/messages/recall`。
- 编码：JSON UTF-8；时间戳为 Unix 毫秒。
- 核心侧实现：`server/src/adapters/sidecar.ts`；协议级测试：`server/test/sidecar.test.ts`、`sidecars/native_core/test_sidecar.py`。

## 1. 端点

### `GET /health`

核心在建立 SSE 连接前先调用；失败（非 2xx、5 秒超时、`ok !== true`）会退避重试，重试间隔 1s → 2s → 4s → … 上限 30s。

响应示例：

```json
{
  "ok": true,
  "version": "1.1",
  "driver": "native-core",
  "account": { "wxid": "wxid_xxx", "nickname": "小桥" },
  "capabilities": { "contacts": true, "contactLabels": true, "friendRequests": true, "moments": true, "groups": true, "events": ["friend_request.updated", "moment_feed.updated", "moment_notice.committed"] }
}
```

- `ok`（必填）：布尔，`true` 表示 sidecar 与微信均已就绪。
- `account`（可选）：`{ "wxid"?: string, "nickname"?: string }`，核心用它更新账号的微信身份并展示在控制台。
- 其余字段忽略。

### `GET /events`

SSE 长连接。每帧格式：

```text
event: message
data: {"externalId":"sc_1001","conversationId":"wxid_friend","conversationName":"朋友","conversationType":"private","senderId":"wxid_friend","senderName":"朋友","kind":"text","content":"在吗","isSelf":false,"timestamp":1798080000000}

```

- 注释行（以 `:` 开头，例如 `: ping`）会被忽略，可用于心跳。
- `data` 为单行 JSON；核心也支持多行 `data:` 拼接。
- 事件类型：`message`、`risk`、`status`、`social`。未知事件类型、非法 JSON、缺少 `conversationId` 的消息会被忽略，不会中断连接。
- 核心在连接建立后立即把账号置为在线；SSE 断开（包括服务端主动关闭连接）时账号离线，并进入重连循环（1s 起指数退避至 30s；成功连接后退避重置）。

#### `message` 事件

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `conversationId` | string | 是 | 私聊为对方标识（wxid 或 sidecar 能用于发送的会话名），群聊为群标识 |
| `conversationType` | `"private" \| "group"` | 否（默认 private） | 会话类型 |
| `conversationName` | string | 否 | 会话显示名 |
| `senderId` | string | 否（默认 = conversationId） | 发送者标识；群聊为群成员标识 |
| `senderName` | string | 否 | 发送者显示名（用于规则模板 `{{nickname}}`） |
| `kind` | `text \| image \| file \| voice \| video \| sticker \| chat_history \| link \| system \| other` | 否（默认 other） | `sticker` 为表情包（type 47，content 可为 `[表情]`）；`chat_history` 为合并转发的聊天记录（appMessageType 19）；`link` 为公众号/网页分享卡片（appMessageType 5，content 为 `[链接] <标题>`，`meta.link` 携带标题/URL/来源/摘要）；`system` 为系统通知（type 10000/10002，撤回事件会带 `meta.recall`） |
| `meta` | object | 否 | 结构化展示元数据，核心存入 `messages.meta_json` 并随 `/api/messages` 返回：`quote`（引用回复）、`file`（文件名/大小/类型缓存）、`chatHistory`（标题、条目预览、truncated）、`link`（`{title,url,sourceName?,description?}`）、`recall`（`{targetExternalId,replacementText?,observedAt?}`）等 |
| `content` | string | 是（可为空串） | 文本内容；非文本可为空或描述。引用回复为正文文本；文件可为 `[文件]`；聊天记录为 `[聊天记录] <标题>` |
| `isSelf` | boolean | 否（默认 false） | 自己账号发出的回声。`true` 时只入库，不触发规则与 Webhook |
| `externalId` | string | 否 | 消息唯一标识，用于去重：`(accountId, externalId)` 重复时只处理一次 |
| `timestamp` | number | 否 | Unix 毫秒；大于当前时间的值会被截断为当前时间 |

> 群聊中的 @ 提及请保留在 `content` 里（例如 `@小桥\u2005你好`、`@小桥 你好` 或 `请@小桥 看下`）。核心按账号昵称去除 `@昵称` 后再做规则匹配；只有完整 `@昵称`（后随空白/U+2005/NBSP 或位于结尾）才算提及，`@小桥流水` 不会被当作 `@小桥`；左侧可紧邻中文/标点，紧邻 ASCII 字母/数字/`._%+-` 时不算提及（避免邮箱样式误判）。提取后 U+2005/NBSP 归一为普通空格。若 `content` 不含对机器人的 @，该群消息只入库、不触发规则。

#### `risk` 事件

> **单一通道原则**：一次发送失败只需在 `POST /messages` 的响应里返回 `error.code=risk`（核心的发送处理会触发熔断）；**不要**同时再发布 SSE `risk` 事件。核心虽然对「已处于 `risk_paused` 且 10 秒内的重复 `risk` 信号」做了去重兜底，但 sidecar 只发一个信号能避免歧义，也避免独立故障被错误合并。SSE `risk` 仅用于无法通过发送结果表达的独立风险信号（例如看门狗检测到验证窗口）。

```json
{ "type": "rate_limited", "message": "操作频繁，请稍后再试" }
```

| `type` | 核心行为 |
| --- | --- |
| `rate_limited` | 触发风控熔断：账号 `risk_paused`，暂停 1h → 4h → 16h → 24h 逐级升级；到期自动恢复 |
| `verification_required` | 同上（原因记为“需要验证”） |
| `environment_abnormal` | 同上 |
| `other` / 未知值 | 同上（未知值按 `other` 处理） |
| `session_expired` | 不增加风控次数。对 `online`/`offline` 账号置为离线并记录 `risk_reason=session_expired`，重新登录后发 `status online:true` 自动清除；若账号处于 `paused`/`risk_paused` 则保留原暂停状态与风控计时（只记录事件），之后上线也不会解除暂停，仍需人工恢复或等待风控到期 |

#### `status` 事件

```json
{ "online": true, "wxid": "wxid_xxx", "nickname": "小桥" }
```

- `online:false`：账号置为离线（不覆盖已处于暂停/风控暂停的账号）；待发送任务延迟。
- `online:true`：若账号未被暂停（`paused` / `risk_paused`）则置为在线，并唤醒因离线而延迟的队列任务；不会覆盖暂停状态。
- 携带的 `wxid` / `nickname` 会更新到账号资料。

### `POST /messages`

发送一条文本、图片或文件消息。核心不会并发调用同一账号（调度器串行发送）；所有发送仍先经过核心 outbox 与 SendGovernor。

请求：

```json
{ "conversationId": "wxid_friend", "kind": "text", "content": "你好", "requestId": "req_xxx" }
```

媒体（`kind=image|file|voice|video`）需要 `mediaPath`，且路径必须是 sidecar 所在主机上存在的普通文件；文本消息仍使用 `content`：

```json
{ "conversationId": "wxid_friend", "kind": "image", "mediaPath": "/path/to/photo.png", "content": "图片说明", "requestId": "req_img_xxx" }
```

- `text`：`content` 非空；sidecar 调用 `wx messages send <thread> --text <content> --idempotency-key <requestId>`。可选发送参数：`quoteMessageId` / `quoteServerId` / `quoteText` / `quoteOccurrence`（引用存储消息，至少提供 quoteMessageId 或 quoteServerId）、`mentions`（成员账号 ID 数组，映射重复 `--mention`）、`mentionAll`（映射 `--mention-all`）。
- `sticker`：请求体需 `stickerId`（由 `GET /stickers` 返回）与可选 `stickerPack`；sidecar 调用 `wx stickers send --to <thread> <stickerId> [--pack <pack>] --wait 30 --idempotency-key <requestId>`，不需要 `mediaPath`，核心按 `meta.sticker.id` 做防重/群发守卫。
- `image`：`mediaPath` 必填且文件存在；sidecar 调用 `wx messages send <thread> --image <mediaPath> --idempotency-key <requestId>`。
- `file`：同上，调用 `--file <mediaPath>`；可执行/脚本扩展名由核心入队守卫拒绝。
- `voice`（record）：调用 `--voice <mediaPath>`；支持 silk/amr/mp3/wav/m4a/ogg。
- `video`：调用 `--video <mediaPath>`；仅 mp4。
- 非空 caption 由核心作为独立文本 outbox 项另行发送并经过 Governor；媒体请求的 `content` 只是占位/说明，不在此请求中发送。

**原生适配器系统消息映射**：type 10000/10002 → `kind=system`，正文取 `body`（好友添加、撤回提示等）；若消息带 `recall` 对象（撤回后的 `wx messages get` 只返回 `body="[Message recalled]"` 的通知壳），强制 `kind=system`，正文优先 `recall.replacementText` / `recall.text` / `recall.content`，并附带 `meta.recall={targetExternalId: <消息 externalId>, replacementText?, observedAt?, source:"wx"}`。原生适配器同时监听 `message.recalled` 事件（与 `message.committed` 一样读取 `wx messages get` 并发布 `message` SSE）；若 daemon 尚未切换通知壳，适配器仍补写 `recall` 元数据；核心据此只给原消息加撤回标记，不替换正文或已归档附件。

**原生适配器分享卡片映射**：type 49 `appMessageType=5` → `kind=link`，`meta.link={title,url,sourceName?,description?}`；缺失 `link` 字段时从 `[Link] 标题\nURL` 正文回退提取。

**原生适配器消息映射（type 49 appMessageType）**：`57`（引用回复）→ `kind=text`，正文在 `content`，引用发送者与引用内容在 `meta.quote`；`6`（文件）→ `kind=file`，`content=[文件]`，下载时经 `/media` 返回真实文件名与类型并缓存到 `meta.file`；`19`（合并转发的聊天记录）→ `kind=chat_history`，`meta.chatHistory={title,items:[{kind,senderName,text,sentAt?}],truncated,count?}`。type 47 表情包 → `kind=sticker`，`content=[表情]`。其他未知 type 49 归为 `other`。
- 其他 `kind`（如 `other`）返回 `unsupported`。
- 媒体发送超时：核心对媒体请求的 fetch 超时 45 秒，sidecar 对媒体的 `wx` 子进程超时最少 30 秒（`--command-timeout` 更大时取其值，最大 45 秒）。
- `requestId` 复用：核心使用 outbox 记录 ID 作为同一条任务的 `requestId`，重试时保持不变；sidecar 将它作为 `wx --idempotency-key`。因此网络超时/5xx 重试不会在 wx-bridge 原生内核 daemon 侧产生重复消息；新的独立消息使用新的 outbox ID。

成功响应（HTTP 200）：

```json
{ "ok": true, "messageId": "wx_123" }
```

失败响应（HTTP 200 或非 2xx 均可，核心会解析同样的 JSON 结构）：

```json
{ "ok": false, "error": { "code": "risk", "message": "操作频繁，请稍后再试" } }
```

错误码与核心处理：

| `error.code` | 含义 | 核心处理 |
| --- | --- | --- |
| `risk` | 风控/频率/验证相关失败 | 立即触发风控熔断（效果同 `risk` 事件），任务保留待恢复；**不受 `retry.maxAttempts` 约束**，`attempts` 仍累计，重复风控会继续按档推高暂停时长（上限 24h） |
| `transient` | 暂时不可用（超时、繁忙、未知 5xx） | 指数退避重试（受 `retry.maxAttempts` 约束，默认 3 次尝试后 `failed`） |
| `offline` | sidecar 或微信不可用 | 延迟重试（同 transient 的退避与重试上限），并等待状态恢复 |
| `invalid` | 目标不存在、参数非法 | 直接失败，不重试 |
| `unsupported` | 消息类型不支持 | 直接失败，不重试 |

兜底规则：响应无法解析出 `error.code` 时，HTTP 5xx 视为 `transient`，HTTP 4xx 视为 `invalid`；网络错误或 15 秒超时视为 `transient`。

### `POST /avatar`

读取真实微信头像（仅管理端通过核心调用）：请求 `{ "kind": "self" | "contact" | "group", "target": "wxid_… 或群 ID" }`；`target` 在非 `self` 时必填。返回 `{ok:true, avatar:{contentBase64, contentType, size}}`。

- `self`：调用 `wx me avatar get --output <临时文件>`。
- `contact` / `group`：调用 `wx contacts avatar <target> --output <临时文件> --wait 15`；若 daemon 返回 `media_not_cached`，sidecar 自动以 `--refresh --wait 20` 刷新后重试一次。
- 头像仅保存在 sidecar 临时目录，返回前删除；空文件或超过 10 MiB 拒绝。

### `POST /media`

按需下载一条消息的附件（图片/文件/语音/视频/表情包）并返回 Base64。核心 Agent 运行时会自动调用：图片以 `image_url` 送入多模态模型，文件/语音/视频保存到 Agent `inbox/`；`wx_get_media` 仍可显式调用下载任意附件；表情包（type 47）下载返回原始 JPEG/PNG/GIF/WebP 或 MP4 sticker。**v1 向后兼容新增端点**，旧侧车未实现时核心会得到 404 并报告不支持。

请求：

```json
{ "conversationId": "wxid_friend", "messageId": "sc_img_123", "maxBytes": 26214400 }
```

- `messageId` 为入站 `message` 事件中的 `externalId`；`maxBytes` 可选（核心传 `WX_BRIDGE_MEDIA_MAX_BYTES`）。
- sidecar 调用 `wx messages media <conversationId> <messageId> --output <临时文件> --wait 20`，读取后删除临时文件，再返回 Base64。

成功响应（HTTP 200）：

```json
{ "ok": true, "media": { "contentBase64": "...", "contentType": "image/png", "size": 69, "sha256": "...", "filename": "download.png" } }
```

失败响应沿用 `{ok:false,error:{code,message}}` 结构；文件超过 `maxBytes` 返回 `invalid`。核心对 `/media` 的 fetch 超时 45 秒、sidecar 子进程超时 30–45 秒；失败不重试发送队列，直接作为工具错误返回给 Agent。下载的字节由核心校验大小并写入 Agent 工作目录 `inbox/`，不保存原始聊天附件。

### 扩展端点（v1 向后兼容新增）

以下端点均先通过 Bearer 鉴权；未实现时返回 404（或 JSON `ok:false, error.code=unsupported`），核心将其报告为当前适配器不支持。成功响应统一为 `{ok:true, ...}`，失败为 `{ok:false, error:{code, message}}`。

- `GET /stickers`：列出已保存表情，返回 `{ok:true, items:[{id, caption?, pack?}]}`；id 是稳定内容身份，用于发送与预览。
- `POST /stickers/preview`：请求 `{id}`，返回 `{ok:true, preview:{contentBase64, contentType:"image/png", size}}`。原生适配器调用 `wx stickers preview <id> --output <临时png>`；新保存表情首次可能提示 "Saved visual preview unavailable; download it first"，sidecar 会自动短暂重试，临时文件返回前删除。
- `POST /chats`：请求 `{conversationId, action}`，action 为 `get | read | unread | mute | unmute | pin | unpin`；`get` 返回 `{ok:true, action:"get", chat:{id, displayName, kind, unreadCount, muted, pinned, folded, markedUnread}}`（原生实现读取 `wx chats get`），状态变更返回 `{ok:true, action, result}`（`read` 先取 `readStateVersion` 并传 `--expected-version`）。原生侧调用 `wx chats <action>`。
- `POST /group-members`：请求 `{conversationId, limit?}`，返回 `{ok:true, items:[{id, displayName?, nickname?, roomDisplayName?, mentionName?, alias?}]}`；原生侧调用 `wx groups members list <id> --limit N`。
- `POST /messages/recall`：请求 `{conversationId, messageId}`（messageId 为入站 message 的 externalId/wx 存储消息 ID），sidecar 先 `wx messages get` 取得 `serverId`，再调用 `wx messages recall <id> --server-id <serverId> --wait 15`，返回 `{ok:true, recalled:true, messageId, state}`。核心只允许撤回当前账号自己发出的消息。

核心对应端点：`GET /api/stickers`、`GET /api/stickers/:id/preview`、`POST /api/stickers/send`、`GET /api/chats/info`、`POST /api/chats/action`、`GET /api/groups/members`、`POST /api/messages/recall`；这些均为可选能力，自建 sidecar 可按需实现。

### 社交扩展端点（协议 1.1，向后兼容 v1）

统一请求格式为 `POST /contacts`、`POST /contact-labels`、`POST /friend-requests`、`POST /moments`、`POST /groups`，请求体 `{ "action": "<白名单动作>", "payload": {...} }`，成功统一返回 `{ "ok": true, "action": "...", "result": {...} }`；错误保留原生内核 daemon 原始 `error.code`（如 `contact_request_not_actionable`、`stale_contact_request`、`moment_post_uncertain`、`moment_media_unavailable`、`forbidden`、`unsupported`），sidecar 不重试写操作、不吞掉“结果未知”。显式 action 白名单由 `sidecars/native_core/social.py` 构造 argv，**不提供任意命令透传**。

| 端点 | 动作（action） | 说明 |
| --- | --- | --- |
| `/contacts` | `list / find / get / search / lookup / refresh / sync / set / remove` | `list` 支持 `limit/cursor`，带 `search` 时转 `contacts find`（wx 4.15 的 `contacts list --search` 不过滤）；`find` 按名字/备注/拼音/ID/标签/描述本地匹配；`search` 返回账号绑定的 opaque `recipientRef`；`set` 支持隐私 flags、备注/描述、标签、星标、黑名单、`remarkImage` 路径与 clear 标志；`remove` 解除好友关系保留聊天记录 |
| `/contact-labels` | `list / refresh / create / rename / delete` | 标签 ID 来自 `list`；重命名/删除接收 `id` 与 `name` |
| `/friend-requests` | `list / get / accept / send / reject / cancel / ignore / delete-local` | `accept`/`delete-local` 必须带 `expectedVersion`；`accept`/`send` 支持 `chatsOnly`/`hideMyPosts`/`hideTheirPosts` 与 `idempotencyKey`；`reject` 先由 sidecar 实测二进制（`contacts requests reject --help`）：有补丁时调用真实原生 **verifyuser opcode 4**，成功返回 `remoteApplied:true, remoteRejected:true, remoteCanceled:false, localOnly:false, operationId`，失败/未确认不降级成功；旧版内核缺失该子命令时明确回退 `contacts requests delete` 并返回 `remoteApplied:false, remoteRejected:false, localOnly:true, fallbackReason=native_core_reject_capability_missing_local_delete`。`cancel`/`ignore`/`delete-local` 永远仅本地清理（`remoteCanceled:false`），无已证实的撤回原语，绝不伪称远端成功 |
| `/moments` | `list / get / status / read / article / media / download / notices / notices-read / like / unlike / comment / uncomment / post / delete / pin / unpin` | `post` 支持 text/link/article/title/brandType/photoCount/photoCover/cover/card/图片路径列表/视频、`onlyMe`、`visibleTo`/`hiddenFrom`、标签与 `mentions`；`comment`/`post` 支持 `idempotencyKey`；`media` 返回 `{media:{contentBase64,contentType,size}}`；`download` 支持 zip（媒体 Base64）或 dir（`files[]`）与 dryRun；`media` 按文件魔数返回真实 Content-Type（PNG/JPEG/GIF/WebP/MP4/MOV/ZIP） |
| `/groups` | `list / find / lookup / get / refresh / sync / create / rename / remark / my-name / leave / join-approval / announce / clear-announcement / admins-add / admins-remove / members-add / members-remove / members-list / members-get / pins-list / pins-add / pins-remove / qr-code / save-to-contacts / remove-from-contacts` | `list` 带 `search` 时转 `groups find`；`lookup` 实时取成员名册；`create` 需 2–40 个初始成员；`pin` 使用 saved message ID；`qr-code` 返回图片 media；成员/管理员写入按原生内核权限执行，不绕过管理员/群主限制 |


#### 自有内核扩展协议域（Sidecar Protocol 1.1，向后兼容 v1）

统一为 `POST /native/<domain>`，请求体 `{ "action": "<白名单动作>", "payload": {...} }`，成功返回 `{ok:true, action, result}`，错误保留内核原始 `error.code`。当前共 6 个域、26 个白名单动作（读/写分离；写动作复用核心 `social_actions` 审计、幂等与 unknown 防重放）。错误归一化：`wx --json` 非零退出时同时解析 stdout/stderr 中的 JSON error，递归解开嵌套 JSON 与 `daemon request failed (...)` 前缀并保留业务错误码；例如非公众号分享调用 `moments/article` 返回 `article_link_required`，核心映射为 HTTP 409 与可读中文提示，不会把原始错误 JSON 暴露给前端；回执缺少 message 时也会以业务码清洗，不输出 dict repr。核心对应通用 `POST /api/native/{domain}/{action}`（`accountId` 在 query 或 body，业务字段可放在 `payload` 或平铺），写操作复用 `social_actions` 审计/幂等/未知状态。

| 域 | 动作 | 说明 |
| --- | --- | --- |
| `me` | `get / set / qr / qr-reset` | 读取/更新个人资料（昵称、性别、签名、国家/省/市与 clear 标志），读取个人二维码（classic/colorful）或重新签发 |
| `favorites` | `list / get / tags / article / media / add-text / add-message / remove / star / set-tags / tags-rename / tags-remove` | 收藏列表（limit/type/tag/cursor）、详情/标签/公众号文章、媒体附件读取（`media` 校验 `quality=best/thumbnail/original`、`item`、`cachedOnly`，返回受大小上限保护的 Base64 媒体）、收藏文字（`add-text`，最多 4000 字）或已有聊天消息（`add-message`）；删除、星标、增删标签、重命名/删除标签；写操作均需显式调用 |
| `transfers` | `list` | 仅只读查询未收款转账（direction=sent/received）；不开放自动收款/拒收 |
| `miniprogram` | `info` | 仅只读查询小程序信息（appId 必须为 `wx`+16 位小写十六进制）；不在控制面下载/解包 |
| `messages` | `transcribe / translate / article / reminders / reminder-add / reminder-remove` | 语音转文字（`transcribe`）、消息翻译（`translate`，需 `to` 语言代码或 `clear:true` 清除）、公众号文章 Markdown（`article`，仅 `mp.weixin.qq.com`）、提醒列表/设置/移除（`reminders` / `reminder-add` 需 ISO 时间 `at` / `reminder-remove`）；参数经白名单校验，不暴露任意 CLI 选项 |
| `account-operations` | `get / cancel` | 查询或取消当前账号操作（同步/撤回/转发/联系人/群变更/媒体修复等） |

`/api/native/capabilities` 返回上述域清单与 sidecar 声明的 `nativeExtensions`；真实内核只读验收见 [real-device-test.md](real-device-test.md)。

SSE `social` 事件 `{ "kind": "friend_request.updated|contact.updated|contacts.labels.updated|group.updated|moment_feed.updated|moment_notice.committed|moment_notice.removed|moment_notice.read", "data": {...} }` 转发 daemon 的账号事件，核心触发 `social` 总线事件刷新控制台。协议版本为 `1.1`，新增字段/端点保持 v1 兼容。

## 2. 连接生命周期

```text
核心启动/账号启用
   │
   ├─ GET /health（5s 超时）── 失败/非 ok ──▶ 等待 1s → 2s → 4s …（上限 30s）重试
   │        │ ok
   ├─ GET /events（SSE）── 失败 ──▶ 同上退避
   │        │ 200 且流打开
   ├─ 账号置为 online（除非处于 paused / risk_paused）并唤醒离线延迟的队列
   │
   └─ 读取事件；直到流结束 / 网络错误 / 主动停止
            │
            ▼
       账号 offline；等待 1s 后重新 health + events
```

- 主动停止（停用账号、修改 sidecar 配置、进程退出）：核心中止 SSE 并在账号停用时置离线。
- 更新 sidecar 地址或 API Key 会断开旧连接后按新配置重连。
- sidecar 不需要回调核心；所有入站事件走核心到 sidecar 的 SSE 连接。

## 3. 实现清单（自建 sidecar）

1. 基础端点（`/health`、`/messages`、`/media`，以及一个 SSE `/events` 流）；JSON UTF-8；时间戳毫秒。`/media`、`/avatar`、`/stickers*`、`/chats`、`/group-members`、`/messages/recall` 为可选能力，未实现时返回 404。
2. 若使用 API Key，校验 `Authorization: Bearer <key>`；不匹配返回 401。
3. `/events` 保持长连接，建议每 15 秒发送 `: ping` 注释；每条事件以空行结束，`data` 内不能有未转义的换行。
4. 发送失败时给出最具体的 `error.code`：风控相关务必返回 `risk`，让核心及时熔断，而不是让 sidecar 自己无限重试；同一失败不要再额外发布 SSE `risk`。
5. 入站消息给出稳定的 `externalId`（例如消息 hash/ID），避免断线重连后重复触发自动回复。
6. 用 `node scripts/smoke-sidecar.mjs --url http://HOST:PORT --api-key KEY` 做连通性冒烟；无真实微信环境时运行 `cd sidecars/native_core && python3 -m unittest -v test_sidecar.py` 验证协议适配器。

## 4. 版本与兼容

- 当前协议 `1.1`（兼容 v1）；字段新增保持向后兼容（核心忽略未知字段）。破坏性变更将使用 `/v2` 前缀或新的协议版本号并在 `CHANGELOG` 记录。
- 当前适配器 `sidecars/native_core` 已通过 25 项单元测试，并在 macOS arm64 上通过真实自有原生内核账号联调（健康检查、SSE 入站/回声、经 outbox 发送文本/图片/视频，以及表情包列表/PNG 预览/GIF 表情外发与回显）；完整验证记录见 [real-device-test.md](real-device-test.md)。
