# Implementation Report — Spec-001

## Summary

从空白仓库交付 wx-bridge v0.1.0：TypeScript/Fastify 核心服务（SQLite、账号、消息、规则、发送队列、Governor、Bot API、Webhook、SSE）、React 管理控制台（7 个功能页 + 登录）、Sidecar Protocol v1 与 Python wxauto 参考 sidecar、演示/冒烟脚本、Docker 部署和双语文档。共 12 个提交（含初始化与本报告提交）位于 `dev` 分支，未 push。

## Files Changed

- SDD：`AGENTS.md`、`constitution/`（mission / roadmap / tech-stack）、`specs/`（README、_template、spec-001）、`.ai/decisions/0001`–`0006`、`.ai/rules/`、`.ai/workflows/implementation.md`。
- 服务端 `server/src/`：`config.ts`、`app.ts`、`index.ts`、`bridge.ts`、`db/`、`domain/`、`governor/{profiles,policy,scheduler}.ts`、`adapters/{types,registry,mock,sidecar}.ts`、`services/{accounts,messages,rules,outbox,tokens,webhooks,events,insights,runtime,mappers}.ts`、`routes/{auth,accounts,messages,rules,outbox,integrations,overview,bot-api,dev,events,helpers,schemas}.ts`。
- 服务端测试 `server/test/`：`helpers.ts` 与 8 个测试文件（第二轮返工后当前基线 46 项；首轮为 36 项，见 Validation 历史基线）。
- 前端 `web/src/`：`App.tsx`、`main.tsx`、`theme.ts`、`styles/index.css`、`state/AppState.tsx`、`lib/{api,format,types,useBridgeEvents,ease,utils}.ts`、`components/{ui.tsx,motion/animated-badge.tsx,motion/animated-number.tsx}`（beUI 组件源码经 registry 引入）、`pages/{Login,Overview,Messages,Rules,Outbox,Risk,Accounts,Integrations}Page.tsx`。
- sidecar：`sidecars/wxauto/{wxauto_sidecar.py,test_sidecar.py,README.md,requirements.txt}`。
- 脚本：`scripts/demo.mjs`、`scripts/smoke-sidecar.mjs`。
- 部署：`Dockerfile`、`docker-compose.yml`、`.dockerignore`、`.env.example`、`.gitignore`。
- 文档：`README.md`、`README.zh-CN.md`、`docs/{research,architecture,anti-ban,sidecar-protocol,deployment,real-device-test}.md`、`docs/assets/banner.svg`。

## Important Decisions

- ADR-0001：核心与微信传输解耦，Sidecar Protocol（HTTP + SSE）作为稳定边界。
- ADR-0002：外发唯一路径 outbox → `evaluateSend` → Adapter；静态守卫与动态策略分离；回复窗口、拟人延迟、养号、熔断。
- ADR-0003：`node:sqlite` 存储；管理端 HMAC 无状态 Cookie + Bearer；Bot 令牌哈希存储；SSE 作为管理端实时更新。
- ADR-0004：React + Ant Design 6 承担数据密集控件；beUI `animated-badge` / `animated-number` 源码用于状态徽章与统计数字；Tailwind 仅生成 beUI 类名（跳过 preflight，避免影响 AntD）。
- ADR-0005：单 Lead 串行实施 + 独立验收子 Agent。
- ADR-0006：真实微信链路未在本机实测的范围与披露约定。

## Validation

> 本节为首轮实施完成时的基线记录（当时测试为服务端 36 项 / Python 8 项），保留作历史证据；当前基线见下方「Rework 更新」。

- Risk Level：S3（新项目、多子系统、数据库、认证、构建与发布文件）
- Checks Performed（首轮实施时实际执行并通过）：
  - `npm test -w server` → **36 passed / 0 failed**（认证 3、桥接端到端 4、规则 4、Governor 队列 8、策略 10、Bot API & Webhook 3、Sidecar 适配器 4）。
  - `npm run typecheck`（server + web `tsc --noEmit`）→ 通过。
  - `npm run build` → web `vite build` 通过（`dist/assets/index-*.js` 约 1.41 MB / gzip 454 kB，CSS 28 kB），server `tsc` 通过。
  - `cd sidecars/wxauto && python3 -m unittest -v test_sidecar.py` → **8 tests OK**。
  - 跨进程联调：真实 Node 核心（:8788）⇄ 真实 Python sidecar（`--driver mock`，:8790，Bearer 鉴权）→ 入站 SSE 消息入库 → 规则命中 → 回复经调度器 `POST /messages` 发出 → outbox `sent`。结果为 1 入 1 出，消息内容与状态已核对。
  - 生产构建 UI 流程（无头 Chrome + Playwright，对 `npm run demo` 启动的服务）：登录；消息页发送并等待出站气泡出现；规则新建/试跑/删除；队列筛选；账号弹窗；风控暂停/恢复、模拟 `verification_required` 后提前恢复、限额抽屉切换自定义；创建 Bot 令牌并展示一次性明文；添加 Webhook、触发入站后本地接收端收到签名请求、打开投递记录抽屉查看 payload；Sidecar 页签。**控制台错误 0 条**；各页截图人工核验（概览、消息、规则、队列、风控、账号、登录、接入、弹窗/抽屉）。
  - `docker compose config -q` 通过；`docker build -t wx-bridge:verify .` 成功；容器实际运行验证：`/api/healthz` 200、`/` 返回构建后的控制台、自动生成管理令牌（43 字符）、`/api/overview` 显示 `features {mock:false, devRoutes:false}`、创建 mock 账号 403 `mock_disabled`、`/api/dev/*` 404。验证后已删除临时容器与镜像。
  - `node --check scripts/demo.mjs scripts/smoke-sidecar.mjs` 通过。
- 未执行：
  - **真实微信账号收发测试**（Windows + wxauto 或微信协议 API）未执行。原因：开发机为 macOS，wxauto 需 Windows + 授权；CUA 访问微信审批超时（`APP_ACCESS_TIMED_OUT`），AppleScript 探测无响应；未绕过授权。替代证据见上，真机步骤见 `docs/real-device-test.md`（Spec 验收标准第 12 条只要求披露与提供步骤）。

## Known Limitations

- wxauto sidecar 未在 Windows 真机运行；`WxautoDriver` 依赖 wxauto 3.9.x 文档中的 `WeChat / SendMsg / AddListenChat / GetSession` 接口，wxauto 版本差异可能需要调整该驱动。新会话需加入 `--chats` 并重启 sidecar。
- 只支持文本外发；非文本入站只入库与展示。
- 管理端单令牌、无 RBAC；适合个人/小团队自托管。
- 单机 SQLite，单实例；不支持多实例共享数据目录。
- 防封阈值为经验值，不保证不被限制或封禁。
- 前端打包体积偏大（AntD 全量引入，未做按需拆分），本地管理台可接受。

## Rework 更新（首轮独立验收 FAIL 后）

首轮独立验收见 `acceptance-round1.md`，9 项 Required Rework 已全部修复并补充回归测试，详见 `rework.md`。第二轮独立验收见 `acceptance-round2.md`，提出的群聊 @ 提及边界缺陷与两处文档/配置一致性问题也已修复（详见 `rework.md` 第二轮返工）。当前测试基线：服务端 **46 项**（`rework.test.ts` 含 10 项组合/状态机/持久化/提及边界回归）、Python **9 项**。最新一轮独立验收报告见 `acceptance.md`（历史轮次见 `acceptance-round1/2/4.md`）。原「Known Limitations」中 Webhook 重试不持久的条目已修复移除；其余限制（真实设备未实测、仅文本外发、单实例、阈值不保证等）保持不变。

## Remaining Questions

无阻塞问题。需要用户在具备条件时完成真实微信设备测试并回填 `docs/real-device-test.md` 记录。
