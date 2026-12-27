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
npm install            # 安装 server / web 依赖（npm workspaces）
npm run dev            # 同时启动核心服务（:8787）与控制台（:5173）
npm run build          # 构建 web 与 server
npm start              # 生产模式启动，服务同时托管 web/dist
npm test               # 服务端测试（node:test + tsx）
npm run typecheck      # server 与 web 类型检查
npm run demo           # 使用临时数据目录启动带模拟账号的演示环境
```

真实微信全栈在服务器上通过 CLI 管理（与核心同机部署，默认只监听回环地址）：

```bash
npm run cli -- login   # 服务器上首次扫码，并拉起原生 daemon / sidecar / 核心
npm run cli -- status --json  # 查看三层进程与微信账号状态（可解析 JSON）
npm run cli -- doctor  # 服务器部署自检：构建/内核/权限/端口/鉴权
npm run cli -- systemd --output ./wx-bridge.service  # 生成 systemd 全栈单元（--mode serve 可生成自愈单元）
npm run cli -- serve   # 前台自愈守护（systemd Type=simple 用）
npm run cli -- up      # 重启全部服务，复用已保存登录态
npm run cli -- down    # 停止 CLI 管理的服务
npm run test:cli       # CLI 单元与集成测试
```

## 硬性约束

- 所有外发消息必须经过 `SendGovernor`（`server/src/governor/`）与 outbox，不允许适配器或其他路由绕过队列直发。
- 适配器只负责传输；业务状态变更、限流判定、写入分别由领域服务、Governor、仓储负责（见 backend-design 规则）。
- 前端面向正式使用：不混入演示/模拟开关；模拟适配器仅在账号接入表单中作为开发用途选项出现，并由服务端 `WX_BRIDGE_ENABLE_MOCK=1`（默认开发环境开启）控制。
- 不把真实凭证写入日志、文档或提交；`ADMIN_TOKEN`、Bot 令牌、Webhook 密钥、sidecar API Key 均不入库到仓库。
- 不创建 git commit 之外的历史改写操作；不 push。
- 测试与文档必须如实区分「已执行」与「未执行（环境限制）」；真实微信账号测试记录见 `docs/real-device-test.md`。
- **CLI 与核心按服务端部署开发**：目标运行环境是无桌面界面的 Linux / macOS 服务器，不依赖本机浏览器或桌面 GUI；通过 SSH、systemd、容器或反向代理运维。`npm start` 是核心 + 控制台的标准生产启动命令；CLI 的 `npm run cli -- login/up` 会在服务器本机编排原生 daemon、sidecar 与同一份核心。两者不要同时运行或共用数据目录。
- **服务端网络边界**：核心、CLI 登录页（`127.0.0.1:18992`）、sidecar（`127.0.0.1:18991`）与原生内核（`127.0.0.1:18990`）默认只监听回环地址；对外只通过 HTTPS 反向代理暴露核心，不要把内部端口暴露到公网。服务器上的扫码登录通过 SSH 端口转发本机访问登录页，或读取保存的二维码图片完成。日志、PID、数据和令牌必须写入可配置的持久目录，不写仓库、不写命令行参数。
