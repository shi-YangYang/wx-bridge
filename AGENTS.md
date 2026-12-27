# AGENTS.md — wx-bridge 项目 Agent 说明

本文件是 wx-bridge 仓库内的开发约束。通用 SDD 流程继承自团队 `agents-md/AGENTS.md`，本文件只记录本项目的事实、目录与命令。

## 必读顺序

1. `AGENTS.md`（本文件）
2. `constitution/mission.md` → `constitution/tech-stack.md` → `constitution/roadmap.md`
3. `.ai/rules/backend-design.md`、`.ai/rules/frontend-design.md`（全部有效规则）
4. 当前 Spec：`specs/spec-001-wx-bridge-core/spec.md`、`plan.md`
5. 相关决策：`.ai/decisions/`
6. 实施流程：`.ai/workflows/implementation.md`

## 项目事实

- 项目：**wx-bridge**，自托管的个人微信机器人桥接服务。
- 模式：`NEW`（仓库仅含 LICENSE，从零初始化）。
- 默认开发分支：`dev`；主分支 `main`；远端 `origin`。
- 用户已授权：每完成一部分即创建本地 commit；未授权 push、PR、合并或改写历史。
- 业务目录：`server/`（核心服务）、`web/`（管理控制台）、`sidecars/`（微信侧适配器）、`scripts/`（演示与验证脚本）。目录职责详见 `constitution/tech-stack.md`。

## 常用命令

```bash
npm install            # 安装 server / web / cli 依赖（npm workspaces）
npm run dev            # 唯一启动入口：自动构建、复用/扫码登录，启动原生 daemon + sidecar + 核心(:8789) + Vite(:5173，代理到同一核心)
npm run build          # 手动重建 web/dist 与 server/dist（npm run dev 会自动执行）
npm test               # 服务端测试（node:test + tsx）
npm run test:cli       # CLI 单元与集成测试
npm run typecheck      # server 与 web 类型检查
```

全栈统一由 `npm run dev` 拉起（默认只监听回环地址）；CLI 用于管理/排障，不再作为独立启动入口：

```bash
npm run cli -- status --json  # 查看三层进程、核心就绪状态与微信账号状态
npm run cli -- doctor         # 自检：构建/内核/权限/端口/鉴权/就绪探针
npm run cli -- send <会话ID> <文本...>
npm run cli -- logs sidecar --follow
```

## 硬性约束

- 所有外发消息必须经过 `SendGovernor`（`server/src/governor/`）与 outbox，不允许适配器或其他路由绕过队列直发。
- 适配器只负责传输；业务状态变更、限流判定、写入分别由领域服务、Governor、仓储负责（见 backend-design 规则）。
- 前端面向正式使用：不混入演示/模拟开关；模拟适配器仅在账号接入表单中作为开发用途选项出现，并由服务端 `WX_BRIDGE_ENABLE_MOCK=1`（默认开发环境开启）控制。
- 不把真实凭证写入日志、文档或提交；`ADMIN_TOKEN`、Bot 令牌、Webhook 密钥、sidecar API Key 均不入库到仓库。
- 不创建 git commit 之外的历史改写操作；不 push。
- 测试与文档必须如实区分「已执行」与「未执行（环境限制）」；真实微信账号测试记录见 `docs/real-device-test.md`。
- **唯一启动入口 `npm run dev`**（本地与服务器一致）：自动构建最新 web+server 产物、调用 CLI 登录（复用已保存设备登录态，否则显示扫码登录页）、拉起原生内核 daemon、sidecar、核心（`127.0.0.1:8789`，XDG 数据目录）以及 Vite 控制台（`127.0.0.1:5173`，代理 `/api` 到同一核心）；Ctrl+C/SIGTERM 停止 Vite 并清理全部服务。不要再运行 `npm start`（已禁用并提示改用 dev）、workspace 子服务（`npm run dev -w server` / `-w web`）、`npm run cli -- login/up/serve` 或直接 `node server/dist/index.js` 作为另一套入口；不再使用仓库 `./data` 与独立 `:8787` 开发核心。登录态/配置/SQLite/日志统一在 `~/.config/wx-bridge`、`~/.local/share/wx-bridge`、`~/.local/state/wx-bridge`。
- **服务端网络边界**：核心（`127.0.0.1:8789`）、Vite 开发控制台（`127.0.0.1:5173`）、CLI 登录页（`127.0.0.1:18992`）、sidecar（`127.0.0.1:18991`）与原生内核（`127.0.0.1:18990`）默认只监听回环地址；对外只通过 HTTPS 反向代理暴露核心，不要把内部端口暴露到公网。服务器上的扫码登录通过 SSH 端口转发访问登录页，或读取保存的二维码图片完成。日志、PID、数据和令牌必须写入可配置的持久目录，不写仓库、不写命令行参数。
