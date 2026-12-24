# Acceptance
## Result
FAIL

首轮 9 项 Required Rework 的实现修复均已在当前 HEAD `d74bc24` 落地：`npm test` 44/44、类型检查、构建、Python sidecar 9/9 单测及本轮独立 `/tmp` 探针全部通过，认证边界、账号删除、风控双通道去重与暂停状态机、永久一次性标记、规则试跑上下文、Webhook 重启恢复和静态守卫幂等均达到返工要求。

但第二轮整体复验仍发现会阻止通过的真实偏差：

1. **群聊 @ 机器人判定按子串匹配，会误响应 @ 其他成员的消息**。机器人昵称为「小桥」时，群消息 `@小桥流水\u2005你好` 被当作已 @ 机器人，去除 `@小桥` 后匹配规则并排队回复；`/api/rules/test` 试跑也因复用同一函数返回命中。这违反 Spec 第 3/4 节及验收标准第 4 条「群聊默认必须 @ 机器人」，且线上与试跑一致地给出错误结果。
2. **两处文档/部署配置与实现相悖**：`docs/anti-ban.md` 动态策略表把禁用账号动作写为 `block`（实现与同篇前文均为 `cancel`/`cancelled`）；`docs/deployment.md` 与 compose 注释称可在 `.env` 设置 `WX_BRIDGE_ADMIN_TOKEN`，但 `docker-compose.yml` 对应映射被注释，实际不会传入容器。

因此本轮判 **FAIL**。主缺陷为首轮 9 项之外、新复验发现的群聊 @ 边界缺陷；文档/配置偏差为低严重度但属于验收标准第 13 条的明确一致性缺口。修复范围小，无需推翻既有返工。

## Spec Coverage

1. **通过 — 服务启动、健康检查、登录/登出、Bearer/Cookie 与未认证 401**
   - 全局 `onRequest` 钩子只匿名放行 `GET /api/healthz` 与 `POST /api/auth/login`；`GET /healthz` 不位于 `/api/` 前缀，直接公开且与 `/api/healthz` 为同一 handler（[app.ts](../../server/src/app.ts#L87-L107)、[auth.ts](../../server/src/routes/auth.ts#L61-L72)）。
   - 匿名访问 `/api/auth/session`、`/api/auth/logout`、`/api/accounts` 和错误 Bearer 均返回 401；Cookie 登录下发 HttpOnly + SameSite=Strict，登出清除 Cookie（[auth.test.ts](../../server/test/auth.test.ts#L5-L61)、本轮 `npm test`）。
   - 前端把 `/api/auth/` 路径的 401 排除在全局登出广播外，使 `session` 401 进入登录页；其他 API 401 清空会话缓存；顶栏退出调用 `POST /api/auth/logout` 后置未登录（[api.ts](../../web/src/lib/api.ts#L45-L56)、[App.tsx](../../web/src/App.tsx#L57-L72)）。
   - 独立无头 Chrome 探针：登录 → 进入控制台 → 删除账号 → 退出登录 → 回到登录页，退出后 `session=401`、`accounts=401`、`/healthz=200`；无页面异常。

2. **通过 — 账号 CRUD、启停、暂停/恢复与适配器状态机**
   - `DELETE /api/accounts/:id` 先 `adapters.stop` 再删除账号；外键级联清理 `contacts/messages/outbox/risk_events`，按账号消息涉及会话清理 `rule_hits/rule_once`，全局规则保留，重复删除 404（[runtime.ts](../../server/src/services/runtime.ts#L124-L129)、[accounts.ts](../../server/src/services/accounts.ts#L279-L292)、[routes/accounts.ts](../../server/src/routes/accounts.ts#L46-L50)）。
   - `session_expired` 对 `online/offline` 仅置离线并记录 `risk_reason=session_expired`；对 `paused/risk_paused` 只写事件，不改状态、`risk_until`、`risk_reason` 或计数（[accounts.ts](../../server/src/services/accounts.ts#L257-L277)）。适配器上线/离线仅在 `offline/online` 间转换，不覆盖暂停（[accounts.ts](../../server/src/services/accounts.ts#L149-L173)）。
   - 到期 `autoResumeDue`、人工 `resume` 均按适配器连接状态恢复并唤醒队列，不重置连续风控计数（[runtime.ts](../../server/src/services/runtime.ts#L135-L154)）。
   - 本轮回归测试及独立探针均通过：手动暂停/风控暂停经 `session_expired` 与断线重连仍保持暂停；风控到期自动恢复后发送；删除账号后关联表为 0、404 正常、sidecar 账号不再重连；无头 Chrome 删除入口可用。多账号共享同一 `conversationId` 的规格级限制见 Regression Risks。

3. **通过 — 入站去重、入库、联系人更新、isSelf 忽略、暂停时不自动回复**
   - `MessageService.ingest` 以 `(accountId, externalId)` 查询并按唯一索引去重；重复直接返回、不触发规则/Webhook；入库同步 upsert 联系人（[messages.ts](../../server/src/services/messages.ts#L51-L131)）。
   - `AccountRuntime.handleInbound` 在 `isSelf` 与重复时短路，否则触发规则与 `message.inbound` Webhook（[runtime.ts](../../server/src/services/runtime.ts#L156-L170)）。
   - `RuleService.onInbound` 要求账号启用且 online；图片等非文本和自身回声不入规则（[rules.ts](../../server/src/services/rules.ts#L255-L258)）。现有自动化测试覆盖去重、图片、自身回声与暂停入库不回复（[rules.test.ts](../../server/test/rules.test.ts#L161-L216)）。

4. **未通过 — 规则匹配、范围、@、冷却/日上限/一次性、模板、优先级、试跑、正则**
   - 五种匹配、范围与 `scopeIds`、冷却、滚动 24 小时日上限、一次性永久标记、模板变量、优先级回退、非法正则 422、试跑不检查冷却/上限均实现并通过测试（[rules.ts](../../server/src/services/rules.ts)、[rules.test.ts](../../server/test/rules.test.ts)、[rework.test.ts](../../server/test/rework.test.ts#L301-L401)）。
   - 一次性标记已独立到 `rule_once(rule_id, conversation_id)`，35 天清理只删 `rule_hits`；删除规则级联、删除账号清理会话标记；独立探针 36 天后同会话不再命中 once、新会话可命中（[migrations.ts](../../server/src/db/migrations.ts#L158-L170)、[rules.ts](../../server/src/services/rules.ts#L231-L248)、[rules.ts](../../server/src/services/rules.ts#L301-L307)）。
   - 试跑已复用 `extractTextForMatching`，按当前/指定账号取昵称、时区与 `requireMention`，执行 `scopeIds`；多账号未指定 400、不存在 404；前端默认传当前账号且不再要求手工去 @（[rules.ts](../../server/src/services/rules.ts#L192-L228)、[RulesPage.tsx](../../web/src/pages/RulesPage.tsx#L86-L117)）。
   - **未通过点：群聊 @ 提及边界错误**。`extractTextForMatching` 只做 `trimmed.includes('@' + botName)` 与全局子串删除（[rules.ts](../../server/src/services/rules.ts#L90-L102)）。独立探针在账号昵称「小桥」、`any` 兜底规则下发送群消息 `@小桥流水\u2005你好`：线上 `onInbound` 错误入队「被@时回复」，`POST /api/rules/test` 同样返回 `matched=任意消息兜底`、`reply=被@时回复`。这是 @ 其他成员而非机器人的消息，却通过 @ 守卫并触发规则；试跑复用同一函数使两者一致地错误。需按提及边界修复并补线上与试跑回归。

5. **通过 — Governor 判定顺序、静态守卫、幂等、取消/重试、拟人延迟、节奏持久化**
   - `evaluateSend` 判定顺序与 Spec 一致；禁用账号返回 `cancel('account_disabled')`，调度器写 `cancelled/cancel/account_disabled`（[policy.ts](../../server/src/governor/policy.ts#L117-L182)、[scheduler.ts](../../server/src/governor/scheduler.ts#L115-L130)）。
   - 静态重复/群发守卫、blocked 记录保留 `idempotency_key`、同键重放 429 同一 `outboxId` 且 `idempotent=true`、不新建审计行（[outbox.ts](../../server/src/services/outbox.ts#L48-L178)）；`rework.test.ts` 与 `npm test` 验证。
   - 拟人延迟、窗口额度、免打扰、回复 TTL、全局/会话最小间隔、主动日限额、取消 pending、重试 failed、`pace_until` 持久化均有回归测试；独立探针与测试均通过。

6. **通过 — 风控升级/恢复/7 天重置、双通道去重、risk 不受普通重试上限、transient/invalid 分类**
   - 参考 sidecar 发送失败改为单一 `error.code=risk` 通道，`WxResponse.is_success == False` 按原始文案分类（[wxauto_sidecar.py](../../sidecars/wxauto/wxauto_sidecar.py#L270-L286)）；Python 单测断言发送风险不向 SSE 队列发 `risk`，独立 `report_risk()` 仍可发 SSE（`test_wxauto_send_risk_is_single_channel`）。
   - 核心 `reportRisk` 仅在账号已 `risk_paused` 且距上次计数 ≤10 秒时合并重复信号；窗口外与恢复后的新信号均正常累计且重置/升级暂停（[accounts.ts](../../server/src/services/accounts.ts#L213-L255)）。独立探针结果：一次双通道失败 `riskStrikes=1`、`riskUntil=+1h`、仅 1 条 `risk_triggered` 与 1 个任务；10 秒内重复仍为 1；超过 10 秒升为 2（+4h）；人工恢复后新信号立即升为 3（+16h）。
   - `risk` 失败在调度器走独立分支，不检查 `retry.maxAttempts`，保持 pending 至暂停到期（[scheduler.ts](../../server/src/governor/scheduler.ts#L152-L176)）；测试连续 4 次 risk 仍保留、恢复后发送。1h→4h→16h→24h、7 天重置、自动/人工恢复通过测试。

7. **通过 — Bot 令牌与 `/api/v1/*` 四端点**
   - 令牌明文仅创建时返回一次，库内只存 SHA-256 哈希与前 8 位前缀（`wxbr_` + 3 位），列表不含哈希/明文，删除立即失效（[tokens.ts](../../server/src/services/tokens.ts#L21-L57)、[bot-api.test.ts](../../server/test/bot-api.test.ts#L16-L100)）。
   - `/api/v1/accounts`、`/api/v1/messages`（GET/POST）、`/api/v1/outbox/:id` 鉴权、过滤、202/400/409/422/429 行为通过测试；管理会话亦可调用。

8. **通过 — Webhook 签名、重试持久化、重启恢复**
   - `webhook_deliveries.next_attempt_at` 迁移与 `(status, next_attempt_at)` 索引存在；失败按 `[1000,5000,30000]` 与 `attempts-1` 更新并调度，首次 + 3 次重试共 4 次尝试，成功/最终失败清空 `next_attempt_at`（[migrations.ts](../../server/src/db/migrations.ts#L167-L169)、[webhooks.ts](../../server/src/services/webhooks.ts#L155-L239)）。
   - `Bridge.init` 调用 `recoverPending()` 按剩余延迟重排全部 pending，关闭仅清内存定时器；`attempt()` 在关闭时不再写库，保留 pending 供下次启动。现有测试与本轮独立重启探针（首次 500 → 关闭 → 等待确认无旧重试 → 新进程收到 200）结果：同一 `deliveryId` 续投、`attempts=2`、单条记录、所有请求同 `X-WxBridge-Delivery`、`nextAttemptAt=null`。
   - 正常启动顺序下无重复调度：`scheduleAttempt` 用 `timers.has(deliveryId)` 防重；`recoverPending` 只在 `Bridge.init` 调用一次。at-least-once 在途重复属已披露语义，见 Regression Risks。

9. **通过 — Sidecar 适配器协议与参考实现**
   - `SidecarAdapter` 实现 health Bearer、SSE 解析（注释/多行/CRLF）、message/risk/status、发送响应错误码与 4xx/5xx 兜底分类、断线离线及 1s→30s 重连；`session_expired` 分类符合协议（[sidecar.ts](../../server/src/adapters/sidecar.ts)、[sidecar.test.ts](../../server/test/sidecar.test.ts)）。
   - Python sidecar 9 项单测通过；参考实现发送失败单一通道、`WxResponse` 文案分类、SSE 帧格式与鉴权均有测试。真实微信兼容性未测，按第 12 条披露为非阻塞。

10. **通过 — 服务端测试、类型检查、构建**
    - 实际运行见 Validation：`npm test` 44/44、`npm run typecheck` 通过、`npm run build` 通过、Python unittest 9/9 通过。

11. **通过（代码/构建与局部浏览器实测）— 中文控制台与生产静态托管**
    - 登录、概览、消息、自动回复、发送队列、风控中心、账号、接入页面与账号删除/退出登录/试跑上下文改动均在代码中可核对；无演示数据面板，mock 仅在账号表单作为受服务端开关控制的开发用途选项（[AccountsPage.tsx](../../web/src/pages/AccountsPage.tsx)、[RulesPage.tsx](../../web/src/pages/RulesPage.tsx)、[App.tsx](../../web/src/App.tsx)）。
    - 本轮用无头 Chrome 对构建产物完成登录、账号删除与退出登录闭环，无页面异常/console error（仅首次 session 与登出后主动探针请求产生预期 401 网络日志）；全站逐页截图未在本轮重新走查，构建与静态托管代码/产物可核对。

12. **通过（按 Spec 第 12 条口径，非阻塞）— 真实微信链路披露与替代证据**
    - [README.md](../../README.md#L19)、[README.zh-CN.md](../../README.zh-CN.md#L19)、[real-device-test.md](../../docs/real-device-test.md#L5-L18) 与 sidecar README 均明确说明真实微信账号未在本机实测、CUA 访问审批超时、无 Windows + wxauto 环境，未暗示已实测；提供协议级测试、跨进程 mock 联调记录与 A–H 真机手册。
    - 本机环境核对：macOS 26.4、WeChat 4.2.1 既存、Node v24.24.0、Python 3.9.6；本轮未尝试绕过授权或启动真实微信收发。

13. **未通过（低严重度一致性问题）— 文档、README、Docker 部署文件与实现一致性**
    - README 双语链接互指、Banner/三枚徽章/许可证/测试数量 44+9 与实现基本一致；本地 Markdown 链接扫描 45 个、0 断链；`tokens.css` 误引用已清除，Sidecar 面板已补 `Authorization: Bearer` 说明。
    - **文档偏差 A**：[anti-ban.md](../../docs/anti-ban.md#L44-L47) 动态策略表第 1 行仍写 `block | account_disabled`，与同一文档前文第 38 行的 `cancelled` 及实现 `cancel('account_disabled')` 相悖。
    - **文档/配置偏差 B**：[deployment.md](../../docs/deployment.md#L22) 与 [docker-compose.yml](../../docker-compose.yml#L18-L19) 注释称可在 `.env` 设置 `WX_BRIDGE_ADMIN_TOKEN`，但 compose 的 `WX_BRIDGE_ADMIN_TOKEN` 映射行被注释。实测 `WX_BRIDGE_ADMIN_TOKEN=dummy-token-0123456789 docker compose config` 输出环境变量无该项，容器仍会改用自动生成令牌。
    - 附带小项：[implementation.md](../../specs/spec-001-wx-bridge-core/implementation.md#L31-L34) 的 Validation 段仍保留首轮 36/8 数据；下文 Rework 更新已写 44/9，建议标注为历史首轮数据，避免误读。

14. **通过 — Git 分支、提交格式、工作区与敏感文件**
    - 当前分支 `dev`，HEAD `d74bc24`；`48efbc0..HEAD` 有 4 个提交（`fd46b0c fix:`、`781339d test:`、`b1245cb docs:`、`d74bc24 docs:`），提交信息均为 `<type>: <中文说明>`；未 push、未改写历史。
    - 验收前工作区干净；126 个跟踪文件中无数据库、日志、`dist`、`node_modules`、真实令牌/私钥；仅 `.env.example` 占位被跟踪。本轮按任务要求只新增未提交的 `acceptance.md`，未修改业务代码/测试/配置。

15. **已执行（结论 FAIL，触发返工与再次独立验收）**
    - 本报告由第二轮独立验收 Agent 完成并写入 `specs/spec-001-wx-bridge-core/acceptance.md`；因 Issues 中的真实缺陷，不能进入最终通过，须修复后另起独立验收复验。

## Rework Verification

1. **R1 单个 risk 双通道重复计入 — 已修复**
   - sidecar 发送异常与风险 `WxResponse` 不再发 SSE risk；核心增加 10 秒风控去重。证据：[wxauto_sidecar.py](../../sidecars/wxauto/wxauto_sidecar.py#L270-L286)、[accounts.ts](../../server/src/services/accounts.ts#L213-L255)、[rework.test.ts](../../server/test/rework.test.ts#L49-L104)、Python `test_wxauto_send_risk_is_single_channel`，以及本轮独立探针（`strikes=1`、首档 1h、1 条 `risk_triggered`；窗口内重复仍 1；>10s 或人工恢复后新信号正常升级）。

2. **R2 `session_expired` 解除暂停 — 已修复**
   - `markSessionExpired` 保留 `paused/risk_paused` 及其 `risk_until/risk_reason` 与计数；上线/离线状态转换同样不覆盖暂停。证据：[accounts.ts](../../server/src/services/accounts.ts#L149-L173)、[accounts.ts](../../server/src/services/accounts.ts#L257-L277)、[rework.test.ts](../../server/test/rework.test.ts#L150-L240) 及本轮独立探针（手动暂停/风控暂停经 `session_expired`、断开重连仍暂停，到期自动恢复后发送）。

3. **R3 账号 CRUD 缺少删除 — 已修复（主路径）**
   - 新增 `DELETE /api/accounts/:id`、服务停止适配器+级联删除+清理 `rule_hits/rule_once`、规则保留、404 与前端确认入口。证据：[routes/accounts.ts](../../server/src/routes/accounts.ts#L46-L50)、[runtime.ts](../../server/src/services/runtime.ts#L124-L129)、[accounts.ts](../../server/src/services/accounts.ts#L279-L292)、[AccountsPage.tsx](../../web/src/pages/AccountsPage.tsx#L39-L46) 与删除按钮；`rework.test.ts` + 本轮独立探针（含 sidecar 删除后 1.3s 内无重连请求）+ 无头 Chrome 删除实际成功。共享 `conversationId` 的跨账号清理边界见 Regression Risks。

4. **R4 `oncePerConversation` 35 天后失效 — 已修复**
   - 迁移 v2 新增 `rule_once`；判断改查该表；`rule_hits` 35 天清理只影响滚动表；删除规则级联、删除账号按会话清理。证据：[migrations.ts](../../server/src/db/migrations.ts#L158-L170)、[rules.ts](../../server/src/services/rules.ts#L231-L248)、[rules.ts](../../server/src/services/rules.ts#L301-L307)、[rework.test.ts](../../server/test/rework.test.ts#L301-L335) 及本轮 36/40 天独立探针（旧会话只命中一次，新会话可命中，删除规则后两张表均清空）。

5. **R5 规则试跑与线上语义不一致 — 首轮缺口已修复，但 @ 边界存在新缺陷**
   - 试跑已复用 `extractTextForMatching`，使用账号昵称/时区/`requireMention` 与 `scopeIds`，支持单/多账号/零账号语义；前端默认传当前账号并移除手工去 @ 文案。证据：[rules.ts](../../server/src/services/rules.ts#L192-L228)、[RulesPage.tsx](../../web/src/pages/RulesPage.tsx#L86-L117)、[rework.test.ts](../../server/test/rework.test.ts#L341-L401)，`npm test` 与独立试跑探针通过。
   - 但共享的 `extractTextForMatching` 以子串判定 @，导致线上与试跑对 `@小桥流水\u2005你好` 同样误判为 @「小桥」机器人（见 Spec Coverage 第 4 条与 Issues 1）。因此 R5 的具体返工项已落地，但 Spec 第 4 条 @ 语义仍未完全满足。

6. **R6 认证边界与健康路径不一致 — 已修复**
   - 匿名边界仅剩 `/healthz`、`/api/healthz`、`POST /api/auth/login`；匿名 `session/logout` 401；新增 `/healthz` 并保留别名，Docker HEALTHCHECK 改用 `/healthz`；前端 401→登录与退出登录闭环，登录失败提示改用 `Message`。证据：[app.ts](../../server/src/app.ts#L87-L107)、[auth.ts](../../server/src/routes/auth.ts#L61-L72)、[auth.test.ts](../../server/test/auth.test.ts#L5-L61)、[App.tsx](../../web/src/App.tsx#L57-L72)、[LoginPage.tsx](../../web/src/pages/LoginPage.tsx)，无头 Chrome 实测通过。

7. **R7 Webhook 重试不跨重启 — 已修复**
   - 迁移 v2 持久化 `next_attempt_at`，失败先落库再调度，`Bridge.init` 调用 `recoverPending()`，关闭保留 pending；总尝试次数 4 次与延迟索引正确。证据：[migrations.ts](../../server/src/db/migrations.ts#L167-L169)、[webhooks.ts](../../server/src/services/webhooks.ts#L126-L246)、[bridge.ts](../../server/src/bridge.ts#L102-L107)、[rework.test.ts](../../server/test/rework.test.ts#L465-L564) 与本轮独立重启探针（同一 deliveryId 续投至 delivered，单条记录，`attempts=2`）。

8. **R8 一致性小项（令牌前缀/禁用终态/blocked 幂等键/risk 重试上限及文档）— 实现项均已修复**
   - 令牌前缀 `secret.slice(0, 8)` 与测试/架构文档一致；禁用账号终态 `cancelled/cancel/account_disabled`；blocked 记录保留幂等键且同键重放 429 同 id；risk 不受 `maxAttempts` 约束且文档已同步（[tokens.ts](../../server/src/services/tokens.ts#L29)、[policy.ts](../../server/src/governor/policy.ts#L127)、[scheduler.ts](../../server/src/governor/scheduler.ts#L160-L163)、[outbox.ts](../../server/src/services/outbox.ts#L55-L63)）。
   - 不存在的 `tokens.css` 引用已从决策/架构/技术栈文档删除；Sidecar 面板补全 Bearer 说明。仍有两处文档/部署一致性残留（anti-ban 表动作、compose 令牌传递），见 Spec Coverage 第 13 条与 Issues 2–3。

9. **R9 返工后复验 — 本轮已执行，结论 FAIL**
   - 本轮重新运行全部要求的自动化检查、独立组合探针与局部无头浏览器验证；因新发现 @ 边界缺陷与文档/配置偏差，需返工后再由新的独立验收 Agent 复验。

## Validation
- Risk Level: S3
- Evidence Reviewed / Checks Performed:
  - **规范与文档**：`AGENTS.md`、`constitution/{mission,tech-stack,roadmap}.md`、`.ai/rules/{backend-design,frontend-design}.md`、`.ai/decisions/0001`–`0006`、`specs/spec-001-wx-bridge-core/{spec,plan,implementation,acceptance-round1,rework}.md`、双语 README、`docs/{research,architecture,anti-ban,sidecar-protocol,deployment,real-device-test}.md`、`sidecars/wxauto/README.md`、`Dockerfile`、`docker-compose.yml`、`.env.example`。
  - **代码与提交审查**：`git status --short --branch` → `## dev`；`git log --oneline --decorate -20` 确认 `48efbc0..HEAD` 4 个提交；`git diff 48efbc0..HEAD --stat` → 46 files changed, 1331 insertions(+), 183 deletions(-)。逐项审阅重写的 `accounts/runtime/rules/outbox/webhooks/policy/scheduler`、`migrations`、`app/auth/accounts` 路由、`sidecar` 适配器与 Python 参考实现、前端 `App/AppState/api/RulesPage/AccountsPage/LoginPage/IntegrationsPage` 及相关测试；核对 sidecar 单通道、去重窗口、暂停状态机、删除级联、rule_once、Webhook 持久恢复、静态守卫幂等、禁用取消、令牌前缀与认证边界。
  - **实际命令（本轮执行）**：
    - `npm test` → **44 tests / 44 pass / 0 fail / 0 skipped**（duration 2851.543ms）。
    - `npm run typecheck` → server 与 web `tsc --noEmit` 均通过。
    - `npm run build` → Vite 7 构建成功（5326 modules；`dist/assets/index-CGxB5Nft.css` 28.24 kB、`index-CT4_zjAa.js` 1,413.17 kB / gzip 454.94 kB），server `tsc` 通过。
    - `cd sidecars/wxauto && python3 -m unittest -v test_sidecar.py` → **Ran 9 tests，OK**（5.107s）。
  - **独立 `/tmp` 组合探针**（不修改仓库；`node --import tsx /tmp/wx-bridge-acceptance-probe.mts`）：
    - 侧车 SSE risk + POST /messages risk 双通道：`strikes=1`、`riskUntil=now+1h`、1 条 `risk_triggered`、任务 pending `send_risk_paused`；10 秒内重复仍 1；超过 10 秒升 2（+4h）；人工恢复后新信号升 3（+16h） → PASS。
    - `session_expired` 经手动暂停/风控暂停 + 断开重连：状态、`risk_until`、计数保留；到期后自动恢复发送 → PASS。
    - 删除账号：适配器停止、4 张账号子表清零、`rule_hits/rule_once` 清理、规则保留、404、其它账号在线；sidecar 删除后 1.3s 无重连 → PASS。
    - 36 天后 once 永久有效、新会话可命中、删除规则级联清两张表 → PASS。
    - Webhook 关闭/重启：同一 delivery 续投并 delivered、单条记录、`attempts=2`、所有请求同 `X-WxBridge-Delivery` → PASS。
    - 额外观察：群聊 `@小桥流水\u2005你好` 被昵称「小桥」误判 @ 并线上入队、试跑命中 → **复现缺陷**。
  - **独立无头 Chrome 探针**（`node /tmp/wxbridge-ui-probe.mjs`，对构建产物 `node server/dist/index.js`）：登录页正常 → 输入管理令牌登录进入控制台 → 账号页删除 mock 账号「UI探针账号」→ 退出登录回到登录页；退出后同一页面上下文 `fetch` `/api/auth/session=401`、`/api/accounts=401`、`/healthz=200`；`pageErrors=[]`、`consoleErrors=[]`，仅预期 401 网络日志。
  - **其它核对**：本地 Markdown 链接扫描 45 个 0 断链；`git ls-files` 无数据库/日志/密钥/临时文件，仅 `.env.example` 为例外；`git diff 48efbc0..HEAD --check` 无空白错误；`docker compose config -q` 通过；`WX_BRIDGE_ADMIN_TOKEN=... docker compose config` 核对发现令牌未传入容器。
  - **未执行/未独立复核**：真实微信账号与 Windows + wxauto 真机（按 Spec 第 12 条为非阻塞披露）；Docker 构建/容器冒烟（指令说明 Lead 已执行，本轮仅静态核对 Dockerfile/compose 与 `docker compose config`，未重跑构建）；全站逐页无头浏览器截图重跑（本轮只独立实测登录/删除/退出及构建/静态托管，其余 UI 以代码与既有证据核对）；未创建 git commit、未 push、未修改业务代码/测试/配置。

## Issues

### 中严重度
1. **群聊 @ 机器人按子串误判（阻断）**：`extractTextForMatching()` 用 `trimmed.includes('@' + botName)` 且 `split(token).join('')`，没有提及边界（[rules.ts](../../server/src/services/rules.ts#L90-L102)）。当机器人昵称是另一个群成员昵称的前缀（如「小桥」与「小桥流水」）时，`@小桥流水\u2005你好` 会被错误视为 @ 机器人并剥离成 `流水 你好`，命中规则（包括 `any` 兜底）并发送；`/api/rules/test` 因复用同一函数也返回命中。复现证据见 Validation 独立探针。违反 Spec §3/§4「群聊默认必须 @ 机器人、去除 @昵称」及验收标准第 4 条。建议按完整提及边界判定（例如 `@昵称` 后为空白/U+2005/U+00A0/文本结束或明确的提及分隔符，且不把更长昵称的前缀当作机器人），对线上 `onInbound` 与 `/api/rules/test` 各补 `@小桥流水` 不应命中、`@小桥\u2005你好` 应命中的回归；同时处理账号昵称为空字符串时的回退，并同步更新文档中的测试数量。

### 低严重度 / 一致性
2. **防封文档动作表与实现相悖**：[docs/anti-ban.md](../../docs/anti-ban.md#L44-L47) 第 1 行写账号禁用动作为 `block`，而 Spec §4、同篇第 38 行与实现均为 `cancel`（`cancelled`，原因 `account_disabled`）。应改为 `cancel`（并说明进入 `cancelled` 而非 `blocked`）。
3. **Compose 管理令牌文档/配置不一致**：[docs/deployment.md](../../docs/deployment.md#L22) 和 [docker-compose.yml](../../docker-compose.yml#L18-L19) 表示可在 `.env` 设置 `WX_BRIDGE_ADMIN_TOKEN`，但 compose 映射行被注释，实测环境变量不会传入服务；设置 `.env` 后仍会生成并使用 `/data/admin-token.txt`。应取消注释并传默认空值，或将文档改为明确要求先取消 compose 行注释。
4. **历史验证数字未标注**：[implementation.md](../../specs/spec-001-wx-bridge-core/implementation.md#L31-L34) 仍写 36/8，而下文 Rework 更新写 44/9。若作为历史首轮记录可接受，建议标注「首轮实施时」以免与当前基线混淆；若本轮新增测试，所有 README/部署/真机文档中的 44/9 计数也需同步。

## Regression Risks
- **真实微信/Windows wxauto 未验证**：开发机为 macOS 26.4，微信 4.2.1 存在但 CUA 授权超时且无 Windows + 已授权 wxauto 环境；参考 sidecar 的 `WxautoDriver`（`SendMsg` 返回对象/异常文案/会话监听 `--chats`）仅协议级与单测验证，真实账号兼容性与防封效果仍不确定。按 Spec 第 12 条披露为非阻塞。
- **发送 at-least-once 窗口**：进程在 sidecar/mock 适配器成功发送后、`messages` 写入或 `outbox` 标 `sent` 前崩溃，重启会复位 `sending → pending` 并再次发送；同一条消息的重复投递需由真实 sidecar/接收方或后续幂等机制处理。现有测试未覆盖真实崩溃窗口。
- **Webhook at-least-once 重复**：请求已发到接收端但结果未落库时进程关闭/崩溃，重启会以相同 `X-WxBridge-Delivery` 再投；接收方必须按该 header 幂等。`attempts` 只在结果落库时递增，关闭期间的未决尝试不计入尝试数，但总 HTTP 请求可能超过 4 次边界。
- **SSE 鉴权日志与被动会话失效**：浏览器对 `GET /api/events` 的 401 不能读取状态码，`useBridgeEvents` 会按 3 秒重连并在控制台产生网络 401 提示；若用户空闲且会话失效，页面可能先显示「实时连接中断」而不立即跳登录，直到下一次 API 401 触发全局登出。属于已观察的前端可观测性限制。
- **多账号共享同一 `conversationId`**：按 Spec 固定的 `rule_hits(rule_id, conversation_id)` / `rule_once(rule_id, conversation_id)` 不含 `account_id`，两个账号使用相同 `conversationId`（如同一好友/群）时会共享冷却、日上限与一次性标记；删除其中一个账号按会话清理时也会移除另一账号在该会话的标记（本轮独立探针复现：删除账号 A 后，账号 B 可在同一 `conversationId` 再次命中 once 规则）。这是 Spec 数据模型层的跨账号耦合，若业务要求「其它账号完全不受影响」需修订 Spec 键与迁移。
- **数据写入非单事务**：`AccountService.delete` 的三条清理/删除语句，以及 `RuleService.onInbound` 的 outbox 入队与 `rule_hits/rule_once` 写入为连续同步语句而非显式事务；极端进程/磁盘中断下可能出现部分提交（如已入队未记命中、命中标记已清但账号删除失败）。单进程 SQLite 下日常风险低，建议后续用事务包裹。
- **SQLite 单实例与内存调度**：仅支持单进程单数据目录；多实例共享同一 SQLite/进程内定时器会破坏发送串行与 Webhook 调度假设（已在文档声明）。
- **时区/日历边界**：免打扰与额度的“24 小时/日”窗口基于固定毫秒/本地时区计算，跨 DST 或非默认时区的边界未单独验证；默认 `Asia/Shanghai` 无 DST，当前回归未覆盖所有 IANA 时区。

## Required Rework
1. **修复群聊 @ 提及边界（阻断）**：在 `extractTextForMatching`（或等价的统一提及解析函数）中仅接受完整机器人提及并正确剥离，不得把 `@小桥流水` 等更长昵称当作 `@小桥`；账号昵称空白时回退到账号名/合理默认。补线上 `RuleService.onInbound` 与 `POST /api/rules/test` 回归用例：`@小桥\u2005你好` 命中、`@小桥流水\u2005你好` 不命中的 `any` 兜底场景（以及昵称前/后缀或重复 @ 的合理边界），并确保群聊未 @ 仍不触发。
2. **修正文档动作表**：将 `docs/anti-ban.md` 动态策略表第 1 行由 `block` 改为 `cancel`，与 `cancelled/account_disabled` 及 Spec/实现一致。
3. **修正 Docker 管理令牌配置/文档**：让 `docker-compose.yml` 真正从 `.env` 传入 `WX_BRIDGE_ADMIN_TOKEN`（或明确修订文档说明需取消注释），确保文档所述固定令牌方式在 `docker compose config` 中可见，并同步 compose 注释。
4. **复验与计数同步**：修复后重新运行 `npm test`、`npm run typecheck`、`npm run build`、Python sidecar 单测及新增 @ 回归；同步 README/README.zh-CN/部署/真机文档中的测试数量（当前 44/9），随后另起新的独立验收 Agent 复验；不得只以文档披露替代行为修复。
