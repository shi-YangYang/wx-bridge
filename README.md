# wx-bridge

自托管、可审计的个人微信机器人桥接服务：把微信消息接入统一的规则、队列、Agent、OneBot、Webhook 与管理控制台，同时把全部外发消息约束在发送治理（Governor）之下。

## 架构

```text
微信 / 原生协议
      │
      ▼
native-core/（Rust daemon + wx CLI）
      │  本地 CLI / HTTP / 事件流
      ▼
native-api/（Python 标准库 HTTP + SSE 服务，Native API Protocol v1）
      │  回环地址内部的发送、事件、联系人、群组、朋友圈等接口
      ▼
server/（Fastify 核心：账号、消息、规则、Outbox、Governor、Agent、OneBot、Webhook）
      ├── web/（React 管理控制台）
      └── cli/（wx-bridge 启动、自检、登录与运维命令）
```

- **`native-api/`**：原生内核的适配服务，对外提供本地 HTTP + SSE API（`/health`、`/events`、`/messages`、`/contacts`、`/groups`、`/moments` 等），负责屏蔽 `wx` CLI/daemon 的接口细节、错误分类与事件转换。它由核心或 CLI 按账号托管，只监听回环地址，不直接面向公网。
- **`native-core/`**：仓库内的 Rust 原生协议内核，提供 `wx` CLI 与 daemon。该 crate 内部也有“account sidecar”等 SQLite 存储术语，指的是每个账号的辅助存储文件，与本项目的 Native API 服务无关。
- **`server/`**：唯一业务核心；所有外发都经 `OutboxService → SendScheduler → SendGovernor → Adapter`。
- **`web/`**：中文管理控制台，生产模式由核心托管 `web/dist`。
- **`cli/`**：本地与服务器统一的生命周期管理入口。

> 命名说明：原先的 `sidecars/native_core/` 已在 2026-12-29 统一更名为 `native-api/`，服务名、协议名、配置段、环境变量、CLI 与适配器类型也统一为 **Native API / `native-api`**，避免把部署角色“sidecar”误当作服务类型。旧数据库中的适配器类型会在启动时自动迁移。

## 环境要求

- Node.js 24+（npm workspaces）
- Python 3.9+（仅使用标准库，无需安装 FastAPI 等框架）
- Rust 工具链（构建 `native-core/` 时；版本约束见 `native-core/Cargo.toml`）
- 可选：Docker / Docker Compose

## 快速开始

```bash
npm install
bash scripts/build-native-core.sh   # 首次运行需要构建原生 wx 内核
npm run dev                         # 唯一推荐启动入口
```

`npm run dev` 会构建 `server` / `web`，按需完成扫码登录，并启动：

| 服务 | 默认地址 |
| --- | --- |
| 原生协议 daemon | `127.0.0.1:18990` |
| Native API 服务 | `127.0.0.1:18991` |
| 核心服务（HTTP API） | `127.0.0.1:8789` |
| Vite 开发控制台 | `127.0.0.1:6100`（代理 `/api` 到核心） |

正常关闭会先通知微信退出登录并清除本地登录态，下次启动需重新扫码。配置、数据与日志默认位于：

- 配置与密钥：`~/.config/wx-bridge/`
- 数据与 SQLite：`~/.local/share/wx-bridge/`
- 运行状态与日志：`~/.local/state/wx-bridge/`

## 常用命令

```bash
npm run build                       # 构建 web/dist 与 server/dist
npm run typecheck                   # server 与 web 类型检查
npm run test:all                    # 服务端测试 + CLI 测试
python3 -m unittest discover -s native-api -p 'test_*.py'

npm run cli -- status --json
npm run cli -- doctor
npm run cli -- send <会话ID> "消息内容"
npm run cli -- logs native-api --follow
npm run smoke:native-api -- --url http://127.0.0.1:18991 --api-key <KEY>
```

原生内核检查：

```bash
cargo check -p wx-native --manifest-path native-core/Cargo.toml
```

## 配置与环境变量

核心变量示例见 [.env.example](.env.example)。常用的 Native API 相关配置：

| 配置 | 说明 |
| --- | --- |
| CLI 配置 `nativeApi` 段 | `host` / `port` / `url` / `apiKeyFile` / `cursorFile` / `pidFile` / `logFile` |
| `WX_BRIDGE_NATIVE_API_PORT` | Native API 监听端口，默认 `18991` |
| `WX_BRIDGE_LOCAL_NATIVE_API_URL` | 核心访问本机 Native API 的地址（由 CLI 注入） |
| `WX_BRIDGE_LOCAL_NATIVE_API_KEY` | 核心访问 Native API 的密钥（由 CLI 注入） |
| `WX_BRIDGE_LOCAL_NATIVE_API_SCRIPT` | Native API 启动脚本路径（由 CLI 注入） |
| `WX_BRIDGE_PYTHON` | 启动 Native API 的 Python 命令，默认 `python3` |
| `WX_BRIDGE_ADMIN_TOKEN` | 核心管理令牌，至少 16 个字符 |
| `WX_BRIDGE_ADMIN_PASSWORD` | Web 控制台管理密码（仅在显式配置或本地默认场景使用） |

默认的 CLI 私密文件位于 `~/.config/wx-bridge/secrets/native-api.key`，运行文件位于 `~/.local/state/wx-bridge/run/native-api.pid` 与 `logs/native-api.log`。

### 升级兼容

- SQLite 迁移 v21 会把历史账号的适配器类型 `sidecar` 更新为 `native-api`，并保留账号、消息、联系人、发送队列及外键级联关系。
- 旧 CLI 配置中的 `sidecar` 段与旧环境变量名（`WX_BRIDGE_SIDECAR_PORT`、`WX_BRIDGE_LOCAL_SIDECAR_*`）仍会被读取作为回退；新配置写回时统一使用 `nativeApi` 与新环境变量。
- Docker 入口脚本会将旧 `/data/local-sidecar.key` 迁移为 `/data/local-native-api.key`。

## 功能概览

- 发送治理：限频、会话限额、回复窗口、免打扰、养号爬坡、拟人延迟、风控熔断、重试与未知结果保护。
- 消息与联系人：入站去重、回声合并、媒体归档、备注名同步、分页联系人与群组/朋友圈/好友申请。
- Agent：OpenAI-compatible / mock Provider，服务端会话、工具调用、多模态图片上下文、安全工具集。
- 集成：Bot API、OneBot v11（HTTP / 正向与反向 WebSocket）、Webhook、SSE 实时事件。
- 控制台：账号、消息、会话策略、规则、队列、风控、Agent 设置、OneBot 与社交管理。

## 文档

- [`AGENTS.md`](AGENTS.md)：开发约束与项目事实
- [`history.md`](history.md)：项目阶段与关键实现历史
- [`.ai/rules/backend-design.md`](.ai/rules/backend-design.md) / [`.ai/rules/frontend-design.md`](.ai/rules/frontend-design.md)

## License

MIT，版权人 `shi-yangyang`。详见 [`LICENSE`](LICENSE)。
