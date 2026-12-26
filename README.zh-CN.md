# wx-bridge

[English](README.md) | 简体中文

<p align="center">
  <img src="docs/assets/banner.svg" alt="wx-bridge — 自托管的个人微信机器人桥接服务" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Proprietary-0c6f52.svg" alt="License: wx-bridge Proprietary License"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%E2%89%A524-0c6f52.svg" alt="Node.js >= 24"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/version-0.1.0-0c6f52.svg" alt="Version 0.1.0"></a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="#核心能力">核心能力</a> · <a href="#架构与约束">架构</a> · <a href="#文档">文档</a> · <a href="docs/real-device-test.md">验证记录</a>
</p>

**wx-bridge** 是一个自托管的个人微信自动化桥接服务。它把微信传输留在轻量 sidecar 中，把自动回复、受治理的外发、服务端 Agent、Bot API / Webhook 与 OneBot v11 放在同一个可审计的 Node.js 核心后面。

> **当前状态 · v0.1.0**
>
> - 自动化测试：核心 99 项、CLI 13 项、原生 sidecar 21 项；`npm run typecheck` 与 `npm run build` 通过。
> - 已在 macOS arm64 的真实微信账号上验证：扫码上线、经 `outbox → Governor → sidecar` 的受治理外发、回声入库、真实私聊触发自动回复、CLI 发送与重启复用登录、OneBot v11 只读调用、图片/文件及多模态 Agent 追问。完整清单与步骤见 [docs/real-device-test.md](docs/real-device-test.md)。
> - 尚未在真实账号上验证：群聊 @ 提及/命令触发、离线/重连/熔断/会话失效演练、聊天内斜杠命令、OneBot 触发的真实联系人外发，以及另一真实账号的入站消息触发 Agent 回复；这些目前由自动化测试覆盖。
> - 防封策略是基于频率与行为节奏的经验规则，**不保证账号不被限制或封禁**；请阅读 [docs/anti-ban.md](docs/anti-ban.md)。

## 核心能力

- **所有外发只有一条路** — 规则、命令、Agent 回复与工具调用、CLI/API/控制台发送都经过 `outbox → SendScheduler → SendGovernor → sidecar`。频率限额、回复窗口与最小间隔、免打扰时段、养号爬坡、重复与跨会话群发拦截、风控熔断（1h → 4h → 16h → 24h）以及手动暂停，全部在发送前统一判定并留下可审计原因。
- **服务端 Agent** — 内置 `AgentService`，支持 OpenAI-compatible / DeepSeek Chat Completions 与确定性 mock provider；按会话持久化上下文与运行记录，默认 31 个工具（开启 `bash` 为 32 个），包含 DSH 风格文件/网页工具和 `wx_*` 微信工具；新增 `wx_social_capabilities`、`wx_contacts`、`wx_contact_labels`、`wx_friend_requests`、`wx_moments`、`wx_groups` 覆盖联系人、好友申请、朋友圈与群组扩展动作。入站支持文本、图片、文件、语音、视频、表情包与合并聊天记录；图片会作为 `image_url` 传入并在后续纯文本追问中自动重放最近图片。
- **社交扩展** — Sidecar Protocol v1.1 与核心新增联系人/标签、好友申请、朋友圈、群组完整链路：`/contacts`、`/contact-labels`、`/friend-requests`、`/moments`、`/groups` 显式 action 白名单，配套 `/api/contacts*`、`/api/friend-requests*`、`/api/moments*`、`/api/groups*` 与 `wx_*` Agent 工具；好友申请/朋友圈/群组等写操作写入 `social_actions`（幂等键、结果未知 `unknown` 不盲重试、审计），联系人/朋友圈/群组变更通过 SSE `social` 事件实时刷新。好友拒绝支持真实远端协议：仓库附带上游补丁（[0001-contact-request-native-reject.patch](patches/agent-wechat/0001-contact-request-native-reject.patch)）与[补丁构建脚本](scripts/build-agent-wechat-patched.sh)，通过原生 verifyuser **opcode 4** 提交拒绝；sidecar 实测能力后走补丁 CLI 并返回真实 `remoteApplied`/`remoteRejected`，没有补丁的 stock 二进制则明确回退本地删除并标记 `localOnly:true, remoteRejected:false, fallbackReason`。`cancel`/`ignore` 只做本地清理（`remoteCanceled:false`），不发送未经验证的撤回协议。真实探测证据见 [docs/upstream-protocol-probe.md](docs/upstream-protocol-probe.md)。
- **回复管理** — Agent 设置页以单栏摘要和两个分区管理全局设置：摘要展示作用域、Agent 可用状态、模型与回复管理入口；「自动回复」是即时保存的 Switch；「提示词与模型」是显式保存表单，未保存时顶栏才出现「未保存 / 放弃 / 保存修改」，放弃需确认，离开有未保存提示。回复管理页按会话/群聊列出当前生效状态，可单独设为「跟随全局 / 开启 / 关闭」，并支持搜索与批量开关。每个会话的覆盖设置单独存放在 SQLite `agent_reply_overrides`；v15 起新会话与新群聊首次出现默认写入 `off`（默认关闭），已有会话与显式设置不受影响，手动开启后仍遵循同一优先级。
- **微信消息完整性** — 本地 sidecar 使用 Python 标准库对接 MIT 开源的 Agent WeChat `wx` 原生协议 daemon（stock 安装固定 v4.15.0；原生好友拒绝补丁构建基于 v4.16.0，通过 `scripts/build-agent-wechat-patched.sh` 安装）。支持引用回复、@ 提及、图片/文件/语音/视频/表情包、合并转发聊天记录、公众号/网页分享卡片（`kind=link`：来源、标题、摘要与外部链接）、消息撤回与群成员查询。入站媒体在到达时由 `MediaArchiveService` 立即复制到项目数据目录 `media/inbound/`，查看时下载的附件也会补存；微信端之后撤回或过期不会再让原文/附件消失。撤回事件只给原消息合并 `meta.recall` 并显示「已撤回」标记，原正文、类型与已归档附件保持不变；历史旧侧车留下的 `[Link]` 文本消息也会在前端兼容为分享卡片。type 10000/10002 系统通知居中显示，微信表情短码（如 `[旺柴]`、`[得意]`）渲染为内联彩色 emoji。
- **管理控制台** — React 19 + Ant Design 单页应用，并源码引入 beUI 动效组件：顶栏承载当前路由与页面主操作；右侧画布从侧栏边到窗口右边、从顶栏下边线到区域底部全幅铺满，没有外层留白、最大宽度画框或页级 padding，各分区、表格、聊天工作区和账号行以一致的内边距撑满全宽，分区间只用全宽细线。含概览、统一消息时间线、发送队列、账号、Agent 设置、回复管理与风控中心；账号支持编辑名称与内置发送策略；Agent 设置为单栏全幅布局而非页内双栏侧栏；消息图片、表情与发送队列图片缩略图点击后用 beUI `ImageViewer`（`morphing-lightbox`）的遮罩灯箱预览，支持缩放，点击遮罩或按 Esc 关闭，不再新开标签页；新增「社交」页（好友申请 / 联系人 / 朋友圈 / 群组四个标签）：支持好友搜索与申请、同意（可设仅聊天/朋友圈隐私）、本地拒绝与取消、忽略；联系人检索、备注/描述/标签/星标/拉黑、标签管理与通讯录同步；朋友圈 feed、图片遮罩预览、点赞/评论/删除评论、发帖（图片/视频/可见范围/@）、置顶/删除/通知与文章；群列表/详情、建群、成员/管理员/公告/置顶/审批/备注/二维码/退群等全部动作。回复管理只用一张全宽表格，表头保留「一键全部开启 / 一键全部关闭 / 全部跟随全局」；发送队列支持图片/文件/语音/视频入队与预览，视频使用仿微信自定义播放器并支持 HTTP Range。
- **开放接入** — `/api/v1` Bot API（Bearer 令牌、幂等键）、`message.inbound` / `risk.triggered` Webhook（HMAC-SHA256、退避重试、持久化投递记录），以及内置 OneBot v11 兼容网关（HTTP API、正向/反向 WebSocket、数字 ID 映射与受治理的发送动作）。
- **本地优先** — Node.js 24 + TypeScript + Fastify 5，使用内置 `node:sqlite`（WAL、外键、迁移版本 16）。消息、规则、队列、风控事件、用户画像/记忆、Agent 会话、Webhook 投递以及社交动作审计/好友申请本地拒绝记录都在本地 SQLite，入站附件归档在 `dataDir/media/inbound/`；不依赖外部数据库。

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
bash scripts/build-agent-wechat-patched.sh  # 可选：v4.16.0 + 原生 reject 补丁（需要 Rust/cmake，自动备份 stock）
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
cd sidecars/agent_wechat && python3 -m unittest -v test_sidecar.py  # 原生 sidecar 单测（21 项）
```

当前自动化基线：服务端 99 项 + CLI 13 项 + sidecar 21 项测试，`npm run typecheck` 与 `npm run build` 通过。真实微信检查单独记录在 [docs/real-device-test.md](docs/real-device-test.md)；自动化覆盖不等同于真实设备验证。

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
