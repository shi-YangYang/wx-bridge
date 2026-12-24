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

- 项目：**wx-bridge（微信桥）**，自托管的个人微信机器人桥接服务。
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

## 硬性约束

- 所有外发消息必须经过 `SendGovernor`（`server/src/governor/`）与 outbox，不允许适配器或其他路由绕过队列直发。
- 适配器只负责传输；业务状态变更、限流判定、写入分别由领域服务、Governor、仓储负责（见 backend-design 规则）。
- 前端面向正式使用：不混入演示/模拟开关；模拟适配器仅在账号接入表单中作为开发用途选项出现，并由服务端 `WX_BRIDGE_ENABLE_MOCK=1`（默认开发环境开启）控制。
- 不把真实凭证写入日志、文档或提交；`ADMIN_TOKEN`、Bot 令牌、Webhook 密钥、sidecar API Key 均不入库到仓库。
- 不创建 git commit 之外的历史改写操作；不 push。
- 测试与文档必须如实区分「已执行」与「未执行（环境限制）」；真实微信账号测试记录见 `docs/real-device-test.md`。
