# Rework Report — 首轮独立验收 FAIL 的返工记录

首轮独立验收报告（`acceptance-round1.md`，结论 FAIL）提出 9 项 Required Rework。以下逐项记录修复方式、涉及位置与验证证据。全部修复后在 `dev` 分支重新提交，并另起独立验收 Agent 复验（结果见 `acceptance.md`）。

## R1（高）单个 `risk` 失败被重复计入风控

- **根因**：参考 sidecar 在风险异常时既发布 SSE `risk` 事件又让 `POST /messages` 返回 `error.code=risk`；核心分别经 AccountRuntime（SSE）与 SendScheduler（发送错误）调用 `reportRisk`，两次 `strikes += 1`，一次失败直接到 4h 档。
- **修复**（双保险）：
  - sidecar 改为**单一通道**：`WxautoDriver.send()` 捕获风险异常时只抛出 `SidecarSendError('risk')`，不再发布 SSE `risk`；`WxResponse.is_success == False` 也按原始文案用 `classify_text()` 分类（风控文案 → `risk`）。保留 `report_risk()` 作为独立监测（看门狗等）的唯一 SSE 上报入口。
  - 核心 `AccountService.reportRisk` 增加 10 秒去重窗口：账号已处于 `risk_paused` 且 `now - lastRiskAt ≤ 10s` 时重复 `risk` 信号直接返回当前账号（不加计数、不延长、不写事件、不触发 `risk.triggered` Webhook），保护第三方 sidecar 双通道上报。
- **回归测试**：
  - `server/test/rework.test.ts`「发送返回 risk 与 SSE risk 同时上报只计一次风控」：FakeSidecar 在同一次发送中先 `emit('risk')` 再返回 `risk` 错误 → `riskStrikes=1`、`riskUntil=now+1h`、`risk_triggered` 事件 1 条、任务保留 `send_risk_paused`；随后 10 秒内再发 SSE `risk` 仍为 1 次。
  - `sidecars/wxauto/test_sidecar.py::test_wxauto_send_risk_is_single_channel`：风险异常与风险 `WxResponse` 只产生 `SidecarSendError('risk')`，SSE 队列为空；独立 `report_risk()` 仍能发布 `event: risk`。
- **文档**：`docs/sidecar-protocol.md` 增加「单一通道原则」；`docs/anti-ban.md`、`sidecars/wxauto/README.md` 同步。

## R2（高）`session_expired` 解除手动/风控暂停

- **根因**：`AccountService.markSessionExpired` 无条件写 `status='offline'`，账号后续上线时 `applyAdapterStatus` 把 `offline` 改为 `online`，绕过 `paused/risk_paused`。
- **修复**：`markSessionExpired` 对 `paused`/`risk_paused` 账号只记录 `session_expired` 事件（附 `meta.preservedStatus`），不修改状态、`risk_until`、`risk_reason` 与计数；对 `online/offline` 维持置离线 + `risk_reason=session_expired`（重新上线后清除）。`AccountRuntime.handleRisk` 对已删除账号的迟到事件直接忽略。
- **回归测试**：`server/test/rework.test.ts`「session_expired 不把 paused / risk_paused 降级为可被上线覆盖的 offline」：手动暂停 → `session_expired` → 断开/重连 → 仍 `paused`、调度 `account_paused`、入队 409、只有 `resume` 才 online 并发送；风控暂停 → `session_expired` → 断开/重连 → 仍 `risk_paused` 且 `riskUntil/riskStrikes` 不变，到期自动恢复后才发送。

## R3（中）账号 CRUD 缺少删除

- **修复**：
  - 服务：`AccountRuntime.deleteAccount(id)` 先 `adapters.stop(id)`（断开 SSE/停止重连）再 `AccountService.delete(id)`；`AccountService.delete` 校验存在（404 `account_not_found`），清理该账号会话的 `rule_hits/rule_once`，删除账号行（外键级联联系人、消息、outbox、风控事件），发出 `{deletedId}` 事件；全局规则保留。
  - 路由：`DELETE /api/accounts/:id` → `{ok:true}`。
  - 控制台：账号卡片新增「删除」按钮 + Popconfirm（说明级联范围，危险按钮）；删除当前选中账号后 `AppState` 自动切到剩余账号。
- **回归测试**：`server/test/rework.test.ts`「删除账号——停止适配器、级联清理关联数据、404 语义与不影响其它账号」：验证 adapter 断开、5 张子表数据为 0、`rule_hits/rule_once` 清理、规则保留、另一账号不受影响、重复删除 404、新账号在同一会话可重新命中一次性规则。
- **界面验证**：无头 Chrome 流程：控制台添加 mock 账号「UI 删除测试」→ 卡片出现 → 点击删除 → 确认 → 提示「账号已删除」→ 卡片恢复为 1 个且顶栏当前账号自动回到「小桥 · 在线」。

## R4（中）`oncePerConversation` 35 天后失效

- **根因**：一次性判定与冷却/日上限共用 `rule_hits`，而 `rule_hits` 会删除 35 天前记录。
- **修复**：迁移 v2 新增 `rule_once(rule_id, conversation_id, created_at)`（主键 `(rule_id, conversation_id)`，`rule_id` 级联删除）；`isThrottled` 的 once 检查改查 `rule_once`；入队成功后写入 `INSERT OR IGNORE INTO rule_once`；`rule_hits` 的 35 天清理只影响冷却/日上限；删除规则级联清理 `rule_once`，删除账号清理该账号会话的标记。
- **回归测试**：`server/test/rework.test.ts`「oncePerConversation 在 35 天命中清理后仍永久生效，换会话仍可命中」：首次命中后推进 40 天并触发清理 → 同会话再发触发词只走兜底，原会话不再回复；新会话仍命中；核对 `rule_hits` 已清空而 `rule_once` 保留两条。

## R5（中）规则试跑与线上语义不一致

- **修复**：
  - `RuleService.test` 接收 `accountId?`：有账号时按 `effectiveLimits(account)` 取时区与 `group.requireMention`，以账号昵称（`nickname ?? name`）作为 `{{account}}`；单个账号可省略 `accountId` 自动使用，多账号未指定返回 400 `account_required`，指定不存在返回 404，无任何账号时退化为通用机器人名且不要求 @。试跑复用 `extractTextForMatching()`：群聊默认要求 @ 昵称并去除提及；未 @ 返回 `matched=null` 与说明 `note`。`{{nickname}}` 取显式值，私聊可按 `conversationId` 查联系人，否则「朋友」；`{{time}}` 使用账号时区；`scopeIds` 照常生效。
  - 路由 schema `ruleTestSchema` 增加 `accountId?`。
  - 前端试跑默认传当前选中账号；新增可选「会话」下拉（来自当前账号会话，切换私聊/群聊时清空）；文案移除「请手工去掉 @」的错误提示，说明按账号策略模拟；多账号或未选账号时提示先选择账号；结果区优先展示服务端 `note`。
- **回归测试**：`server/test/rework.test.ts`「规则试跑复用账号昵称/时区、群聊 @ 语义与范围限定」：`{{account}}` 渲染真实昵称「小桥/二号」、`{{time}}` 时区正确、群聊无 @ 不命中并有 `@小桥` 说明、`@小桥\u2005机器人` 命中、私聊专属规则在群聊回退兜底、`scopeIds` 需 `conversationId`、单账号自动解析、多账号 400、未知账号 404。
- **界面验证**：无头 Chrome 在演示数据上：私聊「价格多少」命中价格咨询；群聊「欢迎」提示需要 `@小桥`；群聊「@小桥 欢迎」命中群内欢迎并渲染真实模板（截图核验）。

## R6（中）管理认证边界与健康检查路径

- **修复**：
  - 全局钩子只匿名放行 `GET /api/healthz` 与 `POST /api/auth/login`；`/api/auth/session` 与 `/api/auth/logout` 需管理 Cookie 或 Bearer，匿名 401。
  - 注册 `GET /healthz`（Spec 口径），保留 `GET /api/healthz` 为兼容别名；`Dockerfile` HEALTHCHECK 改用 `/healthz`；文档统一说明两者。
  - 前端：会话查询收到 401 时 `data` 为空 → 展示登录页（API 客户端对 `/api/auth/*` 的 401 不广播全局事件）；`Shell` 顶栏新增「退出」按钮，调用 `POST /api/auth/logout` 后置会话为未登录并清空非会话缓存；`LoginPage` 失败/空令牌反馈改为 `App.useApp().message`（不再使用 Alert）。
- **回归测试**：`server/test/auth.test.ts` 更新：`/healthz` 200、匿名 `session`/`logout` 401、带 Cookie `session` 200 且 `logout` 清除 Cookie；其余 401/登录/Cookie 断言保持。
- **界面验证**：无头 Chrome：错误令牌登录提示「管理令牌不正确」（Message）；退出登录回到登录页，`fetch` 实测 `/api/auth/session`、`/api/accounts`、`/api/auth/logout` 均 401、`/healthz` 200；重新登录正常。

## R7（中）Webhook 重试不跨重启

- **修复**：
  - 迁移 v2 给 `webhook_deliveries` 增加 `next_attempt_at` 与 `(status, next_attempt_at)` 索引；`WebhookService` 发送失败后把 `attempts / last_status_code / last_error / next_attempt_at = now + retryDelays[attempts-1]` 写入库再调度下一次；成功/最终失败清空 `next_attempt_at`。
  - `publish` 先入库 `next_attempt_at=now` 并调度；失败记录会先落库 `next_attempt_at`，再 `setTimeout`。
  - `recoverPending()` 在 `Bridge.init()` 启动时调用：查询 `status='pending'` 记录，按剩余延迟（已到期立即）重新调度；关闭时只清内存定时器不改库；关闭期间到达的 fetch 结果不再写库（保持 pending 由下次启动恢复）。语义 at-least-once，接收方可按 `X-WxBridge-Delivery` 去重。
  - 投递 API 返回 `nextAttemptAt`，Webhook 投递抽屉对 pending 记录显示「下次重试时间」。
- **回归测试**：`server/test/rework.test.ts`「Webhook pending 投递在进程关闭/重启后按持久化计划继续重试并送达」：app1 收到 500 → attempts=1 pending 且 `next_attempt_at` 已持久化 → 关闭 app1 → 等待 600ms 确认无旧进程重试 → 用同一数据目录与配置启动 app2（receiver 改为 200）→ 同一 `deliveryId` 被续投并 delivered，`attempts=2`、`nextAttemptAt=null`、投递列表仍只有 1 条、接收端两请求带同一 `X-WxBridge-Delivery`。

## R8（低/一致性）

- **令牌前缀**：改为 `secret.slice(0, 8)`（`wxbr_` + 3 位），与 Spec 与断言一致；`docs/architecture.md` 更新。
- **禁用账号终态**：`evaluateSend` 对 `accountEnabled=false` 返回新动作 `cancel`（`account_disabled`）；调度器调用 `OutboxService.markCancelled` 写入 `status='cancelled', decision='cancel', reason='account_disabled'`（不再落 blocked）。
- **blocked 保留幂等键**：`recordBlocked` 写入 `idempotency_key`；同一键重放被拦截请求时 `enqueue` 返回 429 `duplicate_content`（同原因），`details.outboxId` 为原记录且 `idempotent: true`，不新建记录。
- **risk 与重试上限**：`risk` 失败不受 `retry.maxAttempts` 约束，任务保留 `pending(send_risk_paused)` 至暂停结束重试；`attempts` 仍累计；`transient/offline` 仍受上限约束。测试见 R1 第 2 条（`rework.test.ts`「risk 失败不计入普通重试上限」：连续 4 次 risk 逐级到 24h 仍 pending，恢复后成功）。
- **停用清理**：`setEnabled(false)` 同时清理 `risk_until/risk_reason/pace_until`（保留 `risk_strikes` 供 7 天规则）。
- **文档修正**：删除不存在的 `web/src/styles/tokens.css` 引用（`constitution/tech-stack.md`、`.ai/decisions/0004`、`docs/architecture.md`）；Sidecar 接入面板第 2 步补全 `Authorization: Bearer` 说明；`docs/plan/spec/implementation` 与本文件同步。

## 验证结果（返工后）

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck`（server + web） | 通过 |
| `npm test` | **44 tests / 44 pass / 0 fail**（其中 `server/test/rework.test.ts` 新增 8 项） |
| `npm run build` | web Vite 构建 + server tsc 通过 |
| `cd sidecars/wxauto && python3 -m unittest test_sidecar.py` | **9 tests OK** |
| 跨进程联调：Node 核心（:8788）⇄ Python sidecar `--driver mock`（:8790） | 入站 SSE → 规则 → 队列发送成功；`messages=[('in','sidecar mock 已启动'),('out','pong from bridge')]`，`outbox sent=1` |
| 无头 Chrome（演示数据） | 登录错误 Message、规则试跑（私聊命中 / 群聊无 @ 提示 / @ 后命中）、控制台添加并删除 mock 账号且选中账号自动回退、退出登录后匿名 401 与重新登录；页面运行无脚本错误（控制台仅有故意触发的 401 网络日志） |
| Docker | `docker build` 成功；容器内 `/healthz` 与 `/api/healthz` 200、匿名 session/accounts 401、Cookie 登录后 session 200、`features {mock:false, devRoutes:false}` |

真实微信链路仍未在本机实测，结论与披露见 `docs/real-device-test.md`。
