# Acceptance

## Result

PASS

本轮在 HEAD `72ced3a`（`dev`）独立复验。第四轮两处文档问题均已修复；`68846b3..HEAD` 仅涉及 `specs/` 下 4 个文档文件，无业务代码、测试或配置改动。全部要求的自动化检查通过：服务端测试 **46/46**、TypeScript 类型检查、构建、Python sidecar 单测 **9/9**、Compose 配置校验；抽查核心实现与 R1–R12 未发现回退。真实微信未实测属于 Spec 第 12 条已披露的非阻塞项。

## Spec Coverage

1. **通过 — 启动、健康检查、认证与 401 边界**
   - [app.ts](../../server/src/app.ts#L87-L107) 仅匿名放行 `GET /api/healthz` 与 `POST /api/auth/login`，`/healthz` 不落入 `/api/` 前缀；[auth.ts](../../server/src/routes/auth.ts#L61-L72) 注册 `/healthz` 及别名 `/api/healthz`，`session`、`logout` 均需认证。`npm test` 的 3 项认证测试全部通过。

2. **通过 — 账号 CRUD、启停、暂停/恢复与适配器状态机**
   - [accounts.ts](../../server/src/services/accounts.ts#L279-L292) 删除前由 [runtime.ts](../../server/src/services/runtime.ts#L122-L129) 停止适配器，随后清理该账号会话的 `rule_hits/rule_once`、删除账号并触发外键级联，规则保留、不存在返回 404。
   - [accounts.ts](../../server/src/services/accounts.ts#L149-L173) 的适配器状态转换不覆盖 `paused/risk_paused`；[accounts.ts](../../server/src/services/accounts.ts#L257-L277) 对暂停账号的 `session_expired` 仅记录事件，保留状态、`risk_until` 与风控计数。对应回归通过。

3. **通过 — 入站去重、入库、联系人、isSelf 与暂停不回复**
   - [messages.ts](../../server/src/services/messages.ts#L51-L131) 按 `(accountId, externalId)` 去重并 upsert 联系人；[runtime.ts](../../server/src/services/runtime.ts#L156-L170) 对重复与 `isSelf` 提前返回；[rules.ts](../../server/src/services/rules.ts#L268-L270) 要求账号启用且 `online`、仅处理文本。现有规则/桥接测试通过。

4. **通过 — 规则匹配、@ 边界、永久一次性、模板、试跑与正则校验**
   - [extractTextForMatching](../../server/src/services/rules.ts#L98-L115) 使用转义昵称与完整边界正则：右侧仅允许结尾或空白/U+2005/NBSP，左侧仅排除 ASCII 字母、数字与 `._%+-`；仅匹配成功才剥离，随后把 U+2005/NBSP 归一为普通空格并折叠空白。本轮独立纯函数探针确认：`@小桥\u2005你好`、`@小桥\u00a0你好`、`请@小桥 看下`、`请@小桥\u2005看下`、`你好 @小桥`、重复 `@小桥` 正确命中/剥离；`@小桥流水\u2005你好`、`@小桥2\u2005你好`、`x@小桥`、`hello@小桥`、`user.name@小桥`、`123@小桥` 均返回 `null`；空白昵称返回 `null`；私聊与 `requireMention=false` 保留原文。
   - [rules.ts](../../server/src/services/rules.ts#L205-L242) 的试跑与 [onInbound](../../server/src/services/rules.ts#L268-L320) 共用该函数；试跑使用账号昵称、时区、`requireMention`、`scopeIds` 上下文。一次性标记存于独立 `rule_once`，不受 `rule_hits` 35 天清理影响（[rules.ts](../../server/src/services/rules.ts#L244-L255)、[migrations.ts](../../server/src/db/migrations.ts#L158-L170)）。`rules.test.ts` 与 `rework.test.ts` 相关用例通过。

5. **通过 — Governor、静态守卫、幂等、禁用终态与节奏**
   - [policy.ts](../../server/src/governor/policy.ts#L117-L182) 按 Spec 顺序判定，账号禁用返回 `cancel('account_disabled')`；[scheduler.ts](../../server/src/governor/scheduler.ts#L115-L130) 写入 `cancelled/cancel/account_disabled`。
   - [outbox.ts](../../server/src/services/outbox.ts#L48-L178) 拦截记录保留 `idempotencyKey`，同键重放返回 429、同一 `outboxId` 与 `idempotent=true`；拟人延迟、额度、免打扰、TTL、取消/重试与 `paceUntil` 持久化相关测试通过。

6. **通过 — 风控升级、去重、risk 不受 `maxAttempts`、`session_expired`**
   - [accounts.ts](../../server/src/services/accounts.ts#L213-L255) 对已 `risk_paused` 且 10 秒内重复的信号去重，否则按 1h→4h→16h→24h 升级并保留 7 天重置逻辑；[scheduler.ts](../../server/src/governor/scheduler.ts#L152-L163) 的 `risk` 分支不检查普通重试上限，任务保留待恢复；`transient/offline` 仍受上限约束，`invalid/unsupported` 直接失败。
   - [wxauto_sidecar.py](../../sidecars/wxauto/wxauto_sidecar.py#L263-L286) 发送失败仅经 `error.code` 返回，保留独立 `report_risk()`；Python 单通道测试与 Node 风控回归均通过。

7. **通过 — Bot 令牌与 `/api/v1/*`**
   - [tokens.ts](../../server/src/services/tokens.ts#L21-L57) 仅保存 SHA-256 与 `secret.slice(0, 8)` 前缀，明文只返回一次；`bot-api.test.ts` 覆盖令牌鉴权/哈希、四个端点和错误码并通过。

8. **通过 — Webhook 签名、重试持久化与重启恢复**
   - [migrations.ts](../../server/src/db/migrations.ts#L158-L170) 持久化 `next_attempt_at` 并建立索引；[webhooks.ts](../../server/src/services/webhooks.ts#L126-L246) 按持久化计划重试（首次 + 3 次，共 4 次尝试），终态清空 `next_attempt_at`，关闭时保留 pending，由 [bridge.ts](../../server/src/bridge.ts#L102-L107) 启动时调用 `recoverPending()` 恢复。签名与重启续投回归通过。

9. **通过 — Sidecar 适配器与参考实现**
   - [sidecar.ts](../../server/src/adapters/sidecar.ts#L118-L305) 实现 health Bearer、SSE 消息/risk/status、错误分类、断线离线与 1s→30s 重连；[wxauto_sidecar.py](../../sidecars/wxauto/wxauto_sidecar.py#L263-L286) 的发送单通道及 `WxResponse` 分类已实现。Node sidecar 测试与 Python 9 项单测通过；真实微信兼容性未验证，见第 12 条。

10. **通过 — 自动化测试、类型检查与构建**
    - 本轮实际执行：`npm test` **46 tests / 46 pass / 0 fail**（8 个测试文件，`rework.test.ts` 10 项）；`npm run typecheck` 通过；`npm run build` 通过（Vite 5326 modules + server tsc）；`cd sidecars/wxauto && python3 -m unittest -v test_sidecar.py` **Ran 9 tests / OK**。输出摘要见 Validation。

11. **通过（静态与构建复核；按约束未运行浏览器/CUA）— 中文控制台与生产托管**
    - 登录 401→登录页、顶栏退出（[App.tsx](../../web/src/App.tsx#L57-L72)）、账号删除确认（[AccountsPage.tsx](../../web/src/pages/AccountsPage.tsx#L185-L201)）、账号/会话感知试跑（[RulesPage.tsx](../../web/src/pages/RulesPage.tsx#L84-L117)）、mock 受服务端 `features.mock` 控制（[AccountsPage.tsx](../../web/src/pages/AccountsPage.tsx#L221-L323)）均存在；`web` 类型检查与生产构建通过。根据本轮任务约束未启动控制台或使用 CUA，UI 交互结论基于当前代码、构建及既有验收证据。

12. **通过（按 Spec 第 12 条口径，非阻塞）— 真实微信未实测已如实完整披露**
    - [real-device-test.md](../../docs/real-device-test.md#L5-L30) 明确记录真实微信收发**未执行**、两次 CUA 授权审批超时（`APP_ACCESS_TIMED_OUT`）、无 Windows + wxauto 环境，未暗示已实测；同时提供跨进程 mock 联调证据、A–H 真机步骤与记录模板。双语 README 同样未夸大真实链路验证状态。

13. **通过 — 文档、部署配置、README 与测试清单一致**
    - 第四轮残留 1 已修复：[implementation.md](implementation.md#L11) 现写“8 个测试文件（第二轮返工后当前基线 46 项；首轮为 36 项，见 Validation 历史基线）”，首轮 36/8 在 Validation 明确标为历史，当前 46/9 与 [第 55 行](implementation.md#L55) 一致。
    - 第四轮残留 2 已修复：[plan.md](plan.md#L60-L61) 已将规则 CRUD/校验/试跑归入 `rules.test.ts`，不再列出不存在的 `rules-api.test.ts`，并注明 @ 边界回归位于 `rework.test.ts`；实际为 8 个测试文件 + `helpers.ts`、46 项，与 [预计文件](plan.md#L83) 一致。README 双语、部署、真机手册中的当前计数均为 46/9；历史报告/历史段落中的 44、36、8 仅作为阶段记录保留。
    - [anti-ban.md](../../docs/anti-ban.md#L42-L58) 动态表第 1 行为 `cancel`→`cancelled`（非 `blocked`）；Compose 将 `${WX_BRIDGE_ADMIN_TOKEN:-}` 传入服务（[docker-compose.yml](../../docker-compose.yml#L18-L19)）并与 [deployment.md](../../docs/deployment.md#L22) 一致。仓库 Markdown 本地链接扫描 267 个、0 缺失。

14. **通过 — Git 分支、提交范围、格式与工作区**
    - 当前分支 `dev`、HEAD `72ced3a`；`git diff --name-status 68846b3..HEAD` 仅 4 个 `specs/spec-001-wx-bridge-core/` 文档文件（新增 `acceptance-round4.md`，修改 `implementation.md`、`plan.md`、`rework.md`），无业务代码/测试/配置改动；`git diff 68846b3..HEAD --check` 无输出；近期提交均符合 `<type>: <中文说明>`。写本报告前工作区干净，128 个跟踪文件中未见数据库、真实环境文件、日志或密钥；写后仅本报告未跟踪，未 commit/push。

15. **通过 — 独立验收程序**
    - 本轮独立完成文档/代码核对、要求命令与纯函数探针，并生成本报告；未修改任何业务代码、测试、配置或其它文档，未 commit/push。

## Rework Verification

- **R1（单次 risk 双通道重复计入）— 已修复**：参考 sidecar 发送失败只返回 `error.code=risk`，独立 `report_risk()` 才发 SSE（[wxauto_sidecar.py](../../sidecars/wxauto/wxauto_sidecar.py#L263-L286)）；核心 10 秒去重（[accounts.ts](../../server/src/services/accounts.ts#L213-L255)）。Node 组合回归与 Python `test_wxauto_send_risk_is_single_channel` 通过。
- **R2（`session_expired` 解除暂停）— 已修复**：[accounts.ts](../../server/src/services/accounts.ts#L149-L173) 上线/离线转换不覆盖暂停；[accounts.ts](../../server/src/services/accounts.ts#L257-L277) 仅对 `paused/risk_paused` 记录事件并保留状态、计时与计数。回归通过。
- **R3（账号删除）— 已修复**：`DELETE /api/accounts/:id` 先停适配器、清理 `rule_hits/rule_once` 再级联删除，重复删除 404，前端有 Popconfirm 入口（[runtime.ts](../../server/src/services/runtime.ts#L124-L129)、[accounts.ts](../../server/src/services/accounts.ts#L279-L292)、[AccountsPage.tsx](../../web/src/pages/AccountsPage.tsx#L185-L201)）；回归通过。
- **R4（once 标记永久性）— 已修复**：独立 `rule_once` 表，35 天清理只作用于 `rule_hits`，删除规则级联、删除账号按会话清理（[migrations.ts](../../server/src/db/migrations.ts#L158-L170)、[rules.ts](../../server/src/services/rules.ts#L244-L255)）；40 天回归通过。
- **R5（规则试跑与线上一致）— 已修复**：试跑与线上共用 `extractTextForMatching`，使用账号昵称、时区、`requireMention` 与 `scopeIds`，支持单/多/零账号语义；前端传当前账号及可选会话（[rules.ts](../../server/src/services/rules.ts#L205-L242)、[RulesPage.tsx](../../web/src/pages/RulesPage.tsx#L84-L117)）；回归通过。
- **R6（认证边界与健康路径）— 已修复**：仅 `/healthz`、`/api/healthz`、`POST /api/auth/login` 匿名；`session`、`logout` 匿名 401；前端 401 进登录页并提供退出入口（[app.ts](../../server/src/app.ts#L87-L107)、[auth.ts](../../server/src/routes/auth.ts#L61-L72)、[App.tsx](../../web/src/App.tsx#L57-L72)）；认证测试通过。
- **R7（Webhook 重试不跨重启）— 已修复**：`next_attempt_at` 持久化、`recoverPending()` 启动恢复、4 次总尝试、关闭保留 pending（[webhooks.ts](../../server/src/services/webhooks.ts#L126-L246)、[bridge.ts](../../server/src/bridge.ts#L102-L107)）；重启续投回归通过。
- **R8（一致性小项）— 已修复**：令牌前缀 8 位（[tokens.ts](../../server/src/services/tokens.ts#L29)）；禁用待发任务为 `cancelled/account_disabled`（[scheduler.ts](../../server/src/governor/scheduler.ts#L115-L121)）；`blocked` 保留并重放幂等键（[outbox.ts](../../server/src/services/outbox.ts#L48-L63)）；`risk` 不受 `maxAttempts` 限制（[scheduler.ts](../../server/src/governor/scheduler.ts#L152-L163)）；`tokens.css` 误引用已移除、Sidecar 面板 Bearer 说明已补。
- **R9（复验）— 已修复并复核**：R1–R8 对应代码与测试均仍在，本轮全部要求的自动化检查通过，未发现回退。
- **R10（群聊 @ 完整昵称边界）— 已修复**：[rules.ts](../../server/src/services/rules.ts#L86-L115) 使用字面转义昵称与完整边界正则，`@小桥流水`、`@小桥2`、邮箱样式均不误判；`rework.test.ts` 的纯函数、线上与试跑回归通过。
- **R11（anti-ban 动作表）— 已修复**：[anti-ban.md](../../docs/anti-ban.md#L42-L58) 第 1 行为 `cancel`→`cancelled`，并说明不是守卫拦截的 `blocked`。
- **R12（Compose 管理令牌映射）— 已修复**：[docker-compose.yml](../../docker-compose.yml#L18-L19) 已启用 `${WX_BRIDGE_ADMIN_TOKEN:-}`；实测未设置时配置为 `""`，设置 `compose-check-token-0123456789` 时原值传入。
- **最终 @ 边界补充（紧邻中文/标点、邮箱样式拒绝、U+2005/NBSP 归一）— 已修复**：[rules.ts](../../server/src/services/rules.ts#L88-L115) 左侧仅排除 ASCII 字母/数字/`._%+-` 并保留紧邻中文/标点的提及；右侧允许结尾或空白/U+2005/NBSP；匹配后归一空格并折叠。本轮独立探针与 [rework.test.ts](../../server/test/rework.test.ts#L408-L521) 均通过，线上与试跑共用同一函数。

## Validation
- Risk Level: S3
- Evidence Reviewed / Checks Performed:
  - **文档/规范审阅**：`spec.md`、`implementation.md`、`plan.md`、`acceptance-round1.md`、`acceptance-round2.md`、`acceptance-round4.md`、`rework.md`、双语 README、`docs/{anti-ban,deployment,sidecar-protocol,real-device-test,architecture}.md`、[docker-compose.yml](../../docker-compose.yml)。
  - **代码抽查**：`server/src/services/{rules,accounts,messages,outbox,tokens,webhooks,runtime}.ts`、`server/src/governor/{policy,scheduler}.ts`、`server/src/app.ts`、`server/src/routes/auth.ts`、`server/src/db/migrations.ts`、`server/src/bridge.ts`、`server/src/adapters/sidecar.ts`、`sidecars/wxauto/wxauto_sidecar.py` 发送/风控段、前端登录/试跑/删除相关路径，以及 `server/test/rework.test.ts` 的 @ 边界用例和测试目录清单。
  - **Git**：`git diff --name-status 68846b3..HEAD` → 仅 `acceptance-round4.md`（A）、`implementation.md`、`plan.md`、`rework.md`（M）；`git diff 68846b3..HEAD --check` 无输出；`git branch --show-current`=`dev`，HEAD=`72ced3a`；写报告前 `git status --short --branch` 为干净的 `## dev`。
  - **`npm test`** → `tests 46`、`pass 46`、`fail 0`、`skipped 0`（约 2.86s）；测试文件 8 个，`rework.test.ts` 声明 10 项。
  - **`npm run typecheck`** → server 与 web `tsc --noEmit` 均通过。
  - **`npm run build`** → Vite v7.3.8 构建成功（5326 modules，JS 1,413.17 kB / gzip 454.94 kB，CSS 28.24 kB），server `tsc` 通过。
  - **`cd sidecars/wxauto && python3 -m unittest -v test_sidecar.py`** → `Ran 9 tests in 5.110s`、`OK`。
  - **`docker compose config -q`** → exit 0；未设置 `WX_BRIDGE_ADMIN_TOKEN` 时输出 `WX_BRIDGE_ADMIN_TOKEN: ""`；设置 `WX_BRIDGE_ADMIN_TOKEN=compose-check-token-0123456789` 时输出同值。
  - **独立 @ 纯函数探针**（`node --import tsx --input-type=module -e ...`，不落盘）：19 组输入覆盖空格/U+2005/U+00a0/紧邻中文/邮箱样式/更长昵称/重复提及/空白昵称/元字符昵称/私聊/无需 @，全部符合 Spec；结果摘要见 Spec Coverage 第 4 条与 Rework Verification。
  - **文档一致性**：当前状态计数统一为服务端 46 项 / Python 9 项、8 个测试文件；`rules-api.test.ts` 不再出现在计划清单；`implementation.md:11` 已更新并标明历史基线；仓库 Markdown 本地链接 267 个、0 缺失；128 个跟踪文件无数据库、日志、真实环境文件或密钥。
  - **未执行（符合本轮约束）**：CUA、真实微信、AppleScript、桌面操作、长期服务、Docker 构建/容器启动、浏览器复跑。未修改业务代码/测试/配置/文档，未 commit/push；仅写入本报告。

## Issues

无阻断性缺陷。第四轮遗留的两项文档问题（`implementation.md` 的 44 项旧计数、`plan.md` 不存在的 `rules-api.test.ts`）均已修复；本次文档改动范围仅限 `specs/`，未发现实现与文档承诺相悖。

## Regression Risks

- **真实微信链路仍未验证**：macOS 26.4 + 微信 4.2.1 下 CUA 授权审批两次超时（`APP_ACCESS_TIMED_OUT`），且无 Windows + wxauto 环境；`WxautoDriver` 的 `SendMsg` 返回对象/异常文案/监听会话行为未经真机验证，防封阈值为启发式，不保证不被限制或封禁（Spec 第 12 条已披露，非阻塞）。
- **wxauto sidecar 未在 Windows 真机运行**：依赖 wxauto 3.9.x 文档接口，版本差异可能需要调整；新会话需加入 `--chats` 并重启 sidecar。
- **发送 at-least-once 窗口**：适配器发送成功到 `messages` 写入/outbox 标记 `sent` 之间崩溃，重启复位 `sending → pending` 可能重发；真实 sidecar/业务侧需承受该窄窗口重复。
- **Webhook at-least-once 与计数边界**：请求已到接收端但结果未落库时崩溃会以同一 `X-WxBridge-Delivery` 再投；关闭瞬间在途尝试不计入 `attempts`，跨崩溃重启的总 HTTP 请求数可能超过 4 次。
- **多账号共享同一 `conversationId`**：`rule_hits/rule_once` 按 `(rule_id, conversation_id)` 记录，不同账号使用同一会话 ID 会共享冷却/上限/一次性标记，删除其中一个账号也会按会话清理另一账号的标记；这是当前 Spec 数据模型的已知耦合。
- **数据写入非显式事务**：账号删除的清理/删除，以及规则命中的入队/命中标记写入为连续同步语句，极端中断可能部分提交；单进程 SQLite 下日常风险低，建议后续包事务。
- **单实例与 UI 未本轮复跑**：SQLite/调度器/Webhook 定时器假设单进程单数据目录；本轮按约束未独立重跑浏览器全流程，仅完成代码、构建与既有证据核对。

## Required Rework

无。本轮结论为 PASS；真实微信与 Windows wxauto 真机验证仍待具备相应授权的环境后按 `docs/real-device-test.md` 补测。
