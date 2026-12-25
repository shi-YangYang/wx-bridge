# wx-bridge · 微信桥

[English](README.md) | 简体中文

<p align="center">
  <img src="docs/assets/banner.svg" alt="wx-bridge 微信桥 — 自托管的个人微信机器人桥" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Proprietary-0c6f52.svg" alt="License: wx-bridge 自有许可"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%E2%89%A524-0c6f52.svg" alt="Node.js >= 24"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/version-0.1.0-0c6f52.svg" alt="Version 0.1.0"></a>
</p>

wx-bridge（微信桥）是一个自托管的个人微信机器人桥接服务。它把微信消息传输与机器人业务逻辑解耦，让自动回复、受治理的外发、Bot API、Webhook、用户画像/记忆与内置命令运行在个人账号上，同时不把核心绑定到某一种传输方式。

- **核心（`server/`）** — Node.js 24 + TypeScript + Fastify 5，使用内置 `node:sqlite`；负责账号、联系人、消息、规则、用户画像/记忆、命令、服务端 Agent 运行时、发送队列、发送治理、风控事件、Bot 令牌与 Webhook。
- **管理控制台（`web/`）** — React 19 + Ant Design，一级菜单为概览、消息、发送队列；「设置」二级菜单收录账号、Agent 设置、回复管理与风控中心。消息页是单一的仿微信时间线：真实消息、Agent 回复（本地 SQLite 标记 `role=agent`）与排队中的发送一起显示，支持引用回复块、文件下载卡片、合并转发聊天记录卡片、图片/视频/表情包内联展示和输入框表情包选择器，并支持上传图片/文件，经 `/api/media` → `/api/messages/send` → outbox 发送且保留原始展示文件名，静默时段等治理决策会在待发消息中显示，不再拆分「聊天 / Agent」页签；微信文本表情短码（如 `[得意]`、`[旺柴]`）渲染为内联彩色 emoji，系统通知（type 10000/10002，好友添加/撤回等）与历史非文本通知以居中提示或原文展示，不再只显示 `[其他消息]`。页头唯一操作进入独立的 Agent 设置页（`/agent-settings`，也可从「设置」进入），集中放全局默认自动回复开关、自定义系统提示词、temperature、最大工具步数与历史条数；原运行记录与工具目录区域已删除。独立的回复管理页（`/reply-settings`，同样在「设置」中）用可搜索表格列出会话，支持每个群聊/好友的「跟随全局 / 开启 / 关闭」、当前是否回复，以及一键全部开启、全部关闭、全部跟随全局。概览顶部四个卡片不再显示小字副文案，24 小时消息节奏图改为按本地自然整点分桶的收到/发出并列柱状图，带清晰坐标、总计说明和逐小时悬浮提示。右侧内容区按原生应用外壳组织，不再有页内大标题和说明文案：56px 顶栏左侧显示紧凑的路由层级（如「工作台 / 概览」「设置 / 回复管理」）与账号切换，右侧通过 portal 承载当前页面主操作/上下文标签（如发送媒体、调整限额、Agent 设置等）以及连接状态与刷新；内容从画布顶部直接开始。右侧内容区本身就是画布，不再有任何外层卡片容器：概览与风控中心从细线托起的状态指标带开始，图表、额度、最近消息与风控事件之间只用内部分隔线；Agent 设置的各分区直接落在画布上，左侧为粘性信息/锚点栏；回复管理、发送队列与消息的控件、表格和聊天工作区也直接铺在画布上；账号条目改为细线分隔的平铺行。仅输入框、消息气泡、菜单等交互控件保留白色填充；颜色只服务于状态与语义。发送队列页签对单次加载的账号队列做本地筛选，切换时不重新请求、不闪现加载态。本机 CLI 模式下添加账号只需填写名称；核心为每个账号分配独立的 wx alias、端口与 sidecar，并在弹窗中运行扫码登录流程，界面不要求填写 sidecar 地址或密钥。入站/出站视频使用仿微信自定义播放器（不显示原生 HTML 控件）并支持 HTTP Range 播放。
- **CLI（`cli/`）** — `wx-bridge` 终端入口，负责保存登录、本地服务启停、发送、消息、用户、规则与日志，通过核心管理 API 工作。
- **OneBot v11 网关** — 标准 OneBot v11 HTTP API + 正向/反向 WebSocket，数字 QQ 号/群号映射、标准消息事件与受治理的发送动作（支持 text/at/reply、图文混排、多图、file、record→voice、video；base64/data URL/允许目录内本地路径/SSRF 防护的公网 http(s) URL），可接入 NoneBot、Koishi 或自建机器人框架。
- **Sidecar（`sidecars/`）** — 微信传输适配器。`sidecars/agent_wechat/` 是仅用 Python 标准库实现的 sidecar，对接固定版本、MIT 开源的 Agent WeChat `wx` v4.15.0 原生协议 daemon；核心通过 Sidecar Protocol v1（HTTP + SSE）与它通信，核心自身不实现任何微信协议；适配器已将 type 10000/10002 系统通知（含撤回 replacementText 回退）映射为 `kind=system`。
- **脚本（`scripts/`）** — 演示环境与 Sidecar Protocol 冒烟脚本。

> **使用前须知**：当前为 v0.1.0。自动化测试覆盖核心（94 项）、CLI（13 项）与原生 sidecar（18 项）。2026-12-25 已在 macOS arm64 上验证原生 Agent WeChat 链路：扫码登录、账号上线、经 outbox → Governor → sidecar → 微信的受治理主动发送、回声入库、真实私聊入站触发自动回复、CLI 发送、CLI `down → up` 无需重新扫码，真实核心上的 OneBot v11 只读 HTTP/WebSocket 调用（`get_version_info`、`get_login_info`、`get_status`、列表查询、lifecycle/heartbeat），CLI 向文件传输助手真实发送图片/文件，媒体 caption 作为独立文本经队列发送，真实 OpenCode Go 多模态 Agent 调用（`deepseek-v4.1-flash`，文本、图片与多轮追问均成功：第二轮纯文本追问时自动重放此前绿色图片并回答“绿色”，投递到文件传输助手），真实公网远程媒体下载（SSRF 防护，PNG），以及真实核心 `/api/agent/tools` 状态（注册 18 个工具）。**尚未在真实微信账号验证**：群聊 @ 提及/命令触发、离线/重连/风控熔断/会话失效演练、聊天内斜杠命令（仅自动化覆盖）、OneBot 动作触发的真实联系人外发，以及另一真实微信账号入站消息触发 Agent 回复。真实 LLM 凭证仅从本机用户配置读取用于实测，未写入仓库。完整状态、步骤与记录模板见 [docs/real-device-test.md](docs/real-device-test.md)。防封策略是经验规则，**不保证账号不被限制或封禁**，详见 [docs/anti-ban.md](docs/anti-ban.md)。

## 功能

- **表情包与扩展协议**：入站消息 type 47 映射为 `sticker`（`[表情]` 占位），经 `/api/messages/:id/media` 按需下载并以图片/GIF 或 MP4 回退内联展示；已保存表情通过 `/api/stickers` 列表、`/api/stickers/:id/preview` PNG 预览、`/api/stickers/send` 以 `kind=sticker` 进入 outbox/Governor 发送；对应 Agent 工具 `wx_list_stickers` / `wx_send_sticker`。文本发送支持引用回复与 @成员；入站 type 49 的引用回复（appMessageType 57）转为带 `meta.quote` 的文本，文件（6）转为可下载文件卡片，合并聊天记录（19）转为 `chat_history` 卡片（`meta.chatHistory` 保存标题与条目预览）；历史误标文件兼容为文本、历史未知附件自动尝试表情包预览；type 10000/10002 系统通知转为 `system` 并居中展示，历史 `other` 通知显示原文或系统提示；微信表情短码渲染为内联彩色 emoji。会话信息/状态、群成员与消息撤回提供 `/api/chats/*`、`/api/groups/members`、`/api/messages/recall` 接口及对应 Agent 工具。
- **Agent 设置与回复策略**：`GET/PUT /api/agent/settings` 持久化自定义系统提示词、temperature、最大工具步数、历史条数与全局默认自动回复（`agent.auto_reply`，默认开启；管理端手动 Agent 对话 `deliver=false` 仍可用）。`GET /api/agent/conversation-replies?accountId=` 列出会话的 `mode`（`inherit`/`on`/`off`）与生效状态；`PUT /api/agent/conversation-replies {accountId, conversationId, mode}` 更新单个会话，`PUT /api/agent/conversation-replies/bulk {accountId, mode}` 批量更新全部会话。覆盖策略保存在 `agent_reply_overrides`（v14 迁移），对 Agent 回复与旧规则兜底都优先于全局默认；内置命令不受影响。`agent.system_prompt` 自定义基础系统提示词（留空回退 `WX_BRIDGE_AGENT_SYSTEM_PROMPT` 或内置提示词，程序仍附加当前上下文、工具说明与安全边界）；`agent.temperature`（0–2，默认 0.7）随 OpenAI-compatible 请求发送；`agent.max_steps`（1–12，默认取 `WX_BRIDGE_AGENT_MAX_STEPS` 6）限制工具循环步数；`agent.history_limit`（2–200，默认取 `WX_BRIDGE_AGENT_HISTORY_LIMIT` 30）限制重放的历史条数。`GET/PUT /api/agent/settings` 读取或更新任意子集，修改在下一次 Agent 运行时生效。
- **自动回复规则（兼容 API/CLI）**：完全匹配、包含、前缀、正则、任意消息；按优先级回退；冷却、每日上限、每会话一次；模板变量 `{{nickname}}`、`{{account}}`、`{{time}}`。控制台规则页已移除；Agent 可用时由 Agent 接管所有聊天，规则仅在 Agent 不可用时兜底。
- **自有 SQLite 用户目录**：核心数据库维护以 `(account_id, wxid)` 为主键的 `users` 表（昵称只是可变显示缓存），由消息触发器自动维护。
- **用户画像与记忆**：按 `(account_id, wxid)` 保存每位用户的 `note`/`tags`/`profile` 与 `user_memories`，按账号与用户隔离；可通过 CLI/管理 API 管理。
- **内置命令系统**：`/help`、`/whoami`、`/profile`、`/bio`、`/remember`、`/memories`、`/forget`；命令优先于规则，回复仍走 outbox/Governor；群聊命令需 @；隐私数据命令仅限私聊。
- **服务端 Agent（bot = agent）**：核心内置 `AgentService`，按会话运行 LLM 工具循环并持久化会话/运行记录；支持 OpenAI-compatible/DeepSeek Chat Completions 与确定性 mock provider。默认工具 25 个（开启 `bash` 后 26 个），覆盖 DSH 风格文件工具与 wx-bridge 消息、表情包、引用回复、会话状态、群成员、撤回、媒体与用户画像工具。全局默认自动回复开启：未单独设置的私聊/群聊无需 @ 即由 Agent 接管；Agent 设置页提供全局默认与提示词/模型参数，回复管理页用表格单独控制会话并可批量开关。单会话覆盖优先于全局默认（开启总是回复、关闭总是不回复）；全局默认关闭后，跟随全局的会话由 Agent 与旧规则都不再自动回复。Agent 入站接受文本、合并聊天记录摘要及图片/文件/语音/视频/表情包；图片经 sidecar `/media` 下载后以 `image_url` 传入模型，其他附件保存到 `inbox/`，后续纯文本追问会自动重放最近图片附件。Agent 发起的外发消息在本地 SQLite 标记 `role=agent` 并在统一消息时间线显示 Agent 标记；所有外发仍经过 outbox/Governor。`WX_BRIDGE_AGENT_HEADERS` 可为兼容网关附加自定义请求头。
- **微信友好文本与外发媒体**：Agent 回复会把 Markdown 转成纯文本微信排版，并按 `content.maxChars` 拆成有序分段；媒体 caption 作为独立受治理文本消息入队；图片/文件/语音/视频走同一条 outbox → Governor 路径，校验目录/大小/扩展名、图片魔数/可执行文件签名，增加媒体拟人延迟，按文件哈希做重复与群发拦截。CLI（`send --image/--file/--voice/--video`）、API（`POST /api/media` + `/api/messages/send`）和控制台发送队列页可上传并入队四类媒体，队列图片通过 `/api/outbox/:id/media` 预览（文件通过 `/api/outbox/:id/file` 下载）；入站图片可由 `/api/messages/:id/media` 按需预览，或由 Agent 入站运行自动下载；非图片入站附件自动保存到 Agent `inbox/`。静态守卫还会识别同一链接改文案/大小写跨会话群发；sidecar 重试复用同一 outbox ID 作为 wx 幂等键。
- **发送治理**：所有外发都经过 outbox → Governor；频率限额、会话间隔与回复窗口、拟人打字延迟、免打扰时段、新号养号爬坡、重复与跨会话群发拦截、风控熔断（1h → 4h → 16h → 24h）及随时暂停。
- **Bot 接入**：`/api/v1` Bot API（Bearer 令牌、幂等键）+ `message.inbound` / `risk.triggered` Webhook（HMAC-SHA256 签名、退避重试、持久化投递记录）。
- **OneBot v11 兼容**：HTTP API、正向 WebSocket 与反向 WebSocket；标准 `message.private` / `message.group` 事件、lifecycle/heartbeat、`send_private_msg` / `send_group_msg` / `send_msg` 及标准查询动作；持久化 wxid/群 ↔ 数字 OneBot ID 映射；外发消息段支持 text/at/reply/image/file/record/video、图文混排与多图、本地/base64/data 与经 SSRF 防护的公网远程媒体 URL，各段按顺序分别入队并经过 outbox/Governor。
- **两种界面**：中文网页管理控制台与终端 CLI。
- **可审计**：每条外发都有状态与原因；消息、规则、队列、风控事件、Webhook 投递与用户数据均保存在本地 SQLite。

## 架构与约束

```text
CLI (cli/) / 控制台 (web/) / Bot API / OneBot v11 / Agent API
                     │
                     ▼
            Fastify 核心 (server/)
                     │
   MessageService ──▶ RuleService / CommandService / AgentService
                     │        OneBot v11 网关（HTTP / WS）   AgentService ─▶ LLM provider + tools
                     │
                     ▼
             OutboxService.enqueue
                     │
       SendScheduler ─▶ SendGovernor (policy)
                     │
                     ▼
          Adapter.send ─▶ Sidecar Protocol v1
                     │
   sidecars/agent_wechat ─▶ Agent WeChat wx daemon ─▶ 微信
```

- **发送路径唯一**：规则回复、命令回复、Agent 最终回复、Agent `wx_send_message`/`wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video` 工具外发、CLI/API/Bot API/控制台发送（含图片/文件/语音/视频与独立排队的 caption）都必须经过 `outbox → SendScheduler → SendGovernor → adapter`；适配器或路由不得直接发送。
- **边界清晰**：适配器只负责传输；业务状态变更、限流判定与写入分别归属领域服务、`SendGovernor` 与 SQLite 仓储；路由只做输入校验并调用服务。
- **正式控制台**：网页界面不包含演示/模拟面板；模拟适配器是受服务端开关控制的开发选项（`WX_BRIDGE_ENABLE_MOCK=1`，开发环境默认开启）；`npm run demo` 使用临时数据目录与模拟账号，不连接微信。
- **密钥与证据**：不得把真实 `ADMIN_TOKEN`、Bot 令牌、Webhook 密钥、sidecar API Key、数据库文件或聊天记录写入仓库/日志/文档。测试与文档必须如实区分「已执行」与「未执行（环境限制）」；真实设备记录保存在 [docs/real-device-test.md](docs/real-device-test.md)。

## 快速开始

需要 Node.js ≥ 24 与 npm（workspaces）。原生 Agent WeChat 路径目前已在 macOS arm64 验证。

### 核心 + 管理控制台

```bash
npm install
npm run dev          # 核心 :8787 + Vite 控制台 :5173
```

生产模式：

```bash
npm install
npm run build
npm start            # http://127.0.0.1:8787 ；同时托管 web/dist；Web 管理密码默认 1234（API 令牌在 data/admin-token.txt）
```

### 演示环境

```bash
npm install
npm run build
npm run demo         # 临时数据目录（默认 .demo-data/），创建模拟账号并自动模拟入站消息
```

演示模式会打印控制台地址与管理令牌；按 Ctrl+C 结束。它只使用本地模拟适配器，不会连接微信。

### CLI + 真实微信

```bash
npm install
npm run build
bash scripts/install-agent-wechat.sh   # 仅首次：固定版本 Agent WeChat wx v4.15.0，校验 SHA-256
npm run cli -- login                   # 首次扫码登录，设备信任会保存
npm run cli -- status                  # 核心 + Agent WeChat + sidecar + 账号是否在线
npm run cli -- down && npm run cli -- up   # 后续重启自动复用已保存登录态
```

CLI 配置、密钥、Agent WeChat 登录数据与运行状态分别位于 XDG 私有目录 `~/.config/wx-bridge`、`~/.local/share/wx-bridge` 与 `~/.local/state/wx-bridge`。完整命令（`login`、`up`、`down`、`status`、`send`、`messages`、`chats`、`users`、`rules`、`logs`、`db`、`onebot`）见 [cli/README.md](cli/README.md)。可选网页控制台仍可通过 `npm start` 或 Docker 使用。

### OneBot v11

核心内置 OneBot v11 兼容网关：

```bash
npm run cli -- onebot --show-token   # 打印 HTTP/WS 地址与专用 access token
```

- HTTP API：`POST http://127.0.0.1:8789/onebot/v11/<action>`（也支持 `POST /send_private_msg` 等根路径别名）
- 正向 WebSocket：`ws://127.0.0.1:8789/onebot/v11/ws?access_token=<token>`
- 反向 WebSocket：设置 `WX_BRIDGE_ONEBOT_REVERSE_WS=ws://<框架地址>/onebot/v11/ws`
- Access Token：`Authorization: Bearer <token>` / `Authorization: Token <token>` / `X-Access-Token` / `?access_token=`

发送动作（`send_private_msg`、`send_group_msg`、`send_msg`）只入队并经过 Governor，不绕过 outbox；支持 text/at/reply/image/file/record/video 段、图文混排与多图（base64/data URL/允许媒体目录内的本地路径/逐跳 SSRF 校验的公网 http(s) URL；各段按顺序分别入队并经 Governor）；不支持群管理动作与 OneBot 入站附件下载。事件、ID 映射、支持的动作与限制见 [OneBot v11 接入指南](docs/onebot.md)。

### Agent 服务端（bot = agent）

Fastify 核心可以直接把 bot 作为带工具的服务端 Agent 运行：

```bash
export WX_BRIDGE_AGENT_API_KEY='<模型 API Key>'   # 设置 Key 后自动启用 Agent；默认 provider 指向 DeepSeek API
npm run build
npm start                                           # 或 npm run cli -- up（继承当前环境变量）
```

- 管理 API：`GET /api/agent/tools`、`GET/PUT /api/agent/settings`（`{autoReply?, systemPrompt?, temperature?, maxSteps?, historyLimit?}`）、`GET /api/agent/conversation-replies`、`PUT /api/agent/conversation-replies`、`PUT /api/agent/conversation-replies/bulk`、`POST /api/agent/chat`、`GET /api/agent/sessions`、`GET /api/agent/sessions/:id/messages`、`POST /api/agent/sessions/:id/reset`、`GET /api/agent/runs`、`GET /api/agent/runs/:id`
- 本机接入 API：`GET /api/onboarding`；`POST /api/onboarding/login`（`{accountId}`）；`GET /api/onboarding/login?accountId=`；`GET /api/onboarding/login/qr.png?accountId=`；`DELETE /api/onboarding/login?accountId=`
- 工具：参考 DSH 的 `read`/`write`/`edit`/`apply_patch`/`glob`/`grep`/`web_fetch`（以及需显式开启的 `bash`），以及 wx-bridge 工具 `wx_send_message`/`wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video`/`wx_list_conversations`/`wx_get_messages`/`wx_get_media`/`wx_get_user_profile`/`wx_remember`/`wx_update_profile`
- 环境变量：`WX_BRIDGE_AGENT_PROVIDER`（默认 `openai`，可设 `mock`）、`WX_BRIDGE_AGENT_MODEL`、`WX_BRIDGE_AGENT_BASE_URL`、`WX_BRIDGE_AGENT_TOOLS`（`all` 启用 `bash`）、`WX_BRIDGE_AGENT_ALLOWED_WXIDS`、`WX_BRIDGE_AGENT_WORKSPACE`
- 表情包/协议 API：`GET /api/stickers`、`GET /api/stickers/:id/preview`、`POST /api/stickers/send`、`GET /api/chats/info`、`POST /api/chats/action`、`GET /api/groups/members`、`POST /api/messages/recall`；`POST /api/messages/send` 支持可选 `replyToMessageId`、`mentions`、`mentionAll`
- 优先级：内置命令 → Agent（全局自动回复开启且 Agent 可用时，默认接管所有聊天且群聊无需 @）→ 兼容规则（仅在 Agent 不可用且自动回复开启时兜底）；关闭全局自动回复后两者都不再自动回复；最终回答与工具外发均经 outbox/Governor 入队

配置、API 形状、会话、工具与限制见 [Agent 服务端说明](docs/agent.md)。

### Docker

```bash
docker compose up -d --build
docker compose exec wx-bridge cat /data/admin-token.txt
# 打开 http://127.0.0.1:8787 ，输入管理密码登录（默认 1234）；API/CLI 使用管理令牌
```

Docker 只运行核心与管理控制台；原生 Agent WeChat daemon 与 CLI 运行在宿主机上，sidecar 连接方式（`host.docker.internal`）见[部署与运维](docs/deployment.md)。

### 真实设备验证

已执行/未执行状态、操作步骤与记录模板见 [docs/real-device-test.md](docs/real-device-test.md)。

## Bot API 示例

```bash
# 通过管理 API POST /api/tokens 创建 Bot API 令牌，明文只显示一次
curl -X POST http://127.0.0.1:8787/api/v1/messages \
  -H "Authorization: Bearer wxbr_<token>" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1001-reply" \
  -d '{"conversationId":"wxid_friend","text":"你的订单已发货"}'
```

消息不会同步直发，而是进入发送队列（返回 202 + outbox 记录），由 Governor 按额度、间隔与免打扰时段决定何时投递。被重复/群发守卫拦截返回 429；账号暂停或停用返回 409。

Webhook 请求头带 `X-WxBridge-Signature: sha256=HMAC_SHA256(secret, timestamp + "." + rawBody)`、`X-WxBridge-Timestamp` 与 `X-WxBridge-Event`。详细格式见[架构说明](docs/architecture.md)与 [Sidecar Protocol](docs/sidecar-protocol.md)。

## 文档

- [方案调研与选型](docs/research.md)：2026 年个人微信机器人生态现状与取舍
- [wx-bridge CLI](cli/README.md)：终端流程（保存登录、up/down、send、messages、users、rules、logs）
- [架构说明](docs/architecture.md)：组件、数据流、状态机、数据表、API 一览
- [OneBot v11 接入指南](docs/onebot.md)：HTTP/WebSocket 地址、事件、动作、ID 映射与框架接入
- [服务端 Agent 说明](docs/agent.md)：LLM provider、会话/运行、DSH 风格与 wx-bridge 工具、Agent API 与限制
- [防封与发送治理](docs/anti-ban.md)：策略数值、判定顺序、熔断、最佳实践与局限
- [Sidecar Protocol v1](docs/sidecar-protocol.md)：如何实现或接入自己的 sidecar
- [部署与运维](docs/deployment.md)：Docker、systemd、反向代理、备份、排障
- [真实设备测试手册](docs/real-device-test.md)：已执行/未执行检查、操作步骤与记录模板
- [Agent WeChat 原生协议 sidecar](sidecars/agent_wechat/README.md)：固定版本 MIT Rust 协议 daemon、安装/扫码登录与适配器说明

## 常用命令、开发与测试

项目常用命令：

```bash
npm install            # 安装 server / web 依赖（npm workspaces）
npm run dev            # 同时启动核心服务（:8787）与控制台（:5173）
npm run build          # 构建 web 与 server
npm start              # 生产模式启动，服务同时托管 web/dist
npm test               # 服务端测试（node:test + tsx）
npm run typecheck      # server 与 web 类型检查
npm run demo           # 使用临时数据目录启动带模拟账号的演示环境
```

附加检查与入口：

```bash
npm run cli -- help    # CLI 入口，见 cli/README.md
npm run test:cli       # CLI 测试（13 项）
npm run smoke:sidecar  # Sidecar Protocol 冒烟脚本
cd sidecars/agent_wechat && python3 -m unittest -v test_sidecar.py  # 原生 sidecar 单测（18 项）
```

当前自动化基线：服务端 94 项 + CLI 13 项 + sidecar 18 项测试，`npm run typecheck` 与 `npm run build` 通过。真实微信检查单独记录在 [docs/real-device-test.md](docs/real-device-test.md)；自动化覆盖不等同于真实设备验证。

默认开发分支为 `dev`，`main` 为主分支，远端为 `origin`。本地提交信息使用 `<type>: <中文说明>`，未授权不 push。

项目遵循 [AGENTS.md](AGENTS.md) 中的 SDD 治理结构（`constitution/`、`specs/`、`.ai/`）。当前 Spec 为 [`specs/spec-001-wx-bridge-core/`](specs/spec-001-wx-bridge-core/spec.md)；后续加入的 CLI、Agent WeChat 原生 sidecar、自有 SQLite 用户目录、用户画像/记忆与命令系统、OneBot v11 网关、服务端 Agent 记录在本 README、[cli/README.md](cli/README.md) 与 [docs/architecture.md](docs/architecture.md)。

## 贡献与安全

- 欢迎提交 Issue / PR 改进协议、规则引擎或新增 sidecar 实现。
- 请勿在 Issue、日志或提交中附带真实 Bot 令牌、Webhook 密钥、sidecar API Key、管理令牌、数据库文件或聊天记录。
- 这是非官方项目，与腾讯 / 微信无关；请遵守适用法律与平台规则，仅用于你本人有权管理的账号与场景。

## 许可证

[wx-bridge 自有许可协议](LICENSE) © 2026 小洋 / wx-bridge 项目。保留所有权利。

第三方组件仍适用其各自许可：由 [`scripts/install-agent-wechat.sh`](scripts/install-agent-wechat.sh)
下载的 Agent WeChat daemon 归其作者所有并采用 MIT 许可（见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）；
npm 依赖保留各自包内的许可文件。
