# Acceptance
## Result
FAIL

本轮在 HEAD `68846b3` 复验：**功能实现、@ 提及边界、Compose 配置与前两轮返工项均已通过**（`npm test` 46/46、typecheck、build、Python 9/9、`docker compose config`、独立纯函数与线上/试跑探针全部通过）。

但验收标准第 13 条（文档完整一致）及本轮明确的测试计数核对要求仍未满足：[implementation.md](implementation.md#L11) 在「Files Changed」中仍写「服务端测试 `server/test/`：`helpers.ts` 与 8 个测试文件（返工后 44 项）」，与同文 [Rework 更新](implementation.md#L55) 及实际基线 **46 项** 冲突，且未标注为历史；[plan.md](plan.md#L61) 测试计划还列有实际不存在的 `test/rules-api.test.ts`（规则 API 测试实际在 `server/test/rules.test.ts`）。属于低严重度但客观的文档不一致，故本轮判 **FAIL**，仅需文档返工，无需修改业务代码/测试/配置。

## Spec Coverage
1. **通过 — 启动、健康检查、认证与 401 边界**
   - [app.ts](../../server/src/app.ts#L87-L107) 仅匿名放行 `GET /healthz`（不落入 `/api/` 前缀）、`/api/healthz` 与 `POST /api/auth/login`；`session`、`logout`、错误 Bearer/Cookie 匿名访问均 401（[auth.ts](../../server/src/routes/auth.ts#L61-L72)、[auth.test.ts](../../server/test/auth.test.ts#L5-L61) 通过）。管理端 401 跳登录页与顶栏退出闭环见 [api.ts](../../web/src/lib/api.ts#L43-L62)、[App.tsx](../../web/src/App.tsx#L57-L72)。

2. **通过 — 账号 CRUD、启停、暂停/恢复与适配器状态机**
   - 删除链路 `DELETE /api/accounts/:id` → 停止适配器 → 清理 `rule_hits/rule_once` → 账号行级联删除，重复删除 404，UI 有 Popconfirm 删除入口（[accounts.ts](../../server/src/services/accounts.ts#L279-L292)、[runtime.ts](../../server/src/services/runtime.ts#L122-L129)、[routes/accounts.ts](../../server/src/routes/accounts.ts#L46-L50)、[AccountsPage.tsx](../../web/src/pages/AccountsPage.tsx#L183-L202)）。
   - `applyAdapterStatus` 只覆盖 `online/offline`，不覆盖 `paused/risk_paused`；`session_expired` 对暂停账号只记事件并保留状态、`risk_until` 与计数（[accounts.ts](../../server/src/services/accounts.ts#L149-L173)、[accounts.ts](../../server/src/services/accounts.ts#L257-L277)）。

3. **通过 — 入站去重、入库、联系人、isSelf 与暂停不回复**
   - `MessageService.ingest` 以 `(accountId, externalId)` 去重并 upsert 联系人；`handleInbound` 对 `isSelf`/重复提前返回；`RuleService.onInbound` 要求账号启用且 online、仅文本（[messages.ts](../../server/src/services/messages.ts#L51-L131)、[runtime.ts](../../server/src/services/runtime.ts#L156-L170)、[rules.ts](../../server/src/services/rules.ts#L266-L270)）。现有 [rules.test.ts](../../server/test/rules.test.ts#L161-L216) 与本轮 `npm test` 通过。

4. **通过 — 规则匹配、@ 边界、永久一次性、模板与试跑**
   - [extractTextForMatching](../../server/src/services/rules.ts#L98-L115) 使用转义昵称与完整边界正则，仅当匹配成功才剥离；U+2005/NBSP 归一为普通空格。独立探针结果：`@小桥流水\u2005你好`、`@小桥流水 你好`、`@小桥2\u2005你好`、`x@小桥`、`hello@小桥`、`user.name@小桥`、`123@小桥` 均 `null`；`@小桥\u2005你好`→`你好`、`@小桥\u00a0你好`→`你好`、`你好 @小桥`→`你好`、`@小桥`→空串、`@小桥 @小桥 你好`→`你好`；`请@小桥 看下`/`你好@小桥 呀`/`请@小桥\u2005看下`/`请@小桥\u00a0看下`→`请 看下`/`你好 呀`/`请 看下`/`请 看下`；元字符昵称 `A.B(测试)` 按字面匹配；空/纯空白昵称 `null`；私聊与 `requireMention=false` 保留 trim 后原文。
   - `RuleService.test` 与 `onInbound` 分别调用同一 `extractTextForMatching`（[rules.ts](../../server/src/services/rules.ts#L212-L228)、[rules.ts](../../server/src/services/rules.ts#L272-L276)），仓库检索无其他 @ 解析副本。线上/试跑探针：`@小桥流水\u2005你好` 均不命中/不入队；`@小桥\u2005你好` 均命中「问好」；`请@小桥\u00a0看下` 均命中「请示」；`hello@小桥 看下` 不命中；[rework.test.ts](../../server/test/rework.test.ts#L408-L525) 通过。
   - `rule_once` 独立于 35 天清理的 `rule_hits`；冷却/日上限/优先级回退/模板/试跑账号上下文与范围限定由 [rework.test.ts](../../server/test/rework.test.ts#L302-L406) 及 [rules.test.ts](../../server/test/rules.test.ts#L11-L160) 覆盖，通过。

5. **通过 — Governor、静态守卫、幂等、启用禁用终态与节奏**
   - 动态顺序见 [policy.ts](../../server/src/governor/policy.ts#L113-L183)；禁用返回 `cancel('account_disabled')`，调度器写 `cancelled/cancel/account_disabled`（[scheduler.ts](../../server/src/governor/scheduler.ts#L115-L130)、[outbox.ts](../../server/src/services/outbox.ts#L259-L266)）。
   - `blocked` 记录保存 `idempotency_key`，同键重放返回 429 同 `outboxId` 且 `idempotent=true`；重复/群发/幂等见 [outbox.ts](../../server/src/services/outbox.ts#L48-L178) 与 [rework.test.ts](../../server/test/rework.test.ts#L527-L582)。拟人延迟、窗口额度、免打扰、TTL、取消/重试、`paceUntil` 持久化由策略/队列测试与本轮 `npm test` 覆盖。

6. **通过 — 风控升级、去重、risk 不受 maxAttempts、session_expired**
   - 参考 sidecar 发送异常与 `WxResponse.is_success=false` 只返回 `SidecarSendError`，不发布 SSE `risk`（[wxauto_sidecar.py](../../sidecars/wxauto/wxauto_sidecar.py#L263-L286)）；独立 `report_risk()` 仍可发 SSE，Python 单测通过。
   - 核心 `reportRisk` 对已 `risk_paused` 且 10 秒内重复信号去重，否则按 1h→4h→16h→24h 升级；`scheduler` 对 `risk` 失败保持 pending 至恢复且不检 `maxAttempts`（[accounts.ts](../../server/src/services/accounts.ts#L212-L255)、[scheduler.ts](../../server/src/governor/scheduler.ts#L152-L163)）。对应回归 [rework.test.ts](../../server/test/rework.test.ts#L50-L241) 全部通过。

7. **通过 — Bot 令牌与 `/api/v1/*`**
   - 令牌库内仅存 SHA-256 与 `secret.slice(0, 8)` 前缀（[tokens.ts](../../server/src/services/tokens.ts#L21-L57)）；`/api/v1/accounts`、`/messages`、`/outbox/:id` 与错误码由 [bot-api.test.ts](../../server/test/bot-api.test.ts#L16-L101) 覆盖，通过。

8. **通过 — Webhook 签名、重试持久化与重启恢复**
   - 迁移 v2 增加 `next_attempt_at` 与 `(status,next_attempt_at)` 索引（[migrations.ts](../../server/src/db/migrations.ts#L158-L170)）；失败先落库再调度，总尝试 4 次（首次 + 3 次重试），终态清空 `next_attempt_at`；`Bridge.init` 调用 `recoverPending`，关闭时保留 pending（[webhooks.ts](../../server/src/services/webhooks.ts#L126-L246)、[bridge.ts](../../server/src/bridge.ts#L102-L107)）。[rework.test.ts](../../server/test/rework.test.ts#L585-L684) 重启续投测试通过。

9. **通过 — Sidecar 适配器与参考实现**
   - `SidecarAdapter` health Bearer、SSE 消息/risk/status、错误分类、断线离线与 1s→30s 重连见 [sidecar.ts](../../server/src/adapters/sidecar.ts#L118-L305)；[sidecar.test.ts](../../server/test/sidecar.test.ts) 与 Python 9 项单测通过。真实微信兼容性未验证，见第 12 条与 Regression Risks。

10. **通过 — 自动化测试、类型检查、构建**
    - 实际执行：`npm test` **46 tests / 46 pass / 0 fail**；`npm run typecheck` 通过；`npm run build`（Vite + server tsc）通过；Python unittest **Ran 9 tests / OK**。命令输出见 Validation。

11. **通过（代码/构建与既有证据；本轮未独立重跑浏览器）— 中文控制台与生产托管**
    - 登录、规则试跑、账号删除、退出登录与 7 个功能页均存在，接入页与布局未见演示面板或占位提示；mock 选项受服务端 `features.mock` 控制（[App.tsx](../../web/src/App.tsx#L81-L101)、[RulesPage.tsx](../../web/src/pages/RulesPage.tsx#L84-L117)、[AccountsPage.tsx](../../web/src/pages/AccountsPage.tsx#L20-L47)、[LoginPage.tsx](../../web/src/pages/LoginPage.tsx#L1-L76)）。本轮遵守约束未启动控制台/浏览器；代码、typecheck 与生产构建均通过，未发现回归。

12. **通过（按 Spec 第 12 条口径，非阻塞）— 真实微信未实测已完整披露**
    - [real-device-test.md](../../docs/real-device-test.md#L5-L30) 明确写明真实微信收发未执行、两次 CUA 授权审批超时（`APP_ACCESS_TIMED_OUT`）、无 Windows+wxauto 环境，未暗示已实测；[0006-real-device-test-limitation.md](../../.ai/decisions/0006-real-device-test-limitation.md) 与双语 README 的披露一致，并附 A–H 真机步骤与记录模板。

13. **未通过（低严重度一致性）— 文档完整一致**
    - 已修正项：`docs/anti-ban.md` 动态表第 1 行已是 `cancel`→`cancelled`（[anti-ban.md](../../docs/anti-ban.md#L44-L47)）；`docker-compose.yml` 已映射 `${WX_BRIDGE_ADMIN_TOKEN:-}`（[docker-compose.yml](../../docker-compose.yml#L18-L19)），`docker compose config` 无/有环境变量两种情况均符合文档；README 双语、部署、真机、plan、decision 当前基线为 46/9，首轮 36/8 已标为历史；[implementation.md](implementation.md#L29-L55) 的 Validation 基线历史标注与 Rework 当前 46/9 正确。README 双语互链、Banner、各 3 枚徽章、MIT 许可证与 LICENSE 一致；45 个本地 Markdown 链接 0 缺失。
    - **残留 1**：[implementation.md](implementation.md#L11) 仍写「8 个测试文件（返工后 44 项）」，未标历史且与同文第 55 行及实际 46 项冲突。
    - **残留 2**：[plan.md](plan.md#L61) 列出不存在的 `test/rules-api.test.ts`；实际规则 API 与试跑测试在 [rules.test.ts](../../server/test/rules.test.ts#L11-L93)，实际测试文件共 8 个（与 [plan.md](plan.md#L83) 的「8 个测试文件 + helpers（46 项）」一致）。

14. **通过 — Git 分支、提交格式、工作区与敏感文件（写入本报告前）**
    - `git branch --show-current` 为 `dev`，`git branch -a --contains HEAD` 仅 `dev`；`git log --oneline -8` 中 `d74bc24..HEAD` 6 个提交（`b8b78b3`、`65ce05d`、`552e7d4`、`ff7d560`、`37fbf93`、`68846b3`）均为 `<type>: <中文说明>`；`git diff d74bc24..HEAD --check` 无错误；127 个跟踪文件中无数据库/日志/密钥/临时文件，仅 `.env.example` 为占位示例。
    - 写入本报告前工作区干净（`## dev`）；写后仅 `specs/spec-001-wx-bridge-core/acceptance.md` 未跟踪，未 commit/push。构建产物位于 `.gitignore` 覆盖目录。

15. **通过（验收程序）— 独立复验并出具结论**
    - 本轮独立执行代码/文档核对、要求命令与 `/tmp` 探针，未修改业务代码/测试/配置/文档；因第 13 条文档残留判 FAIL，需文档修正后另起独立验收。

## Rework Verification
- **R1（risk 双计）— 已修复**：参考 sidecar 发送失败单一通道（[wxauto_sidecar.py](../../sidecars/wxauto/wxauto_sidecar.py#L263-L286)），核心 10s 去重（[accounts.ts](../../server/src/services/accounts.ts#L212-L255)）；Node 组合回归 [rework.test.ts](../../server/test/rework.test.ts#L50-L109) 与 Python `test_wxauto_send_risk_is_single_channel` 均通过。
- **R2（session_expired 解除暂停）— 已修复**：[accounts.ts](../../server/src/services/accounts.ts#L257-L277) 对 `paused/risk_paused` 只记事件；`applyAdapterStatus` 不覆盖暂停；回归 [rework.test.ts](../../server/test/rework.test.ts#L151-L241) 通过。
- **R3（账号删除）— 已修复**：路由/运行时/服务/UI 均落地（[routes/accounts.ts](../../server/src/routes/accounts.ts#L46-L50)、[runtime.ts](../../server/src/services/runtime.ts#L122-L129)、[accounts.ts](../../server/src/services/accounts.ts#L279-L292)、[AccountsPage.tsx](../../web/src/pages/AccountsPage.tsx#L183-L202)）；回归 [rework.test.ts](../../server/test/rework.test.ts#L247-L300) 验证适配器断开、级联清理、404 与规则保留。
- **R4（once 永久）— 已修复**：`rule_once` 独立持久化（[migrations.ts](../../server/src/db/migrations.ts#L158-L170)、[rules.ts](../../server/src/services/rules.ts#L243-L318)）；回归 [rework.test.ts](../../server/test/rework.test.ts#L302-L340) 在 40 天后仍生效。
- **R5（试跑与线上一致）— 已修复**：`RuleService.test` 使用账号昵称/时区/`requireMention`/`scopeIds` 并复用同一 @ 函数（[rules.ts](../../server/src/services/rules.ts#L204-L241)）；前端传当前账号与会话（[RulesPage.tsx](../../web/src/pages/RulesPage.tsx#L84-L117)）；回归 [rework.test.ts](../../server/test/rework.test.ts#L342-L406) 通过。
- **R6（认证边界与健康路径）— 已修复**：仅 `/healthz`、`/api/healthz`、`POST /api/auth/login` 匿名；`session/logout` 401；前端 401 跳登录与退出闭环；[auth.test.ts](../../server/test/auth.test.ts#L5-L61) 通过。
- **R7（Webhook 重启恢复）— 已修复**：`next_attempt_at` 持久化、`recoverPending()`、4 次尝试与关闭保留 pending（[webhooks.ts](../../server/src/services/webhooks.ts#L126-L246)、[bridge.ts](../../server/src/bridge.ts#L102-L107)）；[rework.test.ts](../../server/test/rework.test.ts#L585-L684) 通过。
- **R8（令牌前缀/禁用终态/blocked 幂等/risk 上限/文档小项）— 已修复**：token 前 8 位（[tokens.ts](../../server/src/services/tokens.ts#L29)）；禁用待发任务写 `cancelled/account_disabled`（[scheduler.ts](../../server/src/governor/scheduler.ts#L115-L121)）；blocked 保存并重放幂等键（[outbox.ts](../../server/src/services/outbox.ts#L48-L63)、[outbox.ts](../../server/src/services/outbox.ts#L132-L170)）；risk 不受 `maxAttempts` 限制（[scheduler.ts](../../server/src/governor/scheduler.ts#L152-L163)）；`tokens.css` 误引用已清除、Sidecar 面板 Bearer 说明已补。
- **R9（复验）— 本轮已执行**：功能、配置与自动化项通过；文档残留见 Spec Coverage 第 13 条与 Issues。
- **R10（群聊 @ 完整昵称边界）— 已修复**：最终正则与归一逻辑见 [rules.ts](../../server/src/services/rules.ts#L86-L115)；纯函数 25 组探针、线上 `/api/dev/.../inbound` 与 `POST /api/rules/test` 各场景探针、[rework.test.ts](../../server/test/rework.test.ts#L408-L525) 全部符合 Spec §3。
- **R11（anti-ban 动作表）— 已修复**：[anti-ban.md](../../docs/anti-ban.md#L46) 第 1 行为 `cancel（进入 cancelled，不是守卫拦截的 blocked）`。
- **R12（Compose 管理令牌映射）— 已修复**：[docker-compose.yml](../../docker-compose.yml#L19) 已启用；`docker compose config -q` 退出 0；未设置环境变量时输出 `WX_BRIDGE_ADMIN_TOKEN: ""`，设置 `compose-check-token-0123456789` 时输出同值。
- **最终 @ 边界补充（左侧中文/标点、邮箱样式拒绝、U+2005/NBSP 归一）— 已修复**：`请@小桥 看下`、`你好@小桥 呀`、`请@小桥\u2005看下`、`请@小桥\u00a0看下` 命中并正确剥离；`x@小桥`、`hello@小桥`、`user.name@小桥`、`123@小桥` 不命中；`@小桥流水`/`@小桥2` 仍不命中；U+2005/NBSP 均归一为普通空格；`onInbound` 与 `/api/rules/test` 共用同一函数且无副本。

## Validation
- Risk Level: S3
- Evidence Reviewed / Checks Performed:
  - 审阅 `AGENTS.md`、`.ai/rules/{backend-design,frontend-design}.md`、`specs/spec-001-wx-bridge-core/{spec,plan,implementation,acceptance-round1,acceptance-round2,rework}.md`、双语 README、`docs/{anti-ban,sidecar-protocol,deployment,real-device-test,architecture}.md`、`docker-compose.yml`、`Dockerfile`、`.env.example`、`.ai/decisions/0006-real-device-test-limitation.md`、服务端关键实现与回归测试、前端认证/删除/试跑代码、Python 参考 sidecar。
  - `npm test` → **46 tests / 46 pass / 0 fail / 0 skipped**（2.87s）。
  - `npm run typecheck` → server 与 web 通过。
  - `npm run build` → Vite 构建成功（5326 modules）且 server `tsc` 通过。
  - `cd sidecars/wxauto && python3 -m unittest -v test_sidecar.py` → **Ran 9 tests / OK**（5.11s）。
  - `docker compose config -q` → exit 0；未设变量输出 `WX_BRIDGE_ADMIN_TOKEN: ""`；`WX_BRIDGE_ADMIN_TOKEN=compose-check-token-0123456789 docker compose config` 输出该令牌。
  - 独立 `/tmp` 无落盘探针（`node --import tsx` 直接导入 `extractTextForMatching`）→ 25 组边界/归一/元字符/空昵称/私聊与 `requireMention=false` 结果全部符合 Spec；独立测试用临时数据库探针（`createTestApp` + mock 账号，不改仓库）→ 线上与 `/api/rules/test` 对 11 条试跑样例、4 条线上样例结果一致：`@小桥流水`、`@小桥2`、`x@小桥`、`hello@小桥`、`user.name@小桥`、`123@小桥` 不命中/不入队；`@小桥\u2005你好`、`请@小桥 看下`、`请@小桥\u00a0看下` 命中/入队；无其他 @ 解析代码副本。
  - 文档/仓库核对：本地 Markdown 链接 45 个、0 缺失；中英文 README Banner、各 3 枚徽章、许可证互链正常；`git branch --show-current`=`dev`；`git log --format='%h|%s' d74bc24..HEAD` 6 个提交均合规；`git diff d74bc24..HEAD --check` 无输出；127 个跟踪文件仅 `.env.example` 命中敏感文件名扫描，无实际令牌/私钥/数据库/日志；`git status --short --branch` 写入报告前为干净 `## dev`。
  - **发现的文档差异**：`implementation.md:11` 为「返工后 44 项」（应为 46）；`plan.md:61` 列出的 `server/test/rules-api.test.ts` 不存在（实际 8 个测试文件，API 用例合并于 `rules.test.ts`）。
  - **未执行**：Docker 镜像构建/容器启动、长期服务、无头浏览器/截图复跑、CUA/真实微信测试（任务明确禁止/避免；真实微信未测按 Spec §12 作为已披露非阻塞项）。未修改业务代码/测试/配置/文档，未 commit/push；仅新增本报告文件。

## Issues
### 低严重度（文档一致性，唯一阻断项）
1. **[implementation.md](implementation.md#L11) 测试基线过期**：`Files Changed` 写「8 个测试文件（返工后 44 项）」，但当前实际为 8 个测试文件 / 46 项，且同文件 [第 55 行](implementation.md#L55) 已写 46 项。第 29 行仅说明 Validation 段为历史，并未覆盖第 11 行。应改为 46 项（含第二轮新增 2 项 @ 边界回归），或标注该行明确的阶段历史。
2. **[plan.md](plan.md#L61) 测试文件清单与仓库不一致**：列出 `test/rules-api.test.ts`，实际不存在；规则 API/试跑测试在 [server/test/rules.test.ts](../../server/test/rules.test.ts#L11-L93)。应改为归并到 `rules.test.ts`（或明确标注计划已合并），与同文件第 83 行「8 个测试文件」和实际仓库一致。

## Regression Risks
- **真实微信链路未验证**：macOS 26.4 + 微信 4.2.1 环境的 CUA 授权审批超时且无 Windows + wxauto 环境；`WxautoDriver` 的 `SendMsg` 返回对象/异常文案/监听会话行为未经真机验证，防封阈值为启发式，不保证不被限制或封禁（Spec §12 已披露，非阻塞）。
- **发送 at-least-once 窗口**：适配器发送成功到 `messages` 写入 / outbox 标 `sent` 之间崩溃，重启会把 `sending` 复位为 `pending` 并可能重发；需要真实 sidecar/业务侧承受该窄窗口重复。
- **Webhook 在途重复与计数边界**：请求已到接收方但结果未落库时关闭/崩溃，重启会以同一 `X-WxBridge-Delivery` 再投；接收方必须按该头幂等。关闭瞬间在途尝试不计入 `attempts`，跨崩溃重启的总 HTTP 请求可能超过 4 次。
- **多账号共享同一 `conversationId`**：`rule_hits/rule_once` 键为 `(rule_id, conversation_id)`，不同账号使用同一会话 ID 会共享冷却/上限/一次性标记，删除其中一个账号也会按会话清理另一账号的标记；这是 Spec 固定数据模型的已知耦合。
- **数据写入非显式事务**：账号删除的 `rule_hits/rule_once` 清理与账号删除、规则命中的 outbox 入队与命中标记写入为连续同步语句，极端中断可能部分提交；单进程 SQLite 下日常风险低，建议后续包事务。
- **单实例与 UI 未本轮复跑**：SQLite/调度器/Webhook 定时器假设单进程单数据目录；本轮未独立重跑无头浏览器全流程（按任务约束），仅依赖代码静态核对、typecheck、构建与既有记录。

## Required Rework
1. **仅修正文档（无需改业务代码/测试/配置）**：
   - 将 [implementation.md](implementation.md#L11) 的「返工后 44 项」改为当前基线 **46 项**（并确保所有当前状态表述与 46/9 一致；历史 36/8 的标注保持不变）。
   - 将 [plan.md](plan.md#L61) 的 `test/rules-api.test.ts` 更新为实际 `rules.test.ts`（或明确说明 API/试跑用例已合并），使测试文件清单与实际 8 个测试文件一致。
2. 文档修正并本地核对后，另起独立验收 Agent 复验；因未涉及运行时代码，无需重做已通过的实现返工，但复验仍需确认文档一致性与工作区仅含合规变更。
