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
  <a href="#功能">功能</a> · <a href="#架构">架构</a> · <a href="#快速开始">快速开始</a> · <a href="#模型与-agent-配置">Agent 配置</a> · <a href="#验证与边界">验证</a> · <a href="#文档">文档</a>
</p>

**wx-bridge** 是一个自托管、可审计、可部署到自有服务器的个人微信自动化桥接服务。它把微信传输留在轻量 sidecar 与仓库自有的原生协议内核中，把消息同步、自动回复、服务端 Agent、受治理的外发、Bot API / Webhook 和 OneBot v11 集中在同一个 Node.js 核心后面。

> 非官方项目，与腾讯 / 微信无关。请仅用于你本人有权管理的账号，并遵守适用法律与平台规则。

## 功能

- **统一发送治理** — 规则回复、命令、Agent、CLI、API 和控制台的外发都经过 `outbox → SendScheduler → SendGovernor → sidecar`。系统统一处理频率限额、最小间隔、免打扰、风控熔断（1h → 4h → 16h → 24h）与手动暂停，并保留可审计的投递原因。内容长度、媒体路径与文件内容校验在入队时完成；重复内容与跨会话群发不做硬拦截。
- **服务端 Agent** — 内置 OpenAI-compatible 与 mock provider，按会话保存上下文、运行记录和消息时间线。默认启用 32 个工具（共 33 个，`bash` 需显式开启），涵盖文件/网页工具、微信消息与媒体、表情包、会话状态、群成员、画像/记忆，以及联系人、好友申请、朋友圈、群组和原生扩展协议。支持图片多模态与历史图片重放。
- **内置订阅与模型选择** — 控制台「设置 → API Key」内置 OpenCode Go、阿里云 Token Plan、阿里云 Coding Plan、智谱 GLM Coding Plan、OpenRouter 和自定义服务；支持测试连接、自动读取模型目录与思考强度，并一键应用到 Agent。模型和 API 服务只在此页管理。
- **社交扩展** — 联系人、标签、好友申请、朋友圈和群组的完整链路，包含行动白名单、`social_actions` 审计/幂等、SSE 实时刷新、朋友圈瀑布流与媒体预览、群组设置弹窗等。结果未知的远端写操作不会盲目重试。
- **管理控制台** — React 19 + Ant Design 单页应用，深墨靛蓝侧栏与冷白全幅画布，细线分区、无卡片载体。包含概览、消息、发送队列、账号、社交四页，以及设置下的 API Key、Agent 设置、回复管理和风控中心。发送队列按图片/表情/文件等实际格式预览；风控中心只保留夜间免打扰与群聊回复需 @ 两个可配置保护项。
- **开放接入** — `/api/v1` Bot API（Bearer 令牌、幂等键）、`message.inbound` / `risk.triggered` Webhook（HMAC-SHA256、退避重试），以及内置 OneBot v11 兼容网关（HTTP API、正向/反向 WebSocket）。
- **自托管与数据本地化** — Node.js 24 + TypeScript + Fastify 5 + 内置 `node:sqlite`（WAL、外键、迁移 v17）。消息、规则、队列、Agent 会话、用户画像/记忆、Webhook 和社交审计都保存在自托管的 SQLite 数据库中；原生内核与登录态位于服务器上的 XDG 私有目录。

## 架构

```text
CLI / 控制台 / Bot API / OneBot v11 / Webhook
                       │
                       ▼
               Fastify 核心（server/）
    MessageService · RuleService · CommandService · AgentService
                       │
                       ▼
          OutboxService.enqueue ─▶ outbox（SQLite）
                       │
             SendScheduler ─▶ SendGovernor
             频率 / 间隔 / 免打扰 / 回复有效期 / 风控暂停
                       │
                       ▼
              Adapter（sidecar）─▶ 原生协议内核 ─▶ 微信
```

| 目录 | 职责 |
| --- | --- |
| `server/` | Fastify 核心、消息/队列/规则/风控、Agent、Bot API、OneBot 与 Webhook |
| `web/` | React 管理控制台；生产环境由核心直接托管 `web/dist` |
| `sidecars/native_core/` | Python 标准库 sidecar，实现 Sidecar Protocol 并对接原生内核 |
| `native-core/` | 自有 Rust 原生协议内核（产品 `wx-bridge-native`），含协议、daemon 与 `wx` CLI |
| `cli/` | 面向服务器的 `wx-bridge` 终端主入口：登录、启停三层服务、发送、消息、用户、规则、Agent 与日志 |
| `scripts/` | 原生内核构建、演示环境与 sidecar 冒烟脚本 |

发送路径唯一：适配器只负责传输，路由只做校验与调用服务，业务状态、限流判定与写入分别由领域服务、`SendGovernor` 和 SQLite 仓储负责。完整设计见[架构说明](docs/architecture.md)。

## 快速开始

需要 Node.js ≥ 24 与 npm。真实微信能力还需要 Python 3 与自行编译的 Rust 原生内核（目前已在 macOS arm64 验证）。所有内部服务默认只监听 `127.0.0.1`，可直接运行在无桌面界面的服务器上。

### 唯一启动入口：`npm run dev`

```bash
npm install
bash scripts/build-native-core.sh   # 首次且尚未安装原生内核时执行
npm run dev
```

`npm run dev` 统一启动真实全栈，不再有第二套核心：

1. 自动重新构建最新的 `web` + `server` 产物；
2. 调用 CLI 登录流程：优先复用已保存的微信设备登录态；失效或首次使用时自动打开一次性扫码登录页（`127.0.0.1:18992`）并打印 URL/二维码路径；
3. 启动原生内核 daemon（`127.0.0.1:18990`）、native_core sidecar（`127.0.0.1:18991`）、核心（`127.0.0.1:8789`）与 Vite 控制台（`127.0.0.1:5173`，`/api` 与 `/api/events` 代理到同一个核心）；
4. 收到 `Ctrl+C` / `SIGTERM` 时先停止 Vite，再按顺序停止三层服务。

本地开发请打开 **http://127.0.0.1:5173**；同一核心也直接托管最新构建的控制台 **http://127.0.0.1:8789**。登录态、SQLite 数据、配置与日志统一保存在 CLI 的 XDG 目录（`~/.config/wx-bridge`、`~/.local/share/wx-bridge`、`~/.local/state/wx-bridge`）。仓库内 `./data` 与旧的独立 `:8787` 开发核心不再使用；`npm start` 已禁用，运行会提示改用 `npm run dev`。

**无桌面服务器的扫码登录**：一次性登录页只监听 `127.0.0.1:18992`。可在本地终端建立 SSH 端口转发后打开登录页，或直接读取服务器上保存的二维码图片：

```bash
ssh -N -L 18992:127.0.0.1:18992 user@server   # 本地执行，然后打开 http://127.0.0.1:18992
scp user@server:~/.local/state/wx-bridge/login/qr.png ./   # 或复制二维码图片到本地
```

不要把 `18990`（原生内核）、`18991`（sidecar）或 `18992`（登录页）暴露到公网。日常管理仍可用 `npm run cli -- status --json`、`doctor`、`send`、`messages`、`users`、`rules`、`agent`、`onebot` 操作同一套全栈，详见 [CLI 文档](cli/README.md)。本地与服务器都统一使用该入口，不要再同时运行 workspace 子服务（`-w server` / `-w web`）或独立核心。

### 测试与检查

```bash
npm test             # 服务端测试
npm run test:cli     # CLI 测试
npm run typecheck    # server + web 类型检查
```

## 模型与 Agent 配置

推荐通过控制台配置模型：

1. 打开「设置 → API Key」，选择内置订阅或「自定义」，填写 API Key。
2. 测试连接后保存，系统自动获取模型目录；OpenCode Go 与 OpenRouter 同时读取思考强度档位。
3. 选择模型与思考强度，点击「应用到 Agent」。
4. 在「设置 → Agent 设置」维护系统提示词、运行参数（随机性、最大工具步数、历史条数、最大输出 Token）和可用工具。

也可用环境变量作为备用配置：

```bash
WX_BRIDGE_AGENT_ENABLED=1
WX_BRIDGE_AGENT_PROVIDER=openai
WX_BRIDGE_AGENT_BASE_URL=https://api.deepseek.com/v1
WX_BRIDGE_AGENT_MODEL=deepseek-chat
WX_BRIDGE_AGENT_API_KEY="<你的模型 API Key>"
```

其他常用变量：`WX_BRIDGE_AGENT_TOOLS`（留空为默认 32 个工具，`all` 启用 `bash`，也可逗号指定）、`WX_BRIDGE_AGENT_WORKSPACE`、`WX_BRIDGE_AGENT_HISTORY_LIMIT`、`WX_BRIDGE_MEDIA_MAX_BYTES`。完整变量见 [.env.example](.env.example)、[Agent 说明](docs/agent.md) 与[部署与运维](docs/deployment.md)。

Agent 工具描述统一使用简短英文用途说明：发送工具明确只负责入队、自动排队、无需重复调用；不向模型暴露内部实现术语或短窗口配额。默认回复会自动发回当前会话。

## 开放接口

- **Bot API**：`POST /api/v1/messages`，Bearer 令牌与 `Idempotency-Key`；入队成功返回 `202` 和 outbox 记录，账号暂停或停用返回 `409`。
- **Webhook**：`message.inbound`、`risk.triggered`；请求头包含 `X-WxBridge-Signature: sha256=...`、`X-WxBridge-Timestamp`、`X-WxBridge-Event`。
- **OneBot v11**：通过 `npm run cli -- onebot --show-token` 查看地址与令牌。支持 `send_private_msg` / `send_group_msg` / `send_msg` 和 text/at/reply/image/file/record/video 消息段，所有发送动作仍只入队并经过发送治理。详见 [OneBot 指南](docs/onebot.md)。

## 验证与边界

| 检查 | 结果 |
| --- | --- |
| 服务端测试 | **119 / 119** 通过（`npm test`） |
| CLI 测试 | **32 / 32** 通过（`npm run test:cli`） |
| 原生 sidecar 测试 | **28 / 28** 通过（`cd sidecars/native_core && python3 -m unittest test_sidecar.py`） |
| 类型检查与构建 | `npm run typecheck`、`npm run build` 通过 |

已在 macOS arm64 的真实微信账号上验证扫码登录、受治理外发、回声入库、真实私聊触发自动回复、CLI 发送与重启复用登录、OneBot v11 只读调用、图片/文件与多模态 Agent 追问。群聊 @/命令触发、离线重连/熔断/会话失效演练、OneBot 触发真实联系人外发、另一账号入站触发 Agent 回复等仍仅由自动化覆盖。完整步骤与记录见[真实设备测试](docs/real-device-test.md)。

发送治理是基于频率、间隔与行为节奏的经验规则，**不能保证账号不被限制或封禁**。请根据账号实际使用情况调整并先用小号验证。

## 文档

| 文档 | 内容 |
| --- | --- |
| [CLI 文档](cli/README.md) | 登录、启停、发送、消息、用户画像、规则、Agent、OneBot |
| [架构说明](docs/architecture.md) | 组件、数据流、状态机、数据表与 HTTP 接口 |
| [服务端 Agent](docs/agent.md) | Provider、会话、工具说明、API 与限制 |
| [防封与发送治理](docs/anti-ban.md) | 发送节奏、保护规则、调度加固与局限 |
| [OneBot v11](docs/onebot.md) | HTTP/WS、事件、动作、ID 映射与限制 |
| [Sidecar Protocol](docs/sidecar-protocol.md) | sidecar 协议与接入方式 |
| [原生内核](docs/native-core-protocol.md) · [sidecar 指南](sidecars/native_core/README.md) | Rust 原生内核、能力扩展、构建与登录探测 |
| [部署与运维](docs/deployment.md) | 统一 `npm run dev` 入口、systemd、反向代理、备份恢复与排障 |
| [真实设备测试](docs/real-device-test.md) | 已执行/未执行清单、步骤与验收记录 |
| [方案调研](docs/research.md) | 个人微信机器人的方案背景与取舍 |

## 开发与测试

```bash
npm run dev            # 唯一入口：真实全栈 + 核心 :8789 + Vite 控制台 :5173
npm run build          # 构建 web 与 server
npm run typecheck      # server 与 web 类型检查
npm test               # 服务端测试
npm run test:cli       # CLI 测试
npm run smoke:sidecar  # sidecar 协议冒烟
```

欢迎提交 Issue / PR，但请勿在日志、Issue 或提交中附带真实凭证、sidecar API Key、管理令牌、数据库文件或聊天记录。

## 许可证

[wx-bridge 自有许可协议](LICENSE) © 2026 小洋 / wx-bridge 项目。保留所有权利。

`native-core/` 的初始实现基于 MIT 许可代码，原版权声明与许可文本保留在 [`native-core/LICENSE`](native-core/LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)；npm 依赖与第三方组件适用各自许可。
