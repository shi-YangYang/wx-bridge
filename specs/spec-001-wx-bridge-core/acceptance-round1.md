# Acceptance
## Result
FAIL

存在会跳过风控升级梯度的双风控计数、会解除手动/风控暂停的状态机缺陷，以及账号删除缺失、一次性规则过期、试跑与真实匹配不一致、认证边界偏离、Webhook 重试不持久等问题。核心自动化测试、类型检查、构建和 Python 单测均通过，但不能抵消上述实现与 Spec 的偏差。

## Spec Coverage

1. **未通过 — 服务启动、健康检查、登录/登出、Bearer/Cookie 与未认证 401**
   - 基本路径可用：`/api/healthz`、登录 Cookie（HttpOnly/SameSite=Strict）、管理 Bearer、管理/ Bot 鉴权测试均通过（[auth.test.ts](../../server/test/auth.test.ts)、[app.ts](../../server/src/app.ts#L87-L106)）。
   - 但 Spec §8 只允许 `/healthz` 与 `/api/auth/login` 不认证，实现额外放行 `/api/auth/logout` 与 `/api/auth/session`；匿名访问两者分别返回 200，而不是 401（[app.ts](../../server/src/app.ts#L90)、[auth.ts](../../server/src/routes/auth.ts#L61-L68)）。
   - 实现只注册 `/api/healthz`，未提供验收标准第 1 条所写的 `/healthz`；Plan 使用 `/api/healthz`，Spec/Plan/实现需统一口径。

2. **未通过 — 账号 CRUD、启停、暂停/恢复、适配器状态机**
   - 创建、查询、更新、启用/停用、暂停/恢复以及 mock/sidecar 上下线已有实现和测试。
   - **账号 CRUD 缺少删除**：没有 `DELETE /api/accounts/:id` 或删除账号的服务/UI 入口，路由清单仅 GET/POST/PATCH（[accounts.ts](../../server/src/routes/accounts.ts)）。
   - **暂停状态会被 `session_expired` 间接解除**：`markSessionExpired` 无条件把账号写成 `offline`（[accounts.ts](../../server/src/services/accounts.ts#L249-L253)），后续适配器 `online:true` 会把 `offline` 改为 `online`（[accounts.ts](../../server/src/services/accounts.ts#L154-L158)）。手动暂停或风控暂停可因此变成可发送状态，违反“适配器上线不覆盖 paused/risk_paused”。
   - 独立复现：手动暂停账号 → `session_expired` → 断线重连，状态为 `paused -> offline -> online`。

3. **通过 — 入站去重、入库、联系人更新、isSelf 忽略、暂停时不自动回复**
   - `MessageService.ingest` 用 `(accountId, externalId)` 查询并依靠唯一索引去重；重复消息直接返回；会 upsert 联系人；`isSelf=true` 在规则和 Webhook 前返回；账号非 online 时 `RuleService.onInbound` 不回复（[messages.ts](../../server/src/services/messages.ts#L51-L131)、[runtime.ts](../../server/src/services/runtime.ts#L149-L163)、[rules.ts](../../server/src/services/rules.ts#L224-L227)）。
   - 自动化测试覆盖 externalId 去重、图片入站、自身回声、暂停入库不回复（[rules.test.ts](../../server/test/rules.test.ts#L161-L216)）。

4. **未通过 — 规则匹配、范围、@、冷却/日上限/一次性、模板、优先级、试跑、正则**
   - 五种匹配、范围、群聊 @ 基础路径、冷却、滚动 24 小时日上限、模板、优先级回退、正则 422 均有实现和通过的测试（[rules.ts](../../server/src/services/rules.ts)、[rules.test.ts](../../server/test/rules.test.ts)）。
   - **每会话一次并非永久**：每次成功命中后会执行 `DELETE FROM rule_hits WHERE hit_at < now - 35 天`（[rules.ts](../../server/src/services/rules.ts#L270-L271)），一次性规则只靠同一张命中表判定，35 天后会被清除。独立复现：36 天后，同一群会话对 `oncePerConversation=true` 规则再次收到回复，累计 2 条。
   - **试跑与真实匹配不一致**：试跑 `RuleService.test` 直接拿原文匹配，不调用 `extractTextForMatching`，不检查群聊是否 @，且硬编码 `account: 'wx-bridge'`、默认昵称“朋友”（[rules.ts](../../server/src/services/rules.ts#L184-L198)）。前端试跑也不传账号/会话上下文，并明确提示用户输入去掉 @ 的正文（[RulesPage.tsx](../../web/src/pages/RulesPage.tsx#L85-L106)、[RulesPage.tsx](../../web/src/pages/RulesPage.tsx#L229)）。独立复现：群聊规则精确匹配“你好”，试跑 `@小桥 你好` 返回不命中，而试跑无 @ 的“你好”反而命中并渲染为 `你好呀 wx-bridge`，与线上行为及 `{{account}}` 应为机器人昵称的约定不符。

5. **未通过 — Governor 判定顺序、静态守卫、幂等、取消/重试、拟人延迟、节奏持久化**
   - 策略判定顺序、窗口计数、养号缩放、免打扰、回复 TTL、拟人延迟、取消/重试、paceUntil 持久化均有通过的单元/端到端测试（[policy.ts](../../server/src/governor/policy.ts)、[outbox.ts](../../server/src/services/outbox.ts)、[policy.test.ts](../../server/test/policy.test.ts)、[governor-queue.test.ts](../../server/test/governor-queue.test.ts)）。
   - **禁用账号的最终状态与 Spec 不符**：Spec 要求账号 `enabled=false` 时“取消（account_disabled）”，实现返回 `block` 并落到 `blocked`（[policy.ts](../../server/src/governor/policy.ts#L126)、[scheduler.ts](../../server/src/governor/scheduler.ts#L120-L123)），不是 `cancelled`。
   - **被静态守卫拦截时幂等键丢失**：`recordBlocked` 插入 blocked 记录时未保存 `idempotency_key`（[outbox.ts](../../server/src/services/outbox.ts#L132-L159)），相同幂等键重复提交会继续新建 blocked 记录，违反“相同账号+idempotencyKey 返回已有记录”。

6. **未通过 — 风控升级/恢复/7 天重置、transient 重试、invalid 直接失败**
   - 隔离的 Governor 测试证明 1h→4h→16h→24h、自动/人工恢复、7 天重置、transient/offline 重试、invalid/unsupported 直接失败均按预期工作（[governor-queue.test.ts](../../server/test/governor-queue.test.ts#L276-L504)）。
   - **一次真实 `risk` 失败会计入两次风控**：参考 sidecar 捕获风险异常时先发布 SSE `risk` 事件，再返回 `error.code=risk`（[wxauto_sidecar.py](../../sidecars/wxauto/wxauto_sidecar.py#L265-L270)、[wxauto_sidecar.py](../../sidecars/wxauto/wxauto_sidecar.py#L397-L402)）。核心分别经 SSE 路径和发送异常路径调用两次 `reportRisk`（[runtime.ts](../../server/src/services/runtime.ts#L165-L170)、[scheduler.ts](../../server/src/governor/scheduler.ts#L153-L157)），每次都会 `strikes += 1`（[accounts.ts](../../server/src/services/accounts.ts#L215-L223)）。因此单个风险异常会直接计入 2 次、暂停 4h，绕过 1h 首档，并可能产生重复事件和 Webhook。
   - 独立探针确认参考 sidecar 在“风险异常”路径同时得到 `send_error_code=risk` 与 `risk_event_emitted=True`；现有 Python/Node 测试分别只覆盖单一路径，没有组合覆盖。
   - 另一个状态偏差：`risk` 发送失败在 `attemptNo >= retry.maxAttempts` 时直接 `failed`（[scheduler.ts](../../server/src/governor/scheduler.ts#L153-L157)），而 Spec 写的是任务保留待恢复，未给 risk 设置普通重试上限；文档与 Spec 口径也不一致，需要二选一并对齐。
   - 再加上第 2 项的 `session_expired` 状态机缺陷，真实组合路径下的风控暂停不能被保证。

7. **通过 — Bot 令牌、`/api/v1/*` 四个端点、错误码**
   - 令牌明文只返回一次、库内仅存 SHA-256 哈希、GET 列表只含前缀/元信息、DELETE 后立即失效、四个 v1 端点、202/409/422/429 行为均有通过的测试（[tokens.ts](../../server/src/services/tokens.ts)、[bot-api.ts](../../server/src/routes/bot-api.ts)、[bot-api.test.ts](../../server/test/bot-api.test.ts)）。
   - 低严重度偏差：Spec §6 要求库内保存“前 8 位前缀”，实现与测试明确保存/断言 `secret.slice(0, 12)`（[tokens.ts](../../server/src/services/tokens.ts#L29)、[bot-api.test.ts](../../server/test/bot-api.test.ts#L24)），文档也写成 12 位。

8. **未通过 — Webhook 签名、重试、投递记录持久化**
   - 签名算法、4 次总尝试（首次+3 次重试）、非 2xx 重试、最终 failed、payload/attempts/状态码/错误和投递查询均实现，进程内测试通过（[webhooks.ts](../../server/src/services/webhooks.ts)、[bot-api.test.ts](../../server/test/bot-api.test.ts#L103-L204)）。
   - **重试状态只在内存定时器中**：失败后的下一次尝试只由 `setTimeout` 调度（[webhooks.ts](../../server/src/services/webhooks.ts#L180-L186)），`Bridge.init` 只复位 outbox 的 sending，不恢复 pending 投递（[bridge.ts](../../server/src/bridge.ts#L101-L115)），`close()` 直接清掉定时器。进程在重试窗口退出后，记录永久停在 `pending`，不会完成剩余重试，也不会转为 `failed`。Spec §6 要求按规定退避重试并持久化尝试/投递记录，披露该限制不能消除行为缺口。

9. **通过 — Sidecar 适配器协议**
   - 核心 `SidecarAdapter` 的 health 鉴权、SSE 入站、POST 成功/各错误分类、risk/status/session_expired、断线离线与 1s→30s 重连已实现并通过协议级测试（[sidecar.ts](../../server/src/adapters/sidecar.ts)、[sidecar.test.ts](../../server/test/sidecar.test.ts)）。
   - [sidecar-protocol.md](../../docs/sidecar-protocol.md) 与核心适配器的主要行为一致；参考 Python sidecar 的双通道风险上报属于第 6 项的集成缺陷。

10. **通过 — 自动化测试、类型检查、构建**
    - 实际运行结果见下方 Validation：服务端 **36 pass / 0 fail**、`npm run typecheck`（server + web）通过、Python **8 tests OK**、`npm run build`（web Vite + server tsc）通过。

11. **通过 — 控制台页面、构建产物与生产托管**
    - 代码检查确认登录、概览、消息（会话/线程/经队列发送）、自动回复（列表/编辑/试跑）、发送队列（筛选/取消/重试）、风控中心（状态/额度/档案/限额/事件/暂停恢复）、账号（添加/编辑/暂停恢复/启停）、接入（令牌/Webhook/Sidecar 说明）页面均存在；没有混入演示数据面板，mock 仅在账号表单的开发选项出现且受服务端开关控制（[App.tsx](../../web/src/App.tsx#L109-L117)、[AccountsPage.tsx](../../web/src/pages/AccountsPage.tsx#L294-L320)、[pages](../../web/src/pages)）。
    - 生产静态托管路径由 [app.ts](../../server/src/app.ts#L108-L154) 注册并回退到 `index.html`；本次成功重建 `web/dist` 与 `server/dist`，入口引用当前资源。按任务约束未启动长期服务、未独立复跑无头浏览器截图，因此“控制台 0 错误/截图核验”只核对到代码与构建产物层面。

12. **通过（按本任务口径）— 真实微信链路披露与替代证据**
    - [README.md](../../README.md#L19)、[README.zh-CN.md](../../README.zh-CN.md#L19) 与 [real-device-test.md](../../docs/real-device-test.md#L5-L16) 均明确披露真实微信未在 macOS 开发机实测、CUA 审批超时，未暗示已实测；提供了 Windows wxauto sidecar、协议冒烟脚本和 A–H 操作步骤。真实账号兼容性与防封效果仍是未验证风险。

13. **通过 — 文档、Docker、README 双语/徽章/Banner/许可证**
    - [README.md](../../README.md) 与 [README.zh-CN.md](../../README.zh-CN.md) 章节对应、语言链接互指、Banner、三枚徽章、快速开始/构建/测试命令与实现一致、MIT 许可证链接一致，且均如实披露真实微信未实测；本地 Markdown 链接扫描 9 个文件 0 断链。
    - `docs/research.md`、`docs/architecture.md`、`docs/anti-ban.md`、`docs/sidecar-protocol.md`、`docs/deployment.md`、`docs/real-device-test.md`、`Dockerfile`、`docker-compose.yml`、`.env.example`、sidecar 参考实现/README、演示与冒烟脚本均存在。Docker 配置未实际构建/启动（任务约束），仅静态审阅。

14. **通过 — Git 分支、提交格式、工作区与敏感文件**
    - 当前仅在 `dev`；`678ea31..HEAD` 共 12 个提交，提交信息均为 `<type>: <中文说明>`（如 `chore:`/`docs:`/`feat:`/`test:`/`build:`）。
    - 验收前工作区干净；未跟踪 `node_modules/`、`server/dist/`、`web/dist/`，无跟踪的 SQLite、`.env` 真值、日志、临时文件或私钥；跟踪文件中未发现真实凭证或私钥。`.env.example` 仅占位示例。

15. **通过（验收程序）— 独立验收结论与返工重验**
    - 独立验收已执行并写入本文件；结论为 **FAIL**，因此不能进入最终通过，须按 Required Rework 返工后另起独立验收复验。

## Validation
- Risk Level: S3
- Evidence Reviewed / Checks Performed:
  - **必读规范与治理**：`AGENTS.md`、`constitution/mission.md`、`constitution/tech-stack.md`、`constitution/roadmap.md`、`.ai/rules/backend-design.md`、`.ai/rules/frontend-design.md`、`.ai/decisions/0001`–`0006`、`.ai/workflows/implementation.md`、`specs/spec-001-wx-bridge-core/{spec,plan,implementation}.md`、`README.md`、`README.zh-CN.md`、`LICENSE`。
  - **文档**：`docs/research.md`、`docs/architecture.md`、`docs/anti-ban.md`、`docs/sidecar-protocol.md`、`docs/deployment.md`、`docs/real-device-test.md`、`sidecars/wxauto/README.md`；核对 Banner/徽章/语言链接/许可证及本地链接。
  - **服务端实现**：`server/src/app.ts`、`config.ts`、`index.ts`、`bridge.ts`、`db/{index,migrations}.ts`、`domain/{types,errors,time,clock,logger}.ts`、`governor/{profiles,policy,scheduler}.ts`、`adapters/{types,registry,mock,sidecar}.ts`、`routes/{auth,accounts,messages,rules,outbox,integrations,bot-api,dev,events,overview,helpers,schemas}.ts`、`services/{accounts,rules,messages,outbox,tokens,webhooks,events,insights,mappers,runtime}.ts`。
  - **服务端测试**：`server/test/{helpers,auth,bridge,policy,rules,governor-queue,bot-api,sidecar}.test.ts`（全部 36 项，逐项阅读断言）。
  - **前端**：`web/src/{App,main}.tsx`、`state/AppState.tsx`、`lib/{api,types,format,useBridgeEvents}.ts`、`components/ui.tsx`、`pages/{Login,Overview,Messages,Rules,Outbox,Risk,Accounts,Integrations}Page.tsx`、`styles/index.css`（全局导入、响应式媒体查询），并检索模拟/演示数据与反馈用法。
  - **Sidecar、脚本与部署**：`sidecars/wxauto/{wxauto_sidecar.py,test_sidecar.py,README.md,requirements.txt}`、`scripts/{demo,smoke-sidecar}.mjs`、`Dockerfile`、`docker-compose.yml`、`.env.example`、`.gitignore`、`.dockerignore`、根及 workspace `package.json`、`package-lock.json`。
  - **Git**：`git status --short --branch` → `## dev`（验收前干净）；`git branch --show-current` → `dev`；`git branch -a --contains HEAD` 仅 `dev`；`git log --oneline --decorate -20` 与 `git log --format=... 678ea31..HEAD` → 12 个合规提交；`git diff --stat 678ea31..HEAD` → 122 files changed；`git ls-files` 敏感/临时文件检查 → 无跟踪数据库、真实环境文件、日志或密钥。
  - **实际命令**：
    - `npm test` → **36 tests / 36 pass / 0 fail**，duration 约 4.136s。
    - `npm run typecheck` → server `tsc --noEmit` 与 web `tsc --noEmit` 均通过、无错误输出。
    - `cd sidecars/wxauto && python3 -m unittest -v test_sidecar.py` → **Ran 8 tests，OK**（4.625s）。
    - `npm run build` → web `tsc --noEmit` + Vite 成功（5326 modules transformed；JS 1,410.01 kB / gzip 453.86 kB；CSS 28.11 kB），server `tsc` 成功。
    - Python 独立探针（注入抛“操作过于频繁”的假 wx 驱动）→ `send_error_code=risk`、`risk_event_emitted=True`、`risk_event=event: risk`。
    - Node 独立探针（通过 `server/test/helpers.ts` 的临时 DB，不修改仓库）→ 手动暂停账号经 `session_expired` 再上线：`paused -> offline -> online`；36 天后同一群会话对 once 规则累计 `2` 条回复；群聊试跑 `@小桥 你好` 为 `null`，无 @ 的“你好”命中并渲染 `你好呀 wx-bridge`。
    - 本地 Markdown 链接扫描 → 9 个文档文件，0 个断链。
    - 验证后（写本文件前）`git status` 仍为干净的 `## dev`。
  - **未运行/未复核**：真实微信账号/Windows wxauto 真机（未授权 Windows + wxauto 环境，按 Spec 第 12 条作非阻塞披露）；Docker 构建/容器运行及长期服务启动（任务明确不启动）；无头浏览器/截图复跑（任务要求避免长期服务，本次只做代码与构建产物核验，未把 implementation.md 的浏览器声称当作独立证据）。

## Issues

### 高严重度
1. **单个 `risk` 失败重复计入风控**：参考 sidecar 同时发布 SSE `risk` 并返回 `error.code=risk`，核心两条路径各自调用 `reportRisk`，一次失败升 2 级并暂停 4h（应为 1h 首档），同时可能重复写事件/向 Webhook 投递 `risk.triggered`。证据：`sidecars/wxauto/wxauto_sidecar.py:265-270,397-402`；`server/src/adapters/sidecar.ts:257-261`；`server/src/services/runtime.ts:165-170`；`server/src/governor/scheduler.ts:153-157`；`server/src/services/accounts.ts:215-223`。现有测试把 SSE 与发送错误分开测，漏掉组合路径；独立 Python 探针已复现。
2. **`session_expired` 覆盖手动/风控暂停**：`markSessionExpired` 无条件写 `offline`，随后适配器上线会把状态写回 `online`，从而绕过手动暂停或尚未到期的风控暂停，违反 Spec §1 的状态机约束。独立 Node 探针复现 `paused -> offline -> online`。证据：`server/src/services/accounts.ts:154-158,249-253`。

### 中严重度
3. **账号 CRUD 缺删除**：无 `DELETE /api/accounts/:id`、服务方法或 UI 操作；验收标准第 2 条明确要求 CRUD。需补端点、运行时停止适配器、事务化级联清理/确认交互，并覆盖删除后 404；若产品决定不提供删除，必须先在 Spec 中正式改口径。
4. **每会话一次会在 35 天后失效**：`rule_hits` 全局按 35 天清理包含一次性判定依据；独立复现 36 天后同一会话再次命中。证据：`server/src/services/rules.ts:201-217,270-271`。一次性标记应独立持久化（或仅清理不用于 once 的记录）。
5. **规则试跑不是线上匹配语义**：试跑忽略群聊 @ 校验/去除，且 `{{account}}` 硬编码“wx-bridge”、`{{nickname}}` 默认“朋友”，前端又让用户手工去掉 @；线上要求群聊默认 @ 机器人并使用真实机器人昵称/时区。独立复现 @ 输入不命中、无 @ 反而命中。证据：`server/src/services/rules.ts:184-198,224-247`、`web/src/pages/RulesPage.tsx:85-106,229,485`。
6. **管理认证边界与 Spec 不一致**：Spec 只放行 `/healthz`、`/api/auth/login`，实现匿名放行 `logout` 与 `session`，测试还将匿名 `session` 200 固化；同时只提供 `/api/healthz` 而无 Spec/验收写成 `/healthz` 的路径。证据：`server/src/app.ts:87-106`、`server/src/routes/auth.ts:61-68`、`server/test/auth.test.ts:36-45`。需按 Spec 统一路径与未认证 401，或正式修订 Spec/Plan 并保留兼容别名。
7. **Webhook 失败重试不可跨重启恢复**：重试计数/调度只在内存定时器，close/崩溃后 pending 永不续投也不转 failed；与 Spec 的失败退避重试及持久化投递记录要求不一致。证据：`server/src/services/webhooks.ts:124-130,180-213`、`server/src/bridge.ts:101-115`、`specs/spec-001-wx-bridge-core/implementation.md:49`。implementation.md 已披露但披露不等于满足行为。

### 低严重度 / 规格一致性
8. **令牌前缀长度不符**：Spec 写保存前 8 位，服务端/测试/架构文档为前 12 位（`server/src/services/tokens.ts:29`、`server/test/bot-api.test.ts:24`、`docs/architecture.md:133`）。
9. **禁用账号终态不同**：Spec 写 `enabled=false` 取消（`account_disabled`），实现返回 `blocked` 而非 `cancelled`（`server/src/governor/policy.ts:126`、`server/src/governor/scheduler.ts:120-123`）。
10. **blocked 记录丢失幂等键**：静态守卫记录 blocked 时未写 `idempotency_key`，相同键重试会新建多条 blocked 记录（`server/src/services/outbox.ts:132-159`），与幂等返回已有记录不一致。
11. **risk 达 maxAttempts 直接 failed**：Spec 描述 risk 任务保留待恢复，实现第三次 risk 直接失败（`server/src/governor/scheduler.ts:153-157`），且与 `docs/sidecar-protocol.md` 的说法不同；需统一规格与实现。

### 非阻塞建议
- 登录失败的提示使用 `<Alert>` 而非全站统一的 Ant Design `Message`（`web/src/pages/LoginPage.tsx:42`），与 `frontend-design.md`“操作反馈统一由 Message 展示”有轻微偏差；其余主要增删改操作已统一 toast。
- `docs/architecture.md`、`constitution/tech-stack.md` 中提到的 `web/src/styles/tokens.css` 实际不存在，令牌写在 `index.css` 与 `theme.ts`；Sidecar 面板的“GET /health”步骤未说明需带 `Authorization: Bearer`（当 sidecar 启用 api-key 时会 401）。建议文档顺手校正。

## Regression Risks
- **真实微信侧仍是高不确定性**：`WxautoDriver` 未在 Windows + wxauto/wxautox 真机执行；`SendMsg` 的返回类型、异常文案、消息 hash/id 稳定性、监听会话行为均可能与文档不同。特别是 `WxResponse.is_success == false` 当前一律映射 transient，若其 message 是“频繁/验证”等风险文案不会熔断，真机前应针对返回对象再分类。
- **发送成功落库不是原子操作**：适配器成功后先写 message 再更新 outbox；若进程在两步间崩溃，启动复位 `sending -> pending` 可能重发（Spec 的 at-least-once 重启语义），需在真机验收前评估重复风险与 sidecar 幂等能力。
- **Webhook/outbox 状态与端到端组合路径**：现有测试多为注入时钟、单信号、进程内定时器；修复 H1/H2、once 清理、Webhook 续投后必须增加真实组合回归，否则同样漏洞可能被隔离单测掩盖。
- **前端交互与可访问性只做了静态审阅**：未独立重跑浏览器，页面 SSE 重连、限额抽屉表单、Webhook 展示等改动若在返工中发生，需要重新做一次生产构建 + 浏览器核验。
- **SQLite 单实例/时区边界**：单实例写入假设、免打扰按固定 24h 毫秒计算（非默认 DST 时区的跨夏令时边界）与真实微信长周期行为仍未覆盖。

## Required Rework
1. **修复 risk 双计数（阻断）**：明确唯一风险信号来源。移除 `WxautoDriver.send()` 在返回 `risk` 错误前的 SSE risk 广播，或让核心按同一发送/请求幂等去重；补充“SSE risk + `POST /messages` 返回 risk”的组合测试，断言一次失败只增加 1 strike、首档暂停 1h、只产生一条 `risk_triggered`。
2. **修复暂停状态机（阻断）**：`session_expired` 不得把 `paused`/`risk_paused` 降级为可被上线事件覆盖的 `offline`；保留暂停状态及其到期/人工恢复逻辑，并补 `paused -> session_expired -> online` 与 `risk_paused -> session_expired -> online` 测试，确认仍需恢复命令/风控到期。
3. **补齐账号删除（阻断）**：增加 `DELETE /api/accounts/:id` 与前端确认入口（停用适配器、停止调度、处理级联数据或明确软删除），补不存在 404、跨账号/权限与数据清理测试；或者先正式修订 Spec 放弃“CRUD”中的删除要求，不能默默缺失。
4. **修复一次性规则寿命（阻断）**：将 `oncePerConversation` 的永久命中标记与可清理的 rolling hit 记录分离，或不要清理一次性依据；补跨 35 天/跨天仍不重复回复的测试。
5. **对齐试跑与线上规则（阻断）**：试跑应复用 `extractTextForMatching`（群聊 @、requireMention）并接收/解析实际账号的昵称、模板时区与限定会话；前端选择当前账号/会话并展示与线上一致的结果；补 @/不 @、`{{account}}` 渲染、限定会话的试跑测试。
6. **对齐认证与健康路径（阻断）**：按 Spec 让除 `/healthz`、`/api/auth/login` 外管理 API 未认证返回 401（包括 logout/session；前端改为 401 视为未登录），并处理 `/healthz` 与 `/api/healthz` 的口径/别名；同步测试、README、部署文档和 Spec/Plan（若采用变更需明确记录）。不得由验收 Agent 修改业务代码。
7. **使 Webhook 重试可恢复（阻断）**：在 DB 中持久化重试索引/next_attempt_at 或启动时恢复 pending 投递并在关闭时保留可恢复状态，避免重启后永久 pending；补关闭/重启后续投并最终 delivered/failed 的测试，注意避免与在途请求重复投递。
8. **完成规格一致性小项（建议同一返工批次处理）**：令牌前缀按 Spec 改为前 8 位（或正式修订 Spec 为 12 位并更新测试/架构文档）；账号禁用终态按 Spec 为 `cancelled`（或修订 Spec）；blocked 记录保留幂等键并覆盖重复提交；明确 risk 失败是否受 `retry.maxAttempts` 约束并同步 Spec、sidecar-protocol、测试。
9. **复验**：修复后重新运行 `npm test`、`npm run typecheck`、`npm run build`、Python 8 项单测及新增回归测试，再新增独立验收记录；本轮不得以“已披露已知限制”替代行为修复，尤其 H1/H2 会影响真实账号的风控安全。
