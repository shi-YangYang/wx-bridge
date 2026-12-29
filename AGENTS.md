# AGENTS.md — wx-bridge 项目 Agent 说明

本文件是 wx-bridge 仓库内的开发约束，适用于整个仓库。`native-core/crates/wechat-profile/AGENTS.md` 是该 crate 的补充约束。

## 必读顺序

1. `AGENTS.md`（本文件）
2. `.ai/rules/backend-design.md`
3. `.ai/rules/frontend-design.md`
4. `history.md`（项目阶段与关键实现历史）
5. `.ai/workflows/implementation.md`

涉及 `native-core/crates/wechat-profile` 时，同时阅读该 crate 下的 `AGENTS.md`。

## 文档与许可约定

- 仓库是代码优先仓库：只保留 `README.md`、`AGENTS.md`、前后端设计规范、SDD 实施流程和 `history.md`。
- 除用户明确要求外，不新增其他方案、决策记录、实施报告、验收报告等 Markdown、Word 文档；过程结论直接写入对话回复，确需沉淀历史时更新 `history.md`。
- 项目只保留根目录一个许可证文件 `LICENSE`（MIT，版权人 `shi-yangyang`）；不新增其他 LICENSE、NOTICE、COPYING 或第三方许可声明文件，npm/Cargo 元数据统一声明 `MIT`。

## 项目事实

- 项目：**wx-bridge**，自托管、可审计的个人微信机器人桥接服务。
- 后端：Node.js 24 + TypeScript strict + Fastify 5 + 内置 `node:sqlite`；前端：React 19 + Vite + Ant Design + beUI；原生内核：仓库内 Rust workspace `native-core/`；适配层：`server/native-worker/`（Python 标准库，核心内嵌按账号隔离的 Native Worker 子进程）。
- 默认开发分支 `dev`，主分支 `main`，远端 `origin`。用户已授权每完成一个可独立验证的部分创建一次本地 commit；未授权 push、PR、合并或改写历史。
- 业务目录：
  - `server/`：Fastify 核心，账号/消息/规则/发送治理/Agent/Bot API/OneBot/Webhook。
  - `web/`：中文管理控制台，生产模式由核心托管 `web/dist`。
  - `native-core/`：Rust 原生协议内核（协议、核心、存储、daemon 与 `wx` CLI）。
  - `server/native-worker/`：原生内核的 Python Native Worker（stdio JSON 行 IPC，由核心按账号 spawn 并隔离；无独立 HTTP 端口）。
  - `cli/`：`wx-bridge` 终端入口与服务管理。
  - `scripts/`：原生内核构建、全栈启动、演示与冒烟脚本。

## 常用命令

```bash
npm install            # 安装 server / web / cli 依赖（npm workspaces）
npm run dev            # 唯一启动入口：自动构建并拉起原生 daemon + 核心(:8789，内嵌按账号 Worker) + Vite(:6100)
npm run build          # 重建 web/dist 与 server/dist
npm test               # 服务端测试（node:test + tsx）
npm run test:cli       # CLI 单元与集成测试
npm run typecheck      # server 与 web 类型检查
bash scripts/build-native-core.sh   # 从仓库源码构建原生 wx 内核
```

全栈统一由 `npm run dev` 拉起（默认只监听回环地址），不要再使用 `npm start`、workspace 子服务（`npm run dev -w server` / `-w web`）、`npm run cli -- login/up/serve` 或直接 `node server/dist/index.js` 作为另一套入口。

```bash
npm run cli -- status --json  # 查看三层进程、核心就绪状态与微信账号状态
npm run cli -- doctor         # 自检：构建/内核/权限/端口/鉴权/就绪探针
npm run cli -- send <会话ID> <文本...>
npm run cli -- logs core --follow
```

## 硬性约束

- 所有外发消息必须经过 `SendGovernor`（`server/src/governor/`）与 outbox，不允许适配器或其他路由绕过队列直发。
- 适配器只负责传输；业务状态变更、限流判定、写入分别由领域服务、Governor、仓储负责（见后端规范）。
- 前端面向正式使用：不混入演示/模拟开关；模拟适配器仅在账号接入表单中作为开发用途选项出现，并由服务端 `WX_BRIDGE_ENABLE_MOCK=1`（默认开发环境开启）控制。
- 不把真实凭证写入日志、文档或提交；`ADMIN_TOKEN`、Bot 令牌、Webhook 密钥均不入库到仓库，不写命令行参数。
- 不创建 git commit 之外的历史改写操作；不 push。
- 测试与验证结果必须如实区分「已执行」与「未执行（环境限制）」，不得把未运行写成通过。
- **唯一启动入口 `npm run dev`**（本地与服务器一致）：自动构建最新 web+server 产物、调用 CLI 登录（运行中的会话直接复用；正常关闭后需重新扫码）、拉起原生内核 daemon、核心（`127.0.0.1:8789`，XDG 数据目录；核心按账号内嵌托管 Native Worker 子进程）以及 Vite 控制台（`127.0.0.1:6100`，代理 `/api` 到同一核心）。Ctrl+C/SIGTERM 会先通知微信退出登录、清除本地登录态，再停止 Vite 与全部服务；下次启动需重新扫码。登录态/配置/SQLite/日志统一在 `~/.config/wx-bridge`、`~/.local/share/wx-bridge`、`~/.local/state/wx-bridge`。
- **启动入口保护**：`npm run dev` 在构建和登录前检查 `6100` 端口；端口占用、构建失败或 Vite 异常不会停止已有原生会话、核心与 Worker，只有 Ctrl+C/SIGTERM 才停止全部服务。修改前端或提示词时不要反复重启全栈。
- **服务端网络边界**：核心（`127.0.0.1:8789`）、Vite 开发控制台（`127.0.0.1:6100`）、CLI 登录页（`127.0.0.1:18992`）与原生内核（`127.0.0.1:18990`）默认只监听回环地址；Native Worker 使用 stdio，不监听任何端口。对外只通过 HTTPS 反向代理暴露核心，不要把内部端口暴露到公网。服务器上的扫码登录通过 SSH 端口转发访问登录页，或读取保存的二维码图片完成。
- 日志、PID、数据和令牌必须写入可配置的持久目录，不写仓库、不写命令行参数。
