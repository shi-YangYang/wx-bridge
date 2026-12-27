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
> - 自动化测试：核心 116 项、CLI 13 项、原生 sidecar 28 项；`npm run typecheck` 与 `npm run build` 通过。
> - 已在 macOS arm64 的真实微信账号上验证：扫码上线、经 `outbox → Governor → sidecar` 的受治理外发、回声入库、真实私聊触发自动回复、CLI 发送与重启复用登录、OneBot v11 只读调用、图片/文件及多模态 Agent 追问。完整清单与步骤见 [docs/real-device-test.md](docs/real-device-test.md)。
> - 尚未在真实账号上验证：群聊 @ 提及/命令触发、离线/重连/熔断/会话失效演练、聊天内斜杠命令、OneBot 触发的真实联系人外发，以及另一真实账号的入站消息触发 Agent 回复；这些目前由自动化测试覆盖。
> - 防封策略是基于频率与行为节奏的经验规则，**不保证账号不被限制或封禁**；请阅读 [docs/anti-ban.md](docs/anti-ban.md)。

## 核心能力

- **所有外发只有一条路** — 规则、命令、Agent 回复与工具调用、CLI/API/控制台发送都经过 `outbox → SendScheduler → SendGovernor → sidecar`。频率限额、回复窗口与最小间隔、免打扰时段、内部默认节奏保护、内容长度与媒体校验、风控熔断（1h → 4h → 16h → 24h）以及手动暂停，全部在发送前统一判定并留下可审计原因（控制台不展示发送策略、额度、养号期或新号适应期）。调度加固：传输/离线的瞬时错误会停止本轮批量尝试，采用带正向随机抖动的指数退避与全局冷却；风控恢复先进入 15–60 秒缓起步窗口，之后按 1.5–4 倍更慢节奏发送，连续 7 天无风控自然恢复；重启时对发送中任务延后 2–5 秒并复用同一 requestId/幂等键恢复，降低重复外发与瞬间泄洪风险。
- **服务端 Agent** — 内置 `AgentService`，支持 OpenAI-compatible / DeepSeek Chat Completions 与确定性 mock provider；按会话持久化上下文与运行记录，默认 32 个工具（开启 `bash` 为 33 个），包含 DSH 风格文件/网页工具和 `wx_*` 微信工具；全部工具与参数描述统一为简短英文用途说明，去掉内部实现术语与短窗口配额，发送工具统一说明「只入队、自动排队、不要重复调用」；新增 `wx_social_capabilities`、`wx_contacts`、`wx_contact_labels`、`wx_friend_requests`、`wx_moments`、`wx_groups` 覆盖联系人、好友申请、朋友圈与群组扩展动作，`wx_native_protocol` 接入个人资料、收藏（含附件读取、文字/消息添加）、转账只读、小程序只读、消息工具（语音转写/翻译/公众号文章/提醒）与账户操作共 6 个扩展协议域、26 个白名单动作。入站支持文本、图片、文件、语音、视频、表情包与合并聊天记录；图片会作为 `image_url` 传入并在后续纯文本追问中自动重放最近图片。
- **社交扩展** — Sidecar Protocol v1.1 与核心内置联系人/标签、好友申请、朋友圈、群组完整链路：`/contacts`、`/contact-labels`、`/friend-requests`、`/moments`、`/groups` 显式 action 白名单及管理 API、Agent 工具与控制台「社交」二级菜单下的四个独立页面。写操作统一写 `social_actions` 审计/幂等；结果未知（`uncertain`/`unknown`/超时）不盲重试，SSE `social` 事件实时刷新。朋友圈改为首屏 12 条，按后端 `next` 游标滚动懒加载（IntersectionObserver + 手动“加载更多”兜底、并发锁与按动态 ID 去重，避免重复卡片）；作者、评论、点赞、互动消息以及群成员、好友申请、会话名称、消息发送者、风控排行都优先显示联系人备注名，未设置备注才回退昵称/显示名（联系人目录在账号上线及联系人变更事件时自动同步，sidecar 显示名解析同步调整）。好友拒绝由自有原生协议内核使用 `verifyuser opcode 4` 真实提交，只有 confirmed accepted 才标记 `remoteRejected:true` 并持久化 `remote_applied=1`；旧版二进制缺失能力时明确回退本地删除。取消/忽略仅本地清理，不伪造远端成功。朋友圈分享卡片的「查看」直接在新标签打开原始 http(s) 链接（`noopener noreferrer nofollow`），不再把所有链接都送到公众号文章接口；仅提供缩略图的媒体直接取缩略图，重试状态机最多真正重挂一次后再隐藏失败占位。原生 CLI 错误从 stdout/stderr JSON 提取并归一化，`article_link_required` 保留业务码并返回可读中文提示；web API 客户端统一清理嵌套 JSON/daemon 前缀，避免原始错误对象弹到界面上。 控制台 SSE 事件订阅补齐 `social`，好友申请/联系人/群组/朋友圈事件可自动失效刷新；联系人目录同步幂等，没有字段变化时不写库也不重复广播，避免刷新循环。
- **回复管理** — Agent 设置页只保留单栏摘要与「提示词与运行参数」显式保存表单，模型与 API 服务仅在 API Key 页，不再重复放置自动回复开关；未保存时顶栏才出现「未保存 / 放弃 / 保存修改」，放弃需确认，离开有未保存提示。回复管理页顶部拥有唯一的「全局自动回复」开关（仅作用于跟随全局的会话），下方按会话/群聊列出当前生效状态，可单独设为「跟随全局 / 开启 / 关闭」，并支持搜索与批量开关。每个会话的覆盖设置单独存放在 SQLite `agent_reply_overrides`；v15 起新会话与新群聊首次出现默认写入 `off`（默认关闭），已有会话与显式设置不受影响，手动开启后仍遵循同一优先级。
- **微信消息完整性与自有内核** — 本地 sidecar 使用 Python 标准库对接仓库内自有原生协议内核 `native-core`（Rust，产品 `wx-bridge-native`，`scripts/build-native-core.sh` 从仓库源码编译安装，源码、CLI、daemon 与协议层均由 wx-bridge 维护；MIT 许可归属见 `native-core/LICENSE`）。消息方向以发送者身份为准：`senderId` 属于当前账号 `wxid` 的消息（包括手机端发出）统一归为 `direction=out`，不再误判为收到；schema v17 已修复历史记录。支持引用回复、@ 提及、图片/文件/语音/视频/表情包、合并转发聊天记录、公众号/网页分享卡片（`kind=link`）、消息撤回与群成员查询；入站媒体立即归档，撤回/过期不再丢失本地附件。
- **管理控制台** — React 19 + Ant Design 单页应用，并源码引入 beUI 动效组件：顶栏承载路由标题与页面操作，右侧画布全幅铺满、细线分区无卡片堆叠；视觉升级为深墨靛蓝侧栏 + 冷白画布（主色 `#4f46e5`），并统一路由进入、二级菜单展开、按钮与卡片的轻量反馈动效。含概览、统一消息时间线、发送队列、账号、Agent 设置、回复管理、风控中心与「社交」二级菜单下的四个独立页面（新的朋友 `/social/requests`、联系人 `/social/contacts`、朋友圈 `/social/moments`、群组 `/social/groups`；访问 `/social` 会重定向到新的朋友）。消息方向按本账号发送者身份判定；概览最近消息只显示消息本身，不添加发送者或方向文字前缀；其中非文本消息仅显示 `[图片]` / `[视频]` / `[表情]` / `[语音]` / `[文件]` 格式标签，不再显示原始占位文件名。社交子页不再重复放置刷新图标，统一使用顶栏全局刷新；互动消息合并为一个“全部标为已读”。风控中心改为简洁的发送节奏与自动保护视图：顶部 4 个指标、24 小时发送节奏图（不再重复展示队列节点）、5 条自动保护（2 条可配置、3 条内置）、风控事件与会话发送节奏；去掉配额条、调整限额按钮、策略展示与解释性小字段落，仅保留顶栏一个「保护设置」入口。已移除重复内容/群发/链接拦截及对应设置；保护设置仅保留夜间免打扰 23:00–07:30 与群聊回复需 @，可通过 `GET/PUT /api/accounts/:id/protections` 保存。账号新建/编辑和概览页也移除了发送策略/额度条/调整策略入口；内部限流/排队保护仍由后端执行。发送队列只保留三态筛选（发送中/已发送/发送失败），消息页待发气泡统一为发送中；账号、概览与风控页不再展示策略、养号期或新号适应期。朋友圈采用多列瀑布流，卡片随内容/图片自然撑高；图片无灰底，原图不可缓存时自动回退缩略图；视频复用消息页的自定义播放器（无浏览器原生 controls）。社交四个独立页面已完成产品化重构，侧栏「社交」为可折叠二级菜单，页面内不再有标签栏；「新的朋友」将添加朋友收进弹窗，申请状态只保留申请中/已添加/已拒绝；联系人改为可滚动主从双栏、资料面板与标签管理弹窗，并在联系人详情提供「朋友圈」入口按该好友查看；朋友圈发布器支持公开展示/仅自己/部分可见/不给谁看，不再提供好友相册下拉、全部动态/置顶切换、置顶操作或新动态提示标签；群组将操作收进「群设置」弹窗与成员/置顶分区，并隐藏内部 wxid 与群 ID。
- **开放接入** — `/api/v1` Bot API（Bearer 令牌、幂等键）、`message.inbound` / `risk.triggered` Webhook（HMAC-SHA256、退避重试、持久化投递记录），以及内置 OneBot v11 兼容网关（HTTP API、正向/反向 WebSocket、数字 ID 映射与受治理的发送动作）。
- **本地优先** — Node.js 24 + TypeScript + Fastify 5，使用内置 `node:sqlite`（WAL、外键、迁移版本 17）。消息、规则、队列、风控事件、用户画像/记忆、Agent 会话、Webhook 投递以及社交动作审计/好友申请本地拒绝记录都在本地 SQLite；原生内核与登录态位于 `~/.local/share/wx-bridge/native-core/`，运行状态位于 `~/.local/state/wx-bridge/`，不依赖外部数据库。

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
   sidecars/native_core ─▶ 原生内核 daemon ─▶ 微信
```

- **发送路径唯一**：规则回复、命令回复、Agent 最终回复、Agent `wx_send_message`/`wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video` 工具外发、CLI/API/Bot API/控制台发送（含图片/文件/语音/视频与独立排队的 caption）都必须经过 `outbox → SendScheduler → SendGovernor → adapter`；适配器或路由不得直接发送。
- **边界清晰**：适配器只负责传输；业务状态变更、限流判定与写入分别归属领域服务、`SendGovernor` 与 SQLite 仓储；路由只做输入校验并调用服务。
- **正式控制台**：网页界面不包含演示/模拟面板；模拟适配器是受服务端开关控制的开发选项（`WX_BRIDGE_ENABLE_MOCK=1`，开发环境默认开启）；`npm run demo` 使用临时数据目录与模拟账号，不连接微信。
- **密钥与证据**：不得把真实 `ADMIN_TOKEN`、Bot 令牌、Webhook 密钥、sidecar API Key、数据库文件或聊天记录写入仓库/日志/文档。测试与文档必须如实区分「已执行」与「未执行（环境限制）」；真实设备记录保存在 [docs/real-device-test.md](docs/real-device-test.md)。

## 快速开始

需要 Node.js ≥ 24 与 npm（workspaces）。原生内核路径目前已在 macOS arm64 验证。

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
bash scripts/build-native-core.sh   # 首次/升级：从仓库内 native-core/ 编译并安装自有原生内核（Rust ≥1.93.1 + cmake）
npm run cli -- login                   # 首次扫码登录，设备信任会保存
npm run cli -- status                  # 核心 + 原生内核 + sidecar + 账号是否在线
npm run cli -- down && npm run cli -- up   # 后续重启自动复用已保存登录态
```

CLI 配置、密钥、原生内核登录数据与运行状态分别位于 XDG 私有目录 `~/.config/wx-bridge`、`~/.local/share/wx-bridge` 与 `~/.local/state/wx-bridge`。完整命令（`login`、`up`、`down`、`status`、`send`、`messages`、`chats`、`users`、`rules`、`logs`、`db`、`onebot`）见 [cli/README.md](cli/README.md)。可选网页控制台仍可通过 `npm start` 或 Docker 使用。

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
export WX_BRIDGE_AGENT_API_KEY='<模型 API Key>'   # 备用 Key；也可在控制台「设置 → API Key」保存并测试连接，支持 OpenRouter 模型与思考强度自动获取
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

Docker 只运行核心与管理控制台；原生内核 daemon 与 CLI 运行在宿主机上，sidecar 连接方式（`host.docker.internal`）见[部署与运维](docs/deployment.md)。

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

消息不会同步直发，而是进入发送队列（返回 202 + outbox 记录），由 Governor 按额度、间隔与免打扰时段决定何时投递。入队成功后只代表进入排队，实际投递按系统节奏自动调度；账号暂停或停用返回 409。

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
- [自有原生协议内核说明](docs/native-core-protocol.md) 与 [sidecar 适配指南](sidecars/native_core/README.md)：native-core Rust 源码、能力扩展、构建/探测与扫码登录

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
cd sidecars/native_core && python3 -m unittest -v test_sidecar.py  # 原生 sidecar 单测（28 项）
```

当前自动化基线：服务端 116 项 + CLI 13 项 + sidecar 28 项测试，`npm run typecheck` 与 `npm run build` 通过。真实微信检查单独记录在 [docs/real-device-test.md](docs/real-device-test.md)；自动化覆盖不等同于真实设备验证。

默认开发分支为 `dev`，`main` 为主分支，远端为 `origin`。本地提交信息使用 `<type>: <中文说明>`，未授权不 push。

项目遵循 [AGENTS.md](AGENTS.md) 中的 SDD 治理结构（`constitution/`、`specs/`、`.ai/`）。当前 Spec 为 [`specs/spec-001-wx-bridge-core/`](specs/spec-001-wx-bridge-core/spec.md)；后续加入的 CLI、wx-bridge 原生内核 sidecar、自有 SQLite 用户目录、用户画像/记忆与命令系统、OneBot v11 网关、服务端 Agent 记录在本 README、[cli/README.md](cli/README.md) 与 [docs/architecture.md](docs/architecture.md)。

## 贡献与安全

- 欢迎提交 Issue / PR 改进协议、规则引擎或新增 sidecar 实现。
- 请勿在 Issue、日志或提交中附带真实 Bot 令牌、Webhook 密钥、sidecar API Key、管理令牌、数据库文件或聊天记录。
- 这是非官方项目，与腾讯 / 微信无关；请遵守适用法律与平台规则，仅用于你本人有权管理的账号与场景。

## 许可证

[wx-bridge 自有许可协议](LICENSE) © 2026 小洋 / wx-bridge 项目。保留所有权利。

`native-core/` 的初始实现基于 MIT 许可代码，原版权声明与许可文本保留在 [`native-core/LICENSE`](native-core/LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)；其余 npm 依赖保留各自包内许可文件。
