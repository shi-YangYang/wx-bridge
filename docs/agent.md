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
| `WX_BRIDGE_AGENT_API_KEY` | 无 | 环境变量备用 API Key（不写入 SQLite/日志/仓库）；也可在控制台「设置 → API Key」保存到本机 SQLite `settings` 表并设为当前，管理 API 只返回掩码、不回显明文。 |
| `WX_BRIDGE_AGENT_HEADERS` | 空 | 可选 JSON 对象：附加到 LLM HTTP 请求的自定义头；值支持 `{sessionId}`、`{requestId}` 占位符（例如兼容网关所需的客户端指纹头） |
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

返回 `enabled`、`configured`、`autoReply`、`provider`（name/model/baseUrl）与 `tools`（name/description/source/parameters）。

## 2. 消息优先级

每条入站文本或图片消息（非 `isSelf`）按以下顺序处理：

1. **内置命令**（`/help`、`/whoami`、`/profile` 等）：命中后直接经 outbox 回复，不进入 Agent/规则；
2. **Agent**（`WX_BRIDGE_AGENT_ENABLED`、provider 可用且该会话允许自动回复）：未单独覆盖的会话跟随全局默认；默认接管**所有允许的聊天**——私聊与群聊均直接入队运行，群聊不要求 @；如文本里带 `@机器人昵称`，仍会剥离提及前缀。每个会话自动创建 AgentSession，**跳过规则引擎**；
3. **自动回复规则（兼容兜底）**：仅当该会话允许自动回复且 Agent 未启用/不可用时按原逻辑匹配；控制台规则页已移除。

**按会话回复策略（v14 + v15）**：`agent_reply_overrides` 以 `(account_id, conversation_id)` 保存 `mode=on|off`，无记录即 `inherit`。v15 的 `messages` AFTER INSERT 触发器在新会话/新群聊首条消息入库且无覆盖时写入 `off`（默认关闭）；已有会话（已有消息）与后续消息不自动写入，显式设为 `inherit` 后保持跟随全局，显式 `on` 后保持开启。`effective = mode === "on" ? true : mode === "off" ? false : globalDefault`。单会话 `on` 即使全局默认关闭也会触发；`off` 即使全局默认开启也不回复；Agent 与规则回退共用该判定，内置命令不受影响。全局默认和单会话覆盖互不清除。

Agent 设置持久化在 SQLite `settings` 表，`GET /api/agent/settings` 返回全部值与 `available` / `configured` / `provider`，`PUT /api/agent/settings` 可只提交需要修改的字段（至少一项，未知字段或越界返回 422）：

- `agent.auto_reply`（`autoReply`）：全局默认，默认开启；仅影响 `inherit` 会话（关闭时这些会话的 Agent 与旧规则都不自动回复），显式 `on` 的会话仍会回复；新会话/新群聊首次出现会被 v15 触发器默认设为 `off`，需在回复管理中开启或恢复为 `inherit`。控制台已移除回复管理页顶部的「全局自动回复」开关；各会话仍可在「回复管理」表格中单独开启/关闭，或通过 API 调整该全局默认值。API `GET/PUT /api/agent/settings` 中的 `autoReply` 字段保持兼容。`GET /api/agent/tools.autoReply` 同步该全局默认值；管理端手动 `deliver=false` 对话不受影响。
- `agent.system_prompt`（`systemPrompt`）：自定义基础系统提示词，最长 12000 字符，保存时去除首尾空白；留空则回退 `WX_BRIDGE_AGENT_SYSTEM_PROMPT` 或内置提示词。自定义内容只替换基础角色提示词，`[当前上下文]`、工具说明与安全边界仍由 `AgentService.systemPrompt()` 自动附加。
- `agent.temperature`（`temperature`）：0–2，默认 0.7；作为 `temperature` 发送给 OpenAI-compatible Chat Completions 请求，mock provider 忽略。
- `agent.max_steps`（`maxSteps`）：1–12 的整数，默认取 `WX_BRIDGE_AGENT_MAX_STEPS`（默认 6）；限制单次运行的工具循环步数，耗尽仍无最终回答则运行失败。
- `agent.model`（`model`）：当前 Agent 模型 ID，默认取 `WX_BRIDGE_AGENT_MODEL`；模型与服务集中在「API Key」页管理：从已获取的模型目录选择并「应用到 Agent」，Agent 设置页不再展示模型 ID、思考强度或 API Key 入口；`PUT /api/agent/settings` 省略 `model` 时保留原值。
- `agent.reasoning_effort`（`reasoningEffort`）：思考强度。OpenRouter `/models` 返回的 `reasoning.supported_efforts` 与 `default_effort` 会随模型列表隐式解析并缓存，前端无需单独点击获取；OpenRouter 兼容 provider 会以 `reasoning: { effort }` 发送，非 OpenRouter 配置忽略该字段。
- `agent.max_tokens`（`maxTokens`）：0–32768，0 表示不限制；大于 0 时作为 `max_tokens` 发送。
- `agent.enabled_tools`（`enabledTools`）：工具白名单（基于环境变量/默认安全集合的子集）；Agent 仅向模型暴露并在执行时允许勾选的工具，保存后下一轮运行生效。
- **API Key 配置**：`settings` 表保存 `agent.api_profiles`（可多个 API 名称/Base URL/Key/可选 `presetId`）、`agent.active_api_profile` 与 `agent.models_cache`。控制台「设置 → API Key」为单栏精简布局，内置订阅预设：OpenCode Go（`https://opencode.ai/zen/go/v1`，服务端自动附带 `opencode` 客户端请求头）、阿里云 Token Plan（`https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`）、阿里云 Coding Plan（`https://coding.dashscope.aliyuncs.com/v1`）、智谱 GLM Coding Plan（`https://open.bigmodel.cn/api/coding/paas/v4`）、OpenRouter（`https://openrouter.ai/api/v1`）与自定义；Key 始终由用户填写，不内置任何凭证。OpenCode Go 的 `/models` 元数据 `capabilities.reasoning.effort` / `limit.context` 会与 OpenRouter 同样随目录隐式解析思考强度（OpenCode Go 预期支持 `low/high/max`）。`GET /api/agent/api-keys` 只返回名称、地址、预设标识、掩码与当前标记；`POST /api/agent/api-keys` 新增/编辑（编辑时省略 Key 保留原值）；`DELETE /api/agent/api-keys/:id`；`POST /api/agent/api-keys/:id/activate`；`POST /api/agent/api-keys/test` 测试连接（OpenRouter 校验 `/key`，其余校验 `/models`）；`POST /api/agent/api-keys/:id/models` 一键获取模型 ID 与 OpenRouter 思考强度，`GET` 同路径读取缓存。保存的当前 API 优先于环境变量备用配置。
- `agent.history_limit`（`historyLimit`）：2–200 的整数，默认取 `WX_BRIDGE_AGENT_HISTORY_LIMIT`（默认 30）；每次运行前读取的最近会话消息条数上限。

这些修改在下一次 Agent 运行开始时生效；自动回复开关与模型参数互不覆盖。`WX_BRIDGE_AGENT_ALLOWED_WXIDS` 为空时接受所有发送者，显式配置后仍作为高级白名单过滤。

补充：

- Agent 接受文本与图片/文件/语音/视频消息；图片经 sidecar `/media` 下载并作为多模态 `image_url` 内容发送给已配置的模型，非图片附件自动保存到 `inbox/` 并把路径说明交给模型；当前轮及同会话最近图片会作为多模态上下文重放；
- 群聊无需 `@机器人`；若出现 `@机器人昵称` 仍按昵称边界剥离提及前缀；
- 机器人自己的回声与出站消息不触发 Agent，避免自循环；
- Agent 的最终回答自动入队回复当前会话；如果某次入站先被命令接管，Agent 不会重复回答；
- OneBot 网关和 Agent 可以同时存在；外部 OneBot 机器人也不要再对同一条消息重复发送，避免双重回复。

## 3. 服务端 API

所有 `/api/agent/*` 使用管理端认证（`Authorization: Bearer <ADMIN_TOKEN>` 或登录 Cookie）。

### `POST /api/agent/chat`

同步运行一次 Agent（管理端测试、原生内核服务调用）：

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

请求字段：`accountId?`（多账号必填；单账号自动选择）、`conversationId`、`conversationType?`（`private` 默认 / `group`）、`senderId?`（默认 `conversationId`）、`senderName?`、`text`、`deliver?`（默认 `false`；为 `true` 时最终回答也进入 outbox）、`messageId?`、`imageMessageIds?`（最多 4 个图片消息 ID，用于管理端把本地或已入库图片作为多模态附件测试/调用）。

响应：`{ "result": { runId, sessionId, reply, steps, toolCalls: [{name,ok,output}], outboxId?, deliveryError? } }`。若 Agent 未启用/缺少 Key 返回 `503 { "error": { "code": "agent_unavailable" } }`；模型失败返回 `502 agent_failed`。

### 其他端点

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/agent/tools` | 启用状态、全局 `autoReply`、provider 信息、当前工具定义 |
| `GET /api/agent/settings`、`PUT /api/agent/settings` | 读取/更新 `{autoReply?, systemPrompt?, temperature?, maxSteps?, historyLimit?, model?, reasoningEffort?, maxTokens?, enabledTools?}`；同时返回启用状态、配置状态与动态 provider 信息 |
| `GET/POST /api/agent/api-keys`、`DELETE /api/agent/api-keys/:id` | API Key 配置列表（仅掩码）/新增或编辑/删除 |
| `POST /api/agent/api-keys/test`、`POST /api/agent/api-keys/:id/activate` | 测试连接、设置当前 API |
| `GET/POST /api/agent/api-keys/:id/models` | 读取缓存 / 一键获取模型 ID 并隐式解析 OpenRouter 思考强度 |
| `GET /api/agent/conversation-replies?accountId=` | 列出账号会话的 `conversationId/name/conversationType/lastAt/mode/effective` 与 `globalAutoReply`；`mode=inherit|on|off` |
| `PUT /api/agent/conversation-replies` | body `{accountId, conversationId, mode}`，设置单个会话覆盖（`inherit` 删除覆盖）并返回生效状态 |
| `PUT /api/agent/conversation-replies/bulk` | body `{accountId, mode}`，一键把全部会话设为 `on` / `off` / `inherit`，返回最新列表 |
| `GET /api/agent/sessions?accountId=&limit=` | 会话列表（含消息数、最近消息时间） |
| `GET /api/agent/sessions/:id/messages?limit=` | 会话消息：user / assistant / tool（含 tool_calls 与工具结果） |
| `POST /api/agent/sessions/:id/reset` | 删除会话及其消息/运行记录（级联） |
| `GET /api/agent/runs?accountId=&sessionId=&limit=` | 最近运行列表（默认 30，最多 200），按时间倒序，可按账号/会话过滤 |
| `GET /api/agent/runs/:id` | 单次运行状态（queued/running/completed/failed）、回复、步数、outboxId、deliveryError |

**社交扩展能力与限制**：`SocialService` 复用 sidecar 显式动作白名单，不向 Agent 暴露任意 wx argv。写动作经过 `social_actions` 审计与幂等键；`wx_native_protocol` 接入自有内核的 `me`/`favorites`/`transfers`(只读)/`miniprogram`(只读)/`account-operations` 扩展域，读写白名单与核心 `/api/native` 一致；转账收款/拒收与小程序下载不开放；原生内核返回 `*_uncertain`、`*_unknown` 或超时时标记 `unknown`，同一幂等键再次调用返回 409，不自动重试，需核实原生内核相册/申请/群状态后再决定。好友同意使用 `expectedVersion` 乐观并发；好友拒绝通过侧车能力探测区分：连接已安装原生补丁的原生内核（verifyuser opcode 4）时，`reject` 提交真实远端拒绝并仅在 confirmed accepted 后返回 `remoteApplied:true, remoteRejected:true, localOnly:false`，写入 `friend_request_rejections.remote_applied=1`；旧版原生内核没有 reject 能力时明确回退本地删除，返回 `remoteApplied:false, remoteRejected:false, localOnly:true` 与 `fallbackReason`。`cancel`/`ignore` 始终仅本地清理（`remoteCanceled:false`）；没有已证实的撤回出站申请原语，不向微信发送未验证 opcode。新版本申请不会被旧本地记录隐藏。朋友圈发帖支持文本/图片（≤9）/视频/卡片/可见范围/@；工具输入的文件必须位于 Agent workspace，核心校验后再交给 sidecar。

微信入站触发的运行是异步的：`messages.ingest` 后调用 `AgentService.acceptInbound` 入队，同一 `(accountId, conversationId)` 串行执行；不同会话可并行。入站与手动运行记录可用 `/api/agent/runs`、`/api/agent/sessions`、`/api/agent/runs/:id` 查看；控制台已移除聊天/Agent 页签与 Agent 详情/工具区域，统一消息页只展示单一时间线；会话自动回复在「回复管理」表格中按会话控制，Agent 设置页以单栏摘要和 beUI 二开组件集中管理提示词、运行参数（随机性、步数、历史条数、最大输出 Token）与工具白名单，模型 ID/思考强度/API 服务统一交由 API Key 页；回复管理页不再提供顶部全局开关。进程重启时，仍为 `queued/running` 的记录会被标记为失败（`进程重启，运行中断`）。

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
| `wx_send_message` | 经 `outbox.enqueue` 向指定会话发送文本（用于主动通知/跨会话发送；最终回答会自动回复当前会话，勿重复发送）；可选 `reply_to_message_id`（引用）、`mentions`（群成员 ID 数组）与 `mention_all` |
| `wx_list_conversations` | 查看最近会话与最后一条消息（limit 1–50） |
| `wx_get_messages` | 读取当前或指定会话的最近消息，可按关键词过滤（limit 1–100）；返回 `message_id` |
| `wx_social_capabilities` | 读取当前账号社交扩展能力与事件清单（只读） |
| `wx_contacts` | 联系人 `action`: `list/find/get/search/lookup/refresh/sync/set/remove`；写动作落审计；`search` 结果含 opaque `recipientRef` 供好友申请 |
| `wx_contact_labels` | 联系人标签 `list/refresh/create/rename/delete` |
| `wx_friend_requests` | 好友申请 `list/get/send/accept/reject/cancel/ignore`；`accept` 需 `expectedVersion` 并可设隐私；`reject` 通过自有原生内核 verifyuser opcode 4 提交真实拒绝并返回 `remoteRejected/remoteApplied`（旧内核缺失能力时明确回退本地删除、`localOnly:true`）；`cancel`/`ignore` 仅本地清理 |
| `wx_moments` | 朋友圈 `list/get/status/read/article/media/download/notices/notices-read/like/unlike/comment/uncomment/post/delete/pin/unpin`；`post/comment` 幂等，`uncertain/unknown` 不盲重试；发帖媒体路径限定 Agent workspace；`article` 仅读取 mp.weixin.qq.com 公众号文章，普通分享链接应直接返回原 URL |
| `wx_groups` | 群组 `list/find/lookup/get/refresh/sync/create/rename/remark/my-name/leave/join-approval/announce/clear-announcement/admins-add/admins-remove/members-add/members-remove/members-list/members-get/pins-list/pins-add/pins-remove/qr-code/save-to-contacts/remove-from-contacts` |
| `wx_get_media` | 把非文本消息（图片/表情包/文件/语音/视频）的附件保存到工作目录 `inbox/<message_id>.<ext>`，返回 `saved_path`（相对工作目录，可再交给 `wx_send_image`/`wx_send_file`）；优先复用项目本地归档 `media_path`（消息被微信撤回后仍可用），没有归档时才经 sidecar 下载；需传入 `wx_get_messages` 返回的 `message_id`，大小受 `WX_BRIDGE_MEDIA_MAX_BYTES` 限制 |
| `wx_get_user_profile` | 读取当前发送者的画像、标签、备注与记忆（只能读取当前发送者） |
| `wx_remember` | 为当前发送者保存记忆（可选 key，同 key 更新） |
| `wx_update_profile` | 更新当前发送者的 `note` / `tags` / `profile` |
| `wx_send_image` | 从 Agent 工作目录向外发送图片（`image_path`；`conversation_id` 默认当前会话；`caption` 会作为独立受治理文本消息入队）；支持 jpg/jpeg/png/gif/webp，不超过媒体大小上限 |
| `wx_send_file` | 从 Agent 工作目录向外发送文件附件（`file_path`；`caption` 独立入队）；可执行/脚本扩展名会被拒绝 |
| `wx_send_voice` | 发送语音（`voice_path`；`caption` 独立入队）；支持 silk/amr/mp3/wav/m4a/ogg |
| `wx_send_video` | 发送视频（`video_path`；`caption` 独立入队）；仅 mp4 |
| `wx_list_stickers` | 只读列已保存表情（稳定 `sticker_id`、可选 caption/pack） |
| `wx_send_sticker` | 按 `sticker_id` 发送表情包；`outbox.kind=sticker`，可选 caption 独立入队；默认当前会话 |
| `wx_reply_message` | 引用指定 `message_id` 回复；文本经 outbox/Governor |
| `wx_get_chat_info` | 读取 sidecar 会话信息（显示名、未读数、静音/置顶状态） |
| `wx_set_chat_state` | 变更会话状态：read/unread/mute/unmute/pin/unpin |
| `wx_get_group_members` | 读取群成员（id、显示名、昵称、@名称） |
| `wx_recall_message` | 撤回当前账号已发出的消息（按核心 message_id 定位） |

所有发送（最终回答、`wx_send_message`/`wx_reply_message`、`wx_send_sticker` 以及 `wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video`）都只调用 `OutboxService.enqueue(source="api")`，不会绕过 `SendScheduler` / `SendGovernor`。outbox 的 `meta_json.agent` 记录 `runId / sessionId / replyToMessageId` 等上下文，便于审计。若账号暂停、停用、内容超长或媒体校验失败导致入队失败，运行记录仍为 completed，但 `delivery_error` 保存原因，不会重试直发。

默认工具集（`WX_BRIDGE_AGENT_TOOLS` 为空，共 32 个；`all` 加上 `bash` 后共 33 个）：

```text
read, write, edit, apply_patch, glob, grep, web_fetch,
wx_send_message, wx_list_conversations, wx_get_messages, wx_get_media,
wx_get_user_profile, wx_remember, wx_update_profile,
wx_send_image, wx_send_file, wx_send_voice, wx_send_video,
wx_list_stickers, wx_send_sticker, wx_reply_message, wx_get_chat_info,
wx_set_chat_state, wx_get_group_members, wx_recall_message,
wx_social_capabilities, wx_contacts, wx_contact_labels, wx_friend_requests,
wx_moments, wx_groups, wx_native_protocol
```

**工具描述规范（2026-12-27）**：全部 33 个工具及其参数 `description` 统一为简短英文用途说明（顶层 ≤500 字符），不出现 `SendGovernor` / `outbox` / `wx-bridge` / `sidecar` / `opaque` / `outcomeUnknown` 等内部实现术语，也不写「5 分钟内最多 N 条」这类短窗口配额；全部发送工具以 `Queue` 开头说明只负责入队、自动排队、不要重复调用；默认系统提示同步精简为最终回答自动发当前会话、主动外发只排队不重发、群聊遵守 @、仅操作工作目录文件。`server/test/agent-tool-descriptions.test.ts` 对全部工具与参数描述做非空、长度、术语、发送工具前缀校验。

`bash` 需要显式开启：

```bash
WX_BRIDGE_AGENT_TOOLS='all' \
  npm start
# 或显式列出包含 bash 的完整工具列表
```

### 文本格式、分段与媒体外发

**文本格式**：Agent 最终回复在入库/入队前经过 `formatWechatMarkdown`：去掉代码围栏、行内代码、加粗/斜体/删除线、标题和引用前缀，把链接转为 `文本（URL）`、列表转为 `• `、简单表格去掉竖线，代码内容保留，避免把原始 Markdown 符号发到微信。

**长文本分段**：发送前按账号有效策略的 `content.maxChars`（默认 1800）切分，优先在段落/换行/句末/空格断开，不拆开 emoji 代理对；默认最多 4 段，超出部分在最后一段附 `…（内容较长，已截断）`。每段独立入队，outbox `meta.format = {"part":1,"parts":N,"source":"agent-text"}`，通过按序号递减的优先级保持顺序，仍受 Governor 的会话间隔/配额约束。`wx_send_message` 同样走格式化与分段。

**媒体/表情外发与角色**：图片/文件/语音/视频经 `OutboxService.enqueue({kind:"image"|"file"|"voice"|"video", mediaPath, content:caption})`；表情包经 `outbox.enqueue({kind:"sticker", content:caption})` 且必须在 `meta.sticker.id` 提供稳定 ID（`meta.sticker.pack` 可选），不携带 mediaPath，同样经过入队校验、Governor 与 outbox。 进入统一治理（图片/文件由 Agent 工具、CLI、API 与 OneBot 使用；语音/视频由 OneBot record/video 段使用）：

- 只允许 Agent 工作目录或 `WX_BRIDGE_MEDIA_DIR` 内存在的普通文件（realpath 后校验，拒绝路径穿越与 symlink 越界）；
- 大小必须为 1..`WX_BRIDGE_MEDIA_MAX_BYTES`；图片仅 jpg/jpeg/png/gif/webp 且校验文件头魔数（伪装成图片的文本会被拒绝）；文件拒绝 `.exe/.bat/.cmd/.msi/.ps1/.sh/.js/.py/.app/.dmg/.apk/.jar` 等可执行/脚本扩展名，并拦截 MZ/ELF/Mach-O 二进制与 `#!` 脚本签名；语音仅 silk/amr/mp3/wav/m4a/ogg；视频仅 mp4；
- `sha256` 写入 outbox `meta.media` 供审计与媒体元数据记录；同一内容或媒体可再次排队，不再做重复/群发硬拦截；
- 媒体项 `content` 保存占位文本（如 `[图片] 文件名`），供 outbox/messages 展示与侧车协议参数；**提供 caption 时，caption 会作为独立文本消息由 `OutboxService.enqueue` 同时入队**（优先级比媒体低 1，独立经过入队校验与 Governor 限流），其 ID 写入媒体项 `meta.captionOutboxId`；caption 入队失败时撤销刚入队的媒体项并返回错误；媒体行 `meta.caption` 保留原说明；
- 媒体和文本共用账号/会话额度、免打扰、风控熔断；带 `humanDelay` 的媒体在文本打字延迟外再加 1.5 秒（图片）/ 3 秒（文件、语音）/ 4 秒（视频）；
- sidecar 通过 `POST /messages` 收到 `kind=image|file|voice|video` 与 `mediaPath`（表情包为 `kind=sticker` + `stickerId`，走 `wx stickers send --to <thread> <id>`）（表情包为 `kind=sticker` + `stickerId`，走 `wx stickers send --to <thread> <id>`）（表情包为 `kind=sticker` + `stickerId`，走 `wx stickers send --to <thread> <id>`），调用 wx-bridge 原生内核 `wx messages send <thread> --image <path>` / `--file <path>` / `--voice <path>` / `--video <path>`（带幂等键）；媒体请求超时放宽到 45 秒。caption 由独立的文本 outbox 项投递，不随媒体请求发送。调度器在 `MessageService.recordOutbound` 时检查 outbox `meta.agent`：Agent 运行产生的最终回答与主动工具外发在本地 `messages.role` 写入 `agent`（人工发送/CLI/规则为 `user`）；消息页用同一个时间线展示真实消息与 Agent 消息，并用 Agent 标签区分。迁移 v13 为既有消息回填 `role=agent`（依据历史 outbox `meta.agent`），并新增 `meta_json` 保存引用块、文件元数据、聊天记录预览等结构化信息。

CLI 发送本地媒体：

```bash
npm run cli -- send wxid_friend --image ./photo.png --text "图片说明"
npm run cli -- send wxid_friend --file ./report.pdf
npm run cli -- send wxid_friend --voice ./voice.silk --text "语音说明"
npm run cli -- send wxid_friend --video ./clip.mp4
```

CLI 会把本地文件复制到 `<coreDataDir>/media/`（0600）再交给核心校验；Agent 的 `wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video` 只能读取自己的 Agent 工作目录。远程 API 调用方（没有服务端本地路径访问权）可以先调用管理 API `POST /api/media`，请求体 `{fileName, kind: "image"|"file"|"voice"|"video", contentBase64}`（支持 `data:...;base64,` 前缀），返回 `{media: {mediaPath, name, size, sha256}}`，再用返回的 `mediaPath` 调用 `/api/messages/send` 或 `/api/v1/messages`。上传写入 `<mediaDir>/uploads/`（0600），同样受扩展名/大小校验；控制台发送队列页的“发送图片/文件/语音/视频”弹窗即使用该上传流程。队列中的图片/视频/语音可用管理端 `GET /api/outbox/:id/media` 内联预览（按 outbox 记录读取并重新校验目录/格式/大小，不暴露任意路径读取；视频与语音支持 HTTP Range，图片缓存 60 秒）；文件附件仍走 `GET /api/outbox/:id/file` 下载，表情包通过 `GET /api/stickers/:id/preview?accountId=` 预览。控制台发送详情与消息页默认格式一致：文本替换微信 emoji，图片/表情/视频/语音/文件分别按富媒体/文件卡展示；发送队列内容列也按格式直接显示图片缩略图、表情缩略图、文件图标+真实文件名、视频/语音媒体图标和自定义说明，不再显示 `[图片] 文件名` / `[表情]` 等占位文本。

**入站媒体自动处理**：入站附件由核心 `MediaArchiveService` 在消息入库后经 sidecar `POST /media`（`{conversationId, messageId, maxBytes}` → `{media:{contentBase64, contentType, size, sha256, filename}}`）立即归档到项目数据目录 `media/inbound/`，并写入 `messages.media_path` 与 `meta.archive`（文件合并 `meta.file`）；Agent/工具/媒体路由优先读取本地归档，缺失时才按需调用 `/media` 并补存。收到非自身入站文本或图片/文件/语音/视频时，`AgentService.acceptInbound` 会在该会话允许自动回复时自动接受（优先单会话覆盖，其次全局默认；群聊无需 @），运行时经 `SidecarAdapter.fetchMedia` 下载附件：图片构造成 `[{type:"text",text:"正文或[图片]"},{type:"image_url",image_url:{url:"data:image/...;base64,..."}}]` 直接发给已配置的 OpenAI-compatible 多模态模型（**不需要单独的视觉模型配置或 OCR 开关**）；文件/语音/视频保存到 `<workspace>/inbox/<message_id>.<ext>`（0600），并把 `saved_path`、文件名、类型、大小写入用户消息文本供模型调用工具处理。当前轮附件下载失败会使运行失败；管理端 `POST /api/agent/chat` 的 `imageMessageIds`（最多 4 个图片消息 ID）复用图片下载路径。会话历史只保存文字占位/附件路径说明，同时在 `agent_runs.attachment_message_ids` 持久化附件消息 ID；同一会话后续纯文本追问会自动重放最近最多 4 张历史图片（v10 迁移新增字段；v11 迁移清理历史自身回声重复）。`wx_get_media` 仍可手动把非文本附件写入 inbox 供转发/保存（复用本地归档）；`wx_get_messages` 返回 `message_id`。管理端 `GET /api/messages/:id/media` 对出站图片与入站归档均按 `messages.media_path` 校验后返回；无本地副本的旧入站媒体才走 `/media` 并补存，已撤回且未归档的历史附件无法恢复。

**已补齐的媒体能力**：文本/图片/文件/语音/视频入站均会自动触发 Agent；图片以多模态 `image_url` 发送，其他附件自动保存 inbox；多轮纯文本追问自动重放最近 4 张历史图片；OneBot 外向支持图文混排、多图、file、record（voice）、video 段以及经 SSRF 防护的公网 `http(s)` 媒体 URL；媒体 caption 作为独立文本消息经 outbox/Governor 发送；语音/视频外发覆盖 CLI、管理 API、控制台上传、Agent `wx_send_voice`/`wx_send_video`、OneBot 与 outbox `voice`/`video` 类型（sidecar `--voice`/`--video`）。

**仍不支持**：OneBot 入站不提供附件下载；OneBot 远程媒体 URL 仅允许公网 http(s)（逐跳校验 DNS/内网/重定向，默认 15 秒超时与 `WX_BRIDGE_MEDIA_MAX_BYTES` 上限）。

## 6. Provider 与测试

- `openai`：请求 `POST <baseUrl>/chat/completions`，`Authorization: Bearer <WX_BRIDGE_AGENT_API_KEY>`，传 `model`、`messages`、`tools`、`tool_choice: auto`、`stream: false`；`messages` 中的用户 `content` 可为字符串或 `text`/`image_url` 内容块数组；解析 `choices[0].message.content/tool_calls`。`WX_BRIDGE_AGENT_HEADERS` 会附加自定义请求头，并替换 `{sessionId}` / `{requestId}` 占位符。
- `mock`：本地确定性实现，普通文本返回 `收到：<text>`，含图片内容块时返回 `收到：[图片] <text>`，`CALL <tool> <json>` 触发一次工具调用，工具结果回传后返回 `工具结果：<content>`；不需要 API Key，仅用于自动化/离线演示。

```bash
WX_BRIDGE_AGENT_ENABLED=1 WX_BRIDGE_AGENT_PROVIDER=mock WX_BRIDGE_ENABLE_DEV_ROUTES=1 npm run dev
```

自动化测试覆盖：表情包入站/预览/列表/外发（sticker kind、v12→v17 迁移（含会话回复策略与新会话默认关闭触发器））、引用回复/文件/聊天记录元数据与文件下载缓存、Agent role 标记、引用/提及、会话状态、群成员、撤回及对应工具；工具 schema/路径安全/文件/apply_patch/bash/web_fetch、mock provider 端到端（入站→工具→outbox→持久化）、wx_* 工具、wx_send_image/wx_send_file/wx_send_voice/wx_send_video/wx_get_media、OpenAI-compatible HTTP 请求形状与两步工具回传、5xx 自动重试、命令优先于 Agent、Agent 优先于规则、群聊无 @ 默认接入、全局默认自动回复（默认开启/关闭后跟随全局的 Agent 与规则都不回复/手动控制台对话不受影响）、按会话回复策略（单会话开启/关闭/跟随全局、优先级、批量设置、Agent 不可用时规则回退、账号删除级联）、自然小时概览序列（v14 迁移）、白名单；媒体测试覆盖路径越界、扩展名/大小/魔数、哈希去重与群发拦截、caption 独立文本入队与失败回滚、mock/sidecar 发送、wx_get_media 经假 sidecar 下载并再发送、Agent 文本格式化/分段；多模态测试覆盖入站图片/文件自动触发、sidecar `/media` 下载、`image_url` 请求体、非图片附件保存 inbox、多轮历史图片重放、`WX_BRIDGE_AGENT_HEADERS` 占位符替换与 `imageMessageIds`；远程媒体测试覆盖 SSRF 拦截、重定向、大小上限与成功下载。LLM 请求遇到网络错误、429 或 5xx 时默认重试 `WX_BRIDGE_AGENT_MAX_RETRIES=2` 次（200ms、400ms 退避），400/401/403 等参数或认证错误不重试。**真实链路已用 OpenCode Go 多模态模型 `deepseek-v4.1-flash` 实测文本问答、图片识别与多轮纯文本追问（绿色图片在无新附件的追问中被重放并回答“绿色”，经 outbox 投递到文件传输助手）；真实凭证未写入仓库。另已用 CLI/API 实测图片、文件、媒体 caption 发送**。另一真实微信账号入站触发 Agent 的真实设备验证仍需测试账号参与。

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

- OneBot 入站不提供附件下载；远程媒体 URL 仅允许公网 http(s)，内网/本机/保留地址与重定向到这些地址会被 SSRF 防护拒绝；
- 工具串行执行，无并行工具调用、无子 Agent、无流式输出；
- 无审批/交互式确认机制，也没有按会话的权限分级；`bash` 属于高风险工具，默认关闭；
- 只有 `WX_BRIDGE_AGENT_ALLOWED_WXIDS` 发送者白名单；未实现群白名单/按用户工具权限；
- 无 `web_search`、浏览器、文档/Office 工具；
- 模型上下文只保留最近 `HISTORY_LIMIT` 条消息，并最多重放最近 4 张历史图片；没有自动摘要压缩；
- 会话 `reset` 会级联删除消息与运行记录，不能恢复；
- 管理 API 的 `chat` 同步等待运行结束，长时间工具调用可能占用请求时间；微信入站路径为异步队列。
