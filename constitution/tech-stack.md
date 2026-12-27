# Tech Stack — wx-bridge

## 运行时与语言

| 层 | 选型 | 说明 |
| --- | --- | --- |
| Runtime | Node.js 24（开发机 v24.24.0），ESM | 使用内置 `node:sqlite`，避免原生编译依赖 |
| 语言 | TypeScript 5.x（strict） | 服务端用 `tsx` 运行与测试，`tsc` 构建 |
| 包管理 | npm workspaces（npm 11） | 无 pnpm 全局环境，统一使用 npm |
| 数据库 | SQLite（`node:sqlite`，WAL） | 单文件 `data/wx-bridge.sqlite`；`PRAGMA user_version` 迁移 |
| Web 服务 | Fastify 5 + `@fastify/static` + `@fastify/cookie` | REST + SSE；生产模式托管 `web/dist` |
| 校验 | zod | 请求体与配置校验 |
| 前端 | React 19 + Vite + TypeScript | 管理控制台 SPA |
| 组件库 | Ant Design 6（数据密集界面）+ beUI（`animated-badge`、`number`，经 shadcn registry 源码引入）+ Motion | 见 `.ai/decisions/0004` |
| 数据请求 | `@tanstack/react-query` | 缓存与 SSE 失效刷新 |
| 样式 | CSS 变量主题 + Tailwind CSS v4（仅支撑 beUI 组件类名） | 主题令牌在 `web/src/theme.ts`（AntD）与 `web/src/styles/index.css`（CSS 变量与全局样式） |
| 测试 | `node:test` + `tsx --test`（服务端）；`tsc --noEmit`（前端） | 使用 Fastify `inject` 与真实临时 SQLite |
| sidecar | Python 3.9+ 标准库 + wx-bridge 原生内核 `wx` CLI（固定 release） | 原生协议适配器位于 `sidecars/native_core/`，通过 Sidecar Protocol v1 接入；主入口为 `cli/`（Node 24） |

## 业务目录与职责

```text
server/                     核心桥接服务（Fastify）
  src/index.ts              进程入口：读配置、建库、启动调度器、监听端口
  src/app.ts                组装 Fastify 实例、路由、认证、静态资源
  src/config.ts             环境变量配置
  src/db/                   SQLite 连接、迁移、表结构
  src/domain/               类型、错误、时间/时区工具
  src/governor/             发送治理：profiles、纯策略 evaluateSend、调度器
  src/services/             业务服务：账号、消息、规则、outbox、Webhook、令牌、事件总线、洞察聚合、账号运行时
  src/adapters/             Adapter 接口、Mock 适配器、Sidecar HTTP/SSE 适配器
  src/routes/               管理 API、Bot API v1、开发路由、SSE
  test/                     服务端测试
web/                        管理控制台（React + Vite）
  src/pages/                概览、消息、自动回复、发送队列、风控中心、账号、接入
  src/components/           业务组件与 beUI motion 源码
  src/lib/                  API 客户端、格式化、查询 hooks
sidecars/native_core/       wx-bridge 原生内核协议适配器（Python 标准库 + 固定版本 wx CLI）
cli/                         wx-bridge 终端入口（Node 24 内置模块）：登录保存、服务启停、发送/消息/规则/日志
scripts/                    demo.mjs（演示环境）、smoke-sidecar.mjs（协议冒烟）
docs/                       调研、架构、防封策略、Sidecar Protocol、部署、真实设备测试
constitution/ specs/ .ai/   SDD 治理结构
```

## 核心设计约束

- **发送路径唯一**：`OutboxService.enqueue` → `SendScheduler.tick` → `evaluateSend` → `Adapter.send`。任何适配器或路由不得直接调用 `Adapter.send`。
- **业务状态归属**：账号状态机在 `AccountService`；outbox 状态机在 `OutboxService` / `SendScheduler`；规则命中在 `RuleService`；路由只做输入校验与调用。
- **外发数据**：outbox 是发送事实与审计来源；`messages` 只保存已发生的收发。
- **认证**：管理端用 `ADMIN_TOKEN` 换取 HttpOnly 会话 Cookie（或 Bearer 管理令牌）；Bot API 用独立 API Token（存哈希）；sidecar 用可选 `apiKey`。
- **时区**：限额与免打扰按 `WX_BRIDGE_TZ`（默认 `Asia/Shanghai`）计算。

## 命令

| 命令 | 作用 |
| --- | --- |
| `npm install` | 安装 workspaces 依赖 |
| `npm run dev` | 唯一启动入口：自动构建 web+server、复用/扫码登录并拉起原生 daemon + sidecar + 核心（:8789）+ Vite（:5173，代理到同一核心） |
| `npm run build` | `web` 构建到 `web/dist`，`server` 构建到 `server/dist` |
| `npm start` | 已禁用并提示改用 `npm run dev` |
| `npm test` | `node --import tsx --test server/test/*.test.ts` |
| `npm run typecheck` | `tsc --noEmit`（server + web） |
| `npm run smoke:sidecar` | 校验 sidecar 协议连通性 |

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WX_BRIDGE_CORE_PORT` | `8789` | 统一核心 HTTP 端口（优先于兼容变量 `WX_BRIDGE_PORT`） |
| `WX_BRIDGE_PORT` | `8789`（回退） | 兼容的 HTTP 端口覆盖 |
| `WX_BRIDGE_HOST` | `127.0.0.1` | 监听地址；容器内设 `0.0.0.0` |
| `WX_BRIDGE_DATA_DIR` | XDG 核心目录 | 仅运行时覆盖核心 SQLite 数据目录（不使用仓库 `./data`） |
| `WX_BRIDGE_ADMIN_TOKEN` | 自动生成 | 管理令牌；未设置时使用 CLI 私有 `admin.token` 文件 |
| `WX_BRIDGE_TZ` | `Asia/Shanghai` | 免打扰与日期边界时区 |
| `WX_BRIDGE_ENABLE_MOCK` | 非生产为 `1` | 是否允许创建模拟适配器账号（生产默认关闭） |
| `WX_BRIDGE_ENABLE_DEV_ROUTES` | `0` | 开发路由（模拟入站、注入风控信号）；演示脚本使用 |
| `WX_BRIDGE_LOG_LEVEL` | `info` | Fastify 日志级别 |
| `WX_BRIDGE_WEBHOOK_TIMEOUT_MS` | `8000` | Webhook 投递超时 |
| `WX_BRIDGE_TICK_MS` | `300` | 调度器轮询间隔 |

## 已知限制

- SQLite 单机部署；不支持多实例共享同一数据目录。
- 图片/文件等富媒体消息当前只入库并展示，不自动回复、不通过 outbox 发送（仅 `text`）。
- 真实微信连通性依赖 sidecar；wx-bridge 原生内核协议在 macOS arm64 上已完成登录、主动发送、回声入库与私聊入站自动回复验证（见 [real-device-test.md](../docs/real-device-test.md)）；群聊 @、离线重连等仍为已知未验证项。
