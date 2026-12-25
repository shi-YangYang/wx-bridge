# 服务端 Agent（bot = agent）

wx-bridge 的 bot 本身就是一个服务端 Agent：Fastify 核心内置 `AgentService`，收到微信消息后运行 LLM + 工具调用的 agent loop，按会话持久化上下文，最终回复仍经 `outbox → SendGovernor → sidecar` 发出。它不依赖 NoneBot/Koishi 或 OneBot 框架；OneBot 网关保留给外部机器人框架，两者可以并存。

## 1. 启动与配置

Agent 默认不启用；配置模型 API Key 后自动启用（或显式设置 `WX_BRIDGE_AGENT_ENABLED=1`）。默认 provider 是 OpenAI-compatible Chat Completions，默认地址指向 DeepSeek API。

```bash
export WX_BRIDGE_AGENT_API_KEY='<model-api-key>'
export WX_BRIDGE_AGENT_MODEL='deepseek-chat'                # 默认值
# 可选：export WX_BRIDGE_AGENT_BASE_URL='https://api.deepseek.com/v1'
npm run build
npm start                                                   # 或 npm run cli -- up（会继承当前环境变量）
```

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `WX_BRIDGE_AGENT_ENABLED` | 有 API Key 或 provider=`mock` 时自动为 1，否则 0 | 是否接受微信入站并运行 Agent |
| `WX_BRIDGE_AGENT_PROVIDER` | `openai` | `openai`（OpenAI-compatible/DeepSeek）或 `mock`（确定性本地测试 provider，不需要 Key） |
| `WX_BRIDGE_AGENT_BASE_URL` | `https://api.deepseek.com/v1` | OpenAI-compatible API 根地址；实际请求 `<baseUrl>/chat/completions` |
| `WX_BRIDGE_AGENT_API_KEY` | 无 | 模型 API Key，仅从环境变量读取，不写入 SQLite/日志/仓库 |
| `WX_BRIDGE_AGENT_MODEL` | `deepseek-chat` | 模型名 |
| `WX_BRIDGE_AGENT_MAX_STEPS` | `6` | 单次用户消息最大 LLM/工具循环步数 |
| `WX_BRIDGE_AGENT_MAX_RETRIES` | `2` | LLM 网络错误 / HTTP 429 / 5xx 的最大重试次数（0–10）；重试有 200ms 起的退避，4xx 参数错误不重试 |
| `WX_BRIDGE_AGENT_TIMEOUT_MS` | `60000` | 单次 LLM 请求超时 |
| `WX_BRIDGE_AGENT_WORKSPACE` | `<dataDir>/agent-workspace` | 文件工具与 bash 的工作目录；所有路径必须位于此目录内 |
| `WX_BRIDGE_AGENT_TOOLS` | 空（默认安全集合） | 逗号分隔的工具白名单；`all` 或 `*` 启用全部（含 `bash`） |
| `WX_BRIDGE_AGENT_ALLOWED_WXIDS` | 空 | 可选：仅允许这些发送者 wxid 触发微信入站 Agent（管理 API 不受限） |
| `WX_BRIDGE_AGENT_HISTORY_LIMIT` | `30` | 每次请求从会话历史中取最近多少条消息 |
| `WX_BRIDGE_AGENT_SYSTEM_PROMPT` | 内置 | 覆盖默认系统提示；会追加账号/会话/发送者/工作目录/时间上下文 |
| `WX_BRIDGE_MEDIA_DIR` | `<dataDir>/media` | 允许外发媒体的目录之一（另一个是 Agent 工作目录）；CLI `send --image/--file` 会复制到核心 dataDir 下的 `media/` |
| `WX_BRIDGE_MEDIA_MAX_BYTES` | `26214400`（25 MiB） | 单张图片/单个文件大小上限 |

关闭 Agent：`WX_BRIDGE_AGENT_ENABLED=0`。查看是否启用与工具列表：

```bash
curl -s http://127.0.0.1:8789/api/agent/tools \
  -H "Authorization: Bearer <ADMIN_TOKEN>"
```

返回 `enabled`、`configured`、`provider`（name/model/baseUrl）与 `tools`（name/description/source/parameters）。

## 2. 消息优先级

每条入站文本消息（非 `isSelf`）按以下顺序处理：

1. **内置命令**（`/help`、`/whoami`、`/profile` 等）：命中后直接经 outbox 回复，不进入 Agent/规则；
2. **Agent**（`WX_BRIDGE_AGENT_ENABLED` 且 provider 可用）：满足私聊/群聊 @ 与 `WX_BRIDGE_AGENT_ALLOWED_WXIDS` 时入队运行，**跳过规则引擎**；
3. **自动回复规则**：Agent 未启用、不可用、发送者不在白名单或群聊未 @ 时按原逻辑匹配规则。

补充：

- Agent 只处理文本消息；图片/文件/语音等仍只入库，不触发 Agent 或规则；
- 群聊必须先 `@机器人`（与规则使用同一昵称边界判定）；提取后的正文交给 Agent；
- 机器人自己的回声与出站消息不触发 Agent，避免自循环；
- Agent 的最终回答自动入队回复当前会话；如果某次入站先被命令接管，Agent 不会重复回答；
- OneBot 网关和 Agent 可以同时存在；外部 OneBot 机器人也不要再对同一条消息重复发送，避免双重回复。

## 3. 服务端 API

所有 `/api/agent/*` 使用管理端认证（`Authorization: Bearer <ADMIN_TOKEN>` 或登录 Cookie）。

### `POST /api/agent/chat`

同步运行一次 Agent（管理端测试、上游服务调用）：

```bash
curl -s -X POST http://127.0.0.1:8789/api/agent/chat \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "conversationId": "wxid_friend",
    "senderId": "wxid_friend",
    "senderName": "阿明",
    "text": "请记住我喝拿铁，并告诉我你记住了什么",
    "deliver": false
  }'
```

请求字段：`accountId?`（多账号必填；单账号自动选择）、`conversationId`、`conversationType?`（`private` 默认 / `group`）、`senderId?`（默认 `conversationId`）、`senderName?`、`text`、`deliver?`（默认 `false`；为 `true` 时最终回答也进入 outbox）、`messageId?`。

响应：`{ "result": { runId, sessionId, reply, steps, toolCalls: [{name,ok,output}], outboxId?, deliveryError? } }`。若 Agent 未启用/缺少 Key 返回 `503 { "error": { "code": "agent_unavailable" } }`；模型失败返回 `502 agent_failed`。

### 其他端点

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/agent/tools` | 启用状态、provider 信息、当前工具定义 |
| `GET /api/agent/sessions?accountId=&limit=` | 会话列表（含消息数、最近消息时间） |
| `GET /api/agent/sessions/:id/messages?limit=` | 会话消息：user / assistant / tool（含 tool_calls 与工具结果） |
| `POST /api/agent/sessions/:id/reset` | 删除会话及其消息/运行记录（级联） |
| `GET /api/agent/runs?accountId=&sessionId=&limit=` | 最近运行列表（默认 30，最多 200），按时间倒序，可按账号/会话过滤 |
| `GET /api/agent/runs/:id` | 单次运行状态（queued/running/completed/failed）、回复、步数、outboxId、deliveryError |

微信入站触发的运行是异步的：`messages.ingest` 后调用 `AgentService.acceptInbound` 入队，同一 `(accountId, conversationId)` 串行执行；不同会话可并行。入站与手动运行记录可用 `/api/agent/runs`、`/api/agent/sessions`、`/api/agent/runs/:id` 查看；控制台 Agent 页底部“最近运行”表格展示状态/输入/结果/投递错误。进程重启时，仍为 `queued/running` 的记录会被标记为失败（`进程重启，运行中断`）。

## 4. 会话与数据表

迁移 v6 新增：

| 表 | 用途 |
| --- | --- |
| `agent_sessions` | 每个 `(account_id, conversation_id)` 一个会话，保存类型与时间 |
| `agent_messages` | user / assistant / tool 消息、assistant 的 `tool_calls_json`、工具 `tool_call_id` 与 `name` |
| `agent_runs` | 每次运行的输入、状态、回复、错误、步数、outbox 入队结果、`delivery_error` |

会话历史仅作为上下文窗口（默认最近 30 条）发送给模型；完整记录保留在 SQLite。用户画像/记忆仍由 `users` 与 `user_memories` 表管理，Agent 通过 `wx_*` 工具访问。

## 5. 工具

工具注册表位于 `server/src/agent/`，分为参考 DSH SDK 工具定义复刻的通用工具，以及基于 wx-bridge 领域服务封装的工具。每次运行只向模型暴露白名单中的工具。

### DSH 风格工具（`source=dsh-sdk`）

| 工具 | 来源/行为 |
| --- | --- |
| `read` | 读取工作目录内 UTF-8 文件，返回带行号内容；支持 `offset`/`limit`，单次最多 2000 行、~50KB |
| `write` | 在工作目录内创建或完整覆盖 UTF-8 文件 |
| `edit` | 工作目录内按字面量替换；默认要求唯一匹配，`replace_all` 可全量替换 |
| `apply_patch` | 按 DSH/Codex 风格补丁文本批量 Add/Update/Delete/Move 文件；先在内存预检整份补丁，全部通过后才落盘，hunk 不匹配或目标冲突时不改任何文件 |
| `glob` | 在工作目录内按 glob 查找文件（返回最多 100 个，按 mtime 倒序） |
| `grep` | 在工作目录内按正则检索文本文件内容（最多 120 条匹配） |
| `bash` | 在工作目录内执行 `bash -c`，返回 stdout/stderr 与 `[exit code: N]`；有超时与输出截断。**默认不启用**，需 `WX_BRIDGE_AGENT_TOOLS=all` 或显式加入 `bash` |
| `web_fetch` | 抓取 http(s) URL 并把 HTML 粗略转为文本（12k 字符上限）；不提供 `web_search` |

文件工具拒绝越出 `WX_BRIDGE_AGENT_WORKSPACE` 的路径（包括 `../`）；`bash` 以服务端操作系统用户权限运行，**没有 OS 级沙箱与审批弹窗**，只在可信环境并明确启用。工作目录不应指向仓库敏感目录或用户主目录。

### wx-bridge 能力工具（`source=wx-bridge`）

| 工具 | 行为 |
| --- | --- |
| `wx_send_message` | 经 `outbox.enqueue` 向指定会话发送文本（用于主动通知/跨会话发送；最终回答会自动回复当前会话，勿重复发送） |
| `wx_list_conversations` | 查看最近会话与最后一条消息（limit 1–50） |
| `wx_get_messages` | 读取当前或指定会话的最近消息，可按关键词过滤（limit 1–100）；返回 `message_id` |
| `wx_get_media` | 通过 sidecar 下载非文本消息（图片/文件/语音/视频）的附件到工作目录 `inbox/<message_id>.<ext>`，返回 `saved_path`（相对工作目录，可再交给 `wx_send_image`/`wx_send_file`）；需传入 `wx_get_messages` 返回的 `message_id`，仅 sidecar 账号支持，大小受 `WX_BRIDGE_MEDIA_MAX_BYTES` 限制 |
| `wx_get_user_profile` | 读取当前发送者的画像、标签、备注与记忆（只能读取当前发送者） |
| `wx_remember` | 为当前发送者保存记忆（可选 key，同 key 更新） |
| `wx_update_profile` | 更新当前发送者的 `note` / `tags` / `profile` |
| `wx_send_image` | 从 Agent 工作目录向外发送图片（`image_path`；`conversation_id` 默认当前会话；可带 `caption` 说明）；支持 jpg/jpeg/png/gif/webp，不超过媒体大小上限 |
| `wx_send_file` | 从 Agent 工作目录向外发送文件附件（`file_path`；可带 `caption`）；可执行/脚本扩展名会被拒绝 |

所有发送（最终回答、`wx_send_message` 以及 `wx_send_image`/`wx_send_file`）都只调用 `OutboxService.enqueue(source="api")`，不会绕过 `SendScheduler` / `SendGovernor`。outbox 的 `meta_json.agent` 记录 `runId / sessionId / replyToMessageId` 等上下文，便于审计。若账号暂停、重复/群发守卫拦截等导致入队失败，运行记录仍为 completed，但 `delivery_error` 保存原因，不会重试直发。

默认工具集（`WX_BRIDGE_AGENT_TOOLS` 为空，共 16 个）：

```text
read, write, edit, apply_patch, glob, grep, web_fetch,
wx_send_message, wx_list_conversations, wx_get_messages, wx_get_media,
wx_get_user_profile, wx_remember, wx_update_profile,
wx_send_image, wx_send_file
```

`bash` 需要显式开启：

```bash
WX_BRIDGE_AGENT_TOOLS='all' \
  npm start
# 或显式列出包含 bash 的完整工具列表
```

### 文本格式、分段与媒体外发

**文本格式**：Agent 最终回复在入库/入队前经过 `formatWechatMarkdown`：去掉代码围栏、行内代码、加粗/斜体/删除线、标题和引用前缀，把链接转为 `文本（URL）`、列表转为 `• `、简单表格去掉竖线，代码内容保留，避免把原始 Markdown 符号发到微信。

**长文本分段**：发送前按账号有效策略的 `content.maxChars`（默认 1800）切分，优先在段落/换行/句末/空格断开，不拆开 emoji 代理对；默认最多 4 段，超出部分在最后一段附 `…（内容较长，已截断）`。每段独立入队，outbox `meta.format = {"part":1,"parts":N,"source":"agent-text"}`，通过按序号递减的优先级保持顺序，仍受 Governor 的会话间隔/配额约束。`wx_send_message` 同样走格式化与分段。

**媒体外发**：图片/文件经 `OutboxService.enqueue({kind:"image"|"file", mediaPath, content:caption})` 进入统一治理：

- 只允许 Agent 工作目录或 `WX_BRIDGE_MEDIA_DIR` 内存在的普通文件（realpath 后校验，拒绝路径穿越与 symlink 越界）；
- 大小必须为 1..`WX_BRIDGE_MEDIA_MAX_BYTES`；图片仅 jpg/jpeg/png/gif/webp 且校验文件头魔数（伪装成图片的文本会被拒绝）；文件拒绝 `.exe/.bat/.cmd/.msi/.ps1/.sh/.js/.py/.app/.dmg/.apk/.jar` 等可执行/脚本扩展名，并拦截 MZ/ELF/Mach-O 二进制与 `#!` 脚本签名；
- `sha256` 写入 outbox `meta.media`；同一会话窗口内相同哈希 → `duplicate_content`；相同哈希跨会话达到群发阈值 → `broadcast_pattern`（修改 caption 不能绕过）；
- 未提供 caption 时 `content` 为 `[图片] 文件名` / `[文件] 文件名`；caption 只保存在 outbox/messages 作为说明，sidecar 发送媒体文件本身，**不会**再把 caption 作为单独文本发送；
- 媒体和文本共用账号/会话额度、免打扰、风控熔断；带 `humanDelay` 的媒体在文本打字延迟外再加 1.5 秒（图片）/ 3 秒（文件）；
- sidecar 通过 `POST /messages` 收到 `kind=image|file` 与 `mediaPath`，调用 Agent WeChat `wx messages send <thread> --image <path>` / `--file <path>`（带幂等键）；媒体请求超时放宽到 45 秒。

CLI 发送本地媒体：

```bash
npm run cli -- send wxid_friend --image ./photo.png --text "图片说明"
npm run cli -- send wxid_friend --file ./report.pdf
```

CLI 会把本地文件复制到 `<coreDataDir>/media/`（0600）再交给核心校验；Agent 的 `wx_send_image`/`wx_send_file` 只能读取自己的 Agent 工作目录。远程 API 调用方（没有服务端本地路径访问权）可以先调用管理 API `POST /api/media`，请求体 `{fileName, kind: "image"|"file", contentBase64}`（支持 `data:...;base64,` 前缀），返回 `{media: {mediaPath, name, size, sha256}}`，再用返回的 `mediaPath` 调用 `/api/messages/send` 或 `/api/v1/messages`。上传写入 `<mediaDir>/uploads/`（0600），同样受扩展名/大小校验；控制台发送队列页的“发送图片/文件”弹窗即使用该上传流程。队列中的图片可用管理端 `GET /api/outbox/:id/media` 预览（按 outbox 记录读取并重新校验目录/格式/大小，不暴露任意路径读取）。

**入站附件下载**：sidecar 新增 `POST /media`（`{conversationId, messageId, maxBytes}` → `{media:{contentBase64, contentType, size, sha256, filename}}`）；核心 SidecarAdapter 下载后由 `wx_get_media` 校验图片魔数、写入 `<workspace>/inbox/<message_id>.<ext>`（0600）并返回相对路径。`wx_get_messages` 返回 `message_id` 供其使用；`wx_get_media` 仅支持 sidecar 账号，且需要消息已有上游 `externalId`。管理端 `GET /api/messages/:id/media` 对出站图片按 `messages.media_path`（v8 迁移新增）校验后返回，对入站图片复用侧车 `/media` 按需返回，供控制台消息页预览（入站不落盘）。这是附件搬运/转发能力，**不是视觉理解**；Agent 入站仍只在文本消息上触发。

**尚未支持的媒体能力**：Agent 入站图片不会自动触发 Agent、不送入视觉模型（可手动调用 `wx_get_media` 下载后再用 `wx_send_image`/`wx_send_file` 转发）；OneBot 入站仍不提供附件下载，OneBot 文件/语音/视频段外发未开放；媒体 caption 不作为独立文本消息发送；音频/视频外发未开放。

## 6. Provider 与测试

- `openai`：请求 `POST <baseUrl>/chat/completions`，`Authorization: Bearer <WX_BRIDGE_AGENT_API_KEY>`，传 `model`、`messages`、`tools`、`tool_choice: auto`、`stream: false`；解析 `choices[0].message.content/tool_calls`。
- `mock`：本地确定性实现，普通文本返回 `收到：<text>`，`CALL <tool> <json>` 触发一次工具调用，工具结果回传后返回 `工具结果：<content>`；不需要 API Key，仅用于自动化/离线演示。

```bash
WX_BRIDGE_AGENT_ENABLED=1 WX_BRIDGE_AGENT_PROVIDER=mock WX_BRIDGE_ENABLE_DEV_ROUTES=1 npm run dev
```

自动化测试覆盖：工具 schema/路径安全/文件/apply_patch/bash/web_fetch、mock provider 端到端（入站→工具→outbox→持久化）、wx_* 工具、wx_send_image/wx_send_file/wx_get_media、OpenAI-compatible HTTP 请求形状与两步工具回传、5xx 自动重试、命令优先于 Agent、Agent 优先于规则、群聊 @、白名单与默认关闭；媒体测试覆盖路径越界、扩展名/大小、哈希去重与群发拦截、mock/sidecar 发送、wx_get_media 经假 sidecar 下载并再发送、Agent 文本格式化/分段；CLI 另有 `agent status/chat`、`send --image` 测试。LLM 请求遇到网络错误、429 或 5xx 时默认重试 `WX_BRIDGE_AGENT_MAX_RETRIES=2` 次（200ms、400ms 退避），400/401/403 等参数或认证错误不重试。**真实链路已用 CLI 与管理 API Base64 上传向文件传输助手发送图片验证通过；真实 DeepSeek/OpenAI API 调用与真实微信 Agent 入站回复未执行**，需要配置真实 Key/模型后按 `docs/real-device-test.md` 验收。

## 7. CLI 快捷操作

CLI 通过管理 API 操作 Agent；`agent chat` 默认 `deliver=false`，只有 `--send` 才把最终回复入队到微信：

```bash
npm run cli -- agent status
npm run cli -- agent tools
npm run cli -- agent chat wxid_friend "你好，介绍一下你能做什么"
npm run cli -- agent chat wxid_friend "请发一条通知" --send
npm run cli -- agent sessions
npm run cli -- agent history <sessionId>
npm run cli -- agent run <runId>
npm run cli -- agent runs --limit 20
npm run cli -- agent reset <sessionId>
npm run cli -- send wxid_friend --image ./photo.png --text "图片说明"
npm run cli -- send wxid_friend --file ./report.pdf
```

## 8. 当前限制

- 入站只在文本消息上触发 Agent；图片/文件/语音不会自动触发，也无视觉理解；但可用 `wx_get_media`（sidecar 账号）把非文本附件下载到工作目录 inbox 再转发/处理；外发已支持文本、图片与文件；
- 媒体 caption 不随媒体由 sidecar 单独发送（仅作为 outbox/messages 记录）；
- 工具串行执行，无并行工具调用、无子 Agent、无流式输出；
- 无审批/交互式确认机制，也没有按会话的权限分级；`bash` 属于高风险工具，默认关闭；
- 只有 `WX_BRIDGE_AGENT_ALLOWED_WXIDS` 发送者白名单；未实现群白名单/按用户工具权限；
- 无 `web_search`、浏览器、文档/Office 工具；
- 模型上下文只保留最近 `HISTORY_LIMIT` 条消息；没有自动摘要压缩；
- 会话 `reset` 会级联删除消息与运行记录，不能恢复；
- 管理 API 的 `chat` 同步等待运行结束，长时间工具调用可能占用请求时间；微信入站路径为异步队列。
