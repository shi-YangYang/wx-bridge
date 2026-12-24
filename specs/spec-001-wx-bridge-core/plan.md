# Plan-001 — wx-bridge MVP 实施计划

## 涉及模块

- `server/src/db`：连接、迁移、索引。
- `server/src/governor`：`profiles.ts`（限额档案）、`policy.ts`（纯函数 `evaluateSend`）、`scheduler.ts`（出队、调用适配器、失败分类、风控暂停与恢复）。
- `server/src/services`：`accounts`、`messages`、`rules`、`outbox`、`tokens`、`webhooks`、`events`（EventBus）、`risk`。
- `server/src/adapters`：接口、`mock`、`sidecar`（HTTP + SSE）、registry。
- `server/src/routes`：`auth`、`admin`（accounts/messages/rules/outbox/overview/tokens/webhooks）、`bot-api`、`dev`、`events`（SSE）。
- `web/src`：主题、API 客户端、8 个页面与共享组件、beUI 动效组件。
- `sidecars/wxauto`：Python sidecar 参考实现 + 本地单测。
- `scripts`、部署文件与文档。

## 修改顺序（每步一个 commit）

1. 调研与 SDD 文档结构（constitution / specs / decisions / rules / research）。
2. 工程骨架：根 workspaces、server 配置、依赖、配置模块、数据库迁移与类型。
3. 领域与 Governor：profiles、policy 纯函数与单测。
4. 服务层与适配器：EventBus、Accounts、Messages、Rules、Outbox、SendScheduler、Mock/Sidecar 适配器。
5. 路由层：auth、admin、bot-api、dev、SSE；`buildApp` 组装；集成测试。
6. 前端：主题/布局/登录 → 概览 → 消息 → 规则 → 队列 → 风控 → 账号 → 接入；构建与视觉核验。
7. sidecar 参考实现、演示与冒烟脚本、部署文件。
8. 文档收尾（README 双语、Banner、架构/防封/协议/部署/真实设备测试）、生产模式冒烟。
9. 独立验收（子 Agent）→ 返工（如有）→ 最终提交。

## 数据流

```text
sidecar/mock ──inbound──▶ MessageService.ingest ──▶ messages/contacts
                                   │
                                   ├─▶ RuleService.handleInbound ─▶ OutboxService.enqueue(source=rule,
                                   │                                         priority=10, 拟人延迟)
                                   ├─▶ EventBus("message") ──▶ SSE ──▶ 控制台
                                   └─▶ WebhookService.publish("message.inbound")

Bot API / 控制台 ──▶ OutboxService.enqueue(source=api/dashboard)

OutboxService ──静态守卫(长度/重复/群发)──▶ outbox(pending)
SendScheduler.tick(now)
   ├─ 到期 pending（priority DESC, created_at ASC）
   ├─ AccountService 处理到期 risk_paused → online/offline
   ├─ buildGovernorContext（usage 计数、lastSentAt、最新入站、次额度）
   ├─ evaluateSend(ctx, now) → send | defer(until, reason) | expire/block
   ├─ 记录 decision/reason/nextAttemptAt
   └─ send ⇒ Adapter.send(to, text)
                ├─ ok ⇒ 写 messages(out)，outbox=sent，paceUntil=now+gap+jitter
                ├─ risk ⇒ AccountService.reportRisk()（暂停 + 事件）→ 任务 pending 待恢复
                ├─ transient/offline ⇒ 退避重试或 failed
                └─ invalid/unsupported ⇒ failed
```

## 接口变化

全新 API。管理端：`/api/auth/*`、`/api/overview`、`/api/accounts*`、`/api/messages`、`/api/conversations`、`/api/rules*`、`/api/outbox*`、`/api/tokens*`、`/api/webhooks*`、`/api/events`；健康检查 `/healthz`（别名 `/api/healthz`，匿名）。Bot：`/api/v1/accounts`、`/api/v1/messages`、`/api/v1/outbox/:id`。开发（仅 `WX_BRIDGE_ENABLE_DEV_ROUTES=1`）：`/api/dev/accounts/:id/{inbound,risk,fault,disconnect,connect}`。

## 测试计划

- `test/helpers.ts`：临时数据目录建 app（可注入 FakeClock 与 rng）、登录、轮询等待、测试用 HTTP webhook 接收器、FakeSidecar HTTP/SSE 服务。
- `test/policy.test.ts`：纯策略全部判定与边界。
- `test/rules.test.ts`：规则 CRUD、正则校验、试跑接口；匹配、范围、@ 提及、冷却、日上限、一次性、模板、优先级。
- 群聊 @ 提及完整昵称边界（`@小桥流水` 不误判、`请@小桥 看下` 可命中、邮箱样式拒绝、U+2005/NBSP 归一）的纯函数、线上与试跑回归位于 `test/rework.test.ts`（与第二轮/第三轮返工的其他回归合并在同一文件）。
- `test/bridge.test.ts`：mock 入站→规则→队列→发送端到端；重复/群发；幂等；暂停/恢复；取消/重试。
- `test/governor-queue.test.ts`：额度延迟、免打扰、养号、回复窗口/TTL、拟人延迟、全局节奏、风控熔断升级/恢复、transient/invalid 分类。
- `test/bot-api.test.ts`：令牌创建/哈希/鉴权、发送/查询/幂等/错误码；Webhook 签名、重试、投递记录。
- `test/sidecar.test.ts`：真实 HTTP+SSE 假 sidecar 的连接、入站、发送、风险事件、错误分类、断线重连、离线。
- `test/auth.test.ts`：登录 Cookie、Bearer、登出、session/logout 未认证 401、`/healthz` 与 `/api/healthz`、mock 禁用。
- `test/rework.test.ts`（首轮独立验收返工新增）：风控 SSE+发送错误双通道去重、risk 失败不受 maxAttempts、`session_expired` 不解除 paused/risk_paused、账号删除与级联清理、once 标记 35 天后仍有效、账号感知试跑、blocked 幂等键重放、禁用账号 cancelled、Webhook 重启续投恢复；第二轮验收新增群聊 @ 提及完整昵称边界（纯函数 + 线上/试跑一致性）回归。
- `sidecars/wxauto/test_sidecar.py`：Python sidecar 协议单测（health/401、SSE、发送成功与错误映射、消息转换、风控单通道与 WxResponse 分类）。

## 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| 异步适配器/SSE 导致测试不稳定 | 用轮询 `waitFor` + 注入时钟；测试结束 `app.close()` 清理定时器与连接 |
| 调度器与 enqueue 并发 | 单进程同步 SQLite；tick 互斥标志；`sending` 状态防重发；启动复位 |
| 时间/时区判定错误 | 统一 `Clock`；免打扰用 Intl 分区计算；策略单测覆盖跨午夜 |
| 限额计数把 blocked/expired 算进去 | 只统计 `status='sent'` 且 `sent_at` 在窗口内 |
| beUI + AntD 样式冲突 | Tailwind 仅处理 beUI 类；`@source` 限定组件目录；视觉截图核验 |
| 真实微信无法在本机验证 | sidecar 协议级测试 + 真实设备测试手册 + 如实披露 |

## 预计文件

见 `constitution/tech-stack.md` 目录职责；约 60 个源文件；服务端测试 8 个测试文件 + helpers（46 项，含 `rework.test.ts` 回归）、Python sidecar 单测 9 项；6 篇 docs + 双语 README + sidecar README。
