# wx-bridge

自托管、可审计的个人微信机器人桥接服务：把微信消息接入统一的规则、队列、Agent、OneBot、Webhook 与管理控制台，同时把全部外发消息约束在发送治理（Governor）之下。

## 架构

当前是“**一个 Fastify 业务 API 服务 + 核心内嵌的按账号隔离 Native Worker 子进程 + 独立 Rust 原生协议内核**”：

```text
微信 / 原生协议数据
          │
          ▼
native-core/（Rust：wx daemon + wx CLI，默认 127.0.0.1:18990）
          │  本地 CLI / HTTP / 事件流
          ▼
server/native-worker/（Python 标准库 Worker，每个账号独立子进程）
          │  stdin/stdout JSON 行 IPC（无独立端口、无 HTTP 服务）
          ▼
server/（唯一 Fastify 业务 API，默认 127.0.0.1:8789）
   ├── web/       React 管理控制台（开发 :6100，生产由核心托管静态文件）
   ├── cli/       wx-bridge 启动、登录、自检与运维命令
   ├── native/    核心内的 Worker 客户端、隔离队列、事件 ack 与重启管理
   └── SQLite     账号、消息、规则、Outbox、Agent、社交审计等业务数据
```

### 各层职责

- **`server/`（Node.js / Fastify 核心）**
  - 唯一对外业务 API，默认 `127.0.0.1:8789`；也是业务 SQLite 的唯一写入者。
  - 包含账号与适配器、消息、规则、发送治理（`OutboxService → SendScheduler → SendGovernor → Adapter`）、Agent、社交扩展、OneBot v11、Bot API、Webhook、SSE 事件流。
  - 为每个 `native-api` 账号 spawn 并托管一个独立 Native Worker 子进程：独立请求队列、请求 id 关联、超时/取消、内存及输出上限、健康检查和崩溃后指数退避重启。
  - Worker 事件进入核心后，只有业务处理成功才回 ack；Worker 收到 ack 才提交消费游标，未确认时从旧游标重放，核心侧按 `externalId`/幂等键去重。
  - 旧账号若仍带有 `adapterConfig.baseUrl`，保留旧 HTTP 适配模式用于外部/测试兼容；新 CLI 创建的账号使用核心内嵌 Worker 模式（`adapterConfig: {}`）。

- **`server/native-worker/`（Python Worker）**
  - 原 `native-api/`，现为 `server/` 内部实现，不再有独立 HTTP/SSE 服务、监听端口、内部 API Key 或 PID 文件。
  - 入口 `worker.py` 负责调用 `wx` CLI/daemon、统一错误分类、转换消息与社交事件、维护消费游标；`social.py` / `native_protocol.py` 保留社交与协议适配逻辑。
  - 通过 stdin/stdout JSON 行与核心通信：核心发送请求，Worker 返回响应或事件；stdout 只输出协议 JSON，日志走 stderr。
  - 每个账号一个进程：某个 Worker 崩溃、超时、卡死或异常输出只会影响对应账号，并由核心隔离重启，不影响其他账号。
  - Rust `native-core` 内部仍有 “account sidecar” 等 SQLite 存储术语，指的是账号辅助存储文件，与本 Worker 架构无关。

- **`native-core/`（Rust）**
  - 仓库内原生协议内核，提供 `wx` CLI 与 daemon，负责微信协议、账号数据和原生事件流。
  - 作为独立进程保留，是协议和存储边界；核心通过本机 daemon 和 `wx` CLI 访问。

- **`web/`（React 管理控制台）**
  - React 19 + Vite + Ant Design + TanStack Query，管理账号、消息、会话策略、规则、发送队列、风控、Agent 设置、API Key、OneBot 与社交页面。
  - 开发模式监听 `:6100` 并代理 `/api` 到核心；生产模式由核心托管 `web/dist`。

- **`cli/`（生命周期编排层）**
  - `wx-bridge` 命令负责配置、密钥、扫码登录、启动/停止、自检、状态查询、日志查看和 systemd 生成。
  - 统一入口 `npm run dev`：自动构建并拉起原生 daemon、核心与 Vite 控制台；核心内嵌 Worker 随账号登录/启用自动启动。
  - 不再单独启动/停止 Native Worker，也不生成 Native API 密钥或分配 18991 端口。

### 隔离性

合并的是服务入口和部署形态，不是把各账号状态混在一起：

1. **进程隔离**：每个账号一个 Native Worker 子进程，拥有独立 stdout/stdin、事件循环和内存空间。
2. **数据隔离**：Worker 不直接打开业务 SQLite，只与主进程 IPC；核心持有业务数据库并按 `account_id` 隔离数据。
3. **执行隔离**：每账号独立队列/并发上限/请求超时/取消；Worker 异常退出时只使该账号 pending 请求失败并进入重启，不影响其他账号。
4. **事件隔离与至少一次**：事件按账号处理，业务成功后才 ack 并推进该账号游标；处理失败/崩溃从旧游标重放，依赖消息 `externalId` 和业务幂等键去重。
5. **协议输出隔离**：Worker stdout 严格 JSON 行协议，stderr 日志单独转发并脱敏；超长/非法协议行会重启对应 Worker。

## 环境要求

- Node.js 24+（npm workspaces）
- Python 3.9+（Worker 仅使用标准库，无需 FastAPI 等框架）
- Rust 工具链（构建 `native-core/` 时；版本约束见 `native-core/Cargo.toml`）
- 可选：Docker / Docker Compose

## 快速开始

```bash
npm install
bash scripts/build-native-core.sh   # 首次运行需要构建原生 wx 内核
npm run dev                         # 唯一推荐启动入口
```

`npm run dev` 会构建 `server` / `web`，按需完成扫码登录，并启动：

| 服务 | 默认地址 | 说明 |
| --- | --- | --- |
| 原生协议 daemon | `127.0.0.1:18990` | Rust `wx serve` |
| 核心 API | `127.0.0.1:8789` | 唯一业务入口；内嵌按账号 Worker |
| Vite 开发控制台 | `127.0.0.1:6100` | 代理 `/api` 到核心 |
| CLI 登录页 | `127.0.0.1:18992` | 扫码登录辅助 |

Native Worker 不再监听端口，由核心通过 stdio 直接托管。正常关闭会先通知微信退出登录并清除本地登录态，下次启动需重新扫码。配置、数据与日志默认位于：

- 配置与密钥：`~/.config/wx-bridge/`
- 数据与 SQLite：`~/.local/share/wx-bridge/`
- 运行状态与日志：`~/.local/state/wx-bridge/`

## 常用命令

```bash
npm run build                       # 构建 web/dist 与 server/dist
npm run typecheck                   # server 与 web 类型检查
npm run test:all                    # 服务端测试 + CLI 测试
python3 -m unittest discover -s server/native-worker -p 'test_*.py'

npm run cli -- status --json
npm run cli -- doctor
npm run cli -- send <会话ID> "消息内容"
npm run cli -- logs core --follow
```

原生内核检查：

```bash
cargo check -p wx-native --manifest-path native-core/Cargo.toml
```

## 配置与环境变量

核心变量示例见 [.env.example](.env.example)。与内嵌 Native Worker 相关的配置：

| 配置/环境变量 | 说明 |
| --- | --- |
| CLI 配置 `nativeApi.cursorFile` | 主账号 Worker 游标文件路径（核心按账号使用独立游标文件） |
| `WX_BRIDGE_LOCAL_NATIVE_WORKER_SCRIPT` | Worker 入口脚本路径，默认 `server/native-worker/worker.py`（由 CLI/Docker 注入） |
| `WX_BRIDGE_LOCAL_NATIVE_ACCOUNT` | 主账号别名，默认 `wxbridge`（由 CLI 注入） |
| `WX_BRIDGE_LOCAL_NATIVE_CURSOR_FILE` | 主账号 Worker 游标路径（由 CLI 注入） |
| `WX_BRIDGE_LOCAL_WX_BIN` | 原生 `wx` 可执行文件路径 |
| `WX_BRIDGE_LOCAL_AGENT_URL` / `WX_BRIDGE_LOCAL_AGENT_TOKEN_FILE` | 原生 daemon 地址与令牌文件 |
| `WX_BRIDGE_LOCAL_PYTHON` | 启动 Worker 的 Python 命令，默认 `python3` |
| `WX_BRIDGE_ADMIN_TOKEN` | 核心管理令牌，至少 16 个字符 |
| `WX_BRIDGE_ADMIN_PASSWORD` | Web 控制台管理密码（仅在显式配置或本地默认场景使用） |

旧的独立 Native API 环境变量（如 `WX_BRIDGE_LOCAL_NATIVE_API_*`、`WX_BRIDGE_SIDECAR_PORT`）仅在服务端兼容旧配置时读取，不再由 CLI 注入；旧 CLI 配置中的 `sidecar`/`nativeApi` 游标路径会兼容读取，新配置写回 `nativeApi.cursorFile`。

### 升级兼容

- SQLite 迁移 v21 会把历史账号的适配器类型 `sidecar` 更新为 `native-api`，并保留账号、消息、联系人、发送队列及外键级联关系。
- 旧的自托管 HTTP Native API 账号（`adapterConfig.baseUrl`）仍可由核心以 HTTP 兼容模式连接；CLI 在登录/启动时会将其迁移为内嵌 Worker 模式（清空 `baseUrl/apiKey`）。
- 旧 Worker/本机账号注册表中的 alias 与 cursor 路径会被保留并迁移使用；旧 Native API 端口、HTTP 密钥、PID 与独立日志文件不再生成。
- Docker 镜像改为复制 `server/native-worker`，核心按账号以 stdio 启动 Worker，不再暴露 18991 端口或保存 `local-native-api.key`。

## 功能概览

- 发送队列：Outbox 优先级队列全局单并发逐条串行发送（同优先级按入队顺序），保留回复有效期、免打扰、拟人延迟、失败退避重试与未知结果保护；不再按额度窗口或风控信号施加冷却。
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
