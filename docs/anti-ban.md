# 防封与发送治理

> 结论先行：**没有任何软件能保证微信账号不被限制或封禁**。wx-bridge 能做的，是把「发送频率、行为节奏、会话关系、风控信号」变成可配置、可审计、可暂停的工程约束，把常见的高风险行为挡在发送之前。策略数值是经验启发式，不是微信风控规则的逆向结果；请按账号实际情况调整，并对重要账号先用小号验证。

## 1. 为什么在「桥」里做治理

个人微信的自动化风险主要来自行为特征而不是某一个接口：短时间高频发消息、对陌生人/无交互会话主动群发、完全相同文案发往多个对象、秒回且等间隔、登录环境异常后继续操作。sidecar 只负责收发，如果不在统一出口治理，规则回复、API 调用、控制台手动发送会各自绕过限制。

wx-bridge 的约束：

```text
规则自动回复 ─┐
Bot API 发送 ─┼─▶ OutboxService.enqueue（静态守卫）─▶ outbox ─▶ SendScheduler.tick
控制台发送   ─┘                                                   │
                                                                  ▼
                                                    evaluateSend（动态策略）
                                               发送 / 延迟 / 过期 / 拦截
                                                                  │
                                                                  ▼
                                                   Adapter.send（唯一出口）
```

所有外发都写 `outbox`，保留 `decision / reason / nextAttemptAt / attempts / lastError / sentAt`，可在控制台「发送队列」与「风控中心」审计。代码中没有第二条发送路径。

## 2. 三层防线

### 2.1 入队静态守卫（内容层面）

| 守卫 | 规则 | 默认阈值 | 失败结果 |
| --- | --- | --- | --- |
| 内容校验 | 去除首尾空白后非空；按 Unicode 字符数不超过 `content.maxChars` | 1800 字 | 422，不占用队列 |
| 重复内容 | 同一会话在窗口内已有相同文本处于 pending / sending / sent | 10 分钟 | 立即拦截；`outbox` 记一条 `blocked/duplicate_content` 审计；API 返回 429 |
| 跨会话群发模式 | 相同文本在窗口内已发往的不同会话数达到阈值 | 5 个会话 / 10 分钟 | 立即拦截；`blocked/broadcast_pattern`；API 返回 429 |
| 媒体文件校验 | `kind=image/file/voice/video` 必须位于 Agent 工作目录或 `WX_BRIDGE_MEDIA_DIR`（按 realpath 判定、拒绝越界 symlink）；非空且 ≤ `WX_BRIDGE_MEDIA_MAX_BYTES`；图片仅 jpg/jpeg/png/gif/webp 且校验文件头魔数；文件拒绝 exe/bat/cmd/ps1/sh/js/py/app/dmg/apk/jar 等可执行或脚本扩展名，并拦截 MZ/ELF/Mach-O 二进制与 `#!` 脚本签名；语音仅 silk/amr/mp3/wav/m4a/ogg；视频仅 mp4 | 默认 25 MiB | 422，不写入 outbox |
| OneBot 远程媒体 URL | 仅 http(s)、拒绝凭证 URL；DNS 解析后固定校验过的公网地址连接；拒绝本机/localhost/内网/链路本地/保留/组播地址与 IPv4 映射内网；重定向最多 3 次且逐跳重复校验 | 超时 15s/跳；≤ `WX_BRIDGE_MEDIA_MAX_BYTES` | 422/102 `remote_media_blocked` / `remote_media_failed`，不进入 outbox |
| 链接扩散（换文案群发） | 同一链接（忽略 http/https、主机大小写、`www.`、尾部标点、根路径斜杠）在窗口内已发往的不同会话数达到阈值；仅统计文本外发，媒体 caption 不参与 | 5 个会话 / 10 分钟 | `blocked/link_broadcast_pattern`；API 返回 429 |
| 媒体重复 | 同一会话窗口内已有相同 `sha256` 与 `kind` 的媒体处于 pending / sending / sent（`caption` 不参与判定，换说明不能绕过） | 10 分钟 | `blocked/duplicate_content`；API 返回 429 |
| 媒体群发模式 | 相同 `sha256` 与 `kind` 的媒体在窗口内发往多个不同会话达到阈值（与文本群发规则独立计数） | 5 个会话 / 10 分钟 | `blocked/broadcast_pattern`；API 返回 429 |
| 幂等键 | 同一账号相同 `idempotencyKey` 重复提交 | — | 返回已有 outbox 记录，不重复入队 |

拦截记录 `status=blocked` 不参与后续的重复/群发计数，也不会被调度发送；记录保留请求的 `idempotencyKey`，相同键重放被拦截的请求仍返回 429 并指向同一条 `blocked` 记录（不堆积重复审计行）。

补充：Agent 长文本回复会在入队前做 Markdown→微信纯文本整理，并按 `content.maxChars` 拆成最多 4 段（每段独立入队、各自受额度/间隔约束），避免一次性超长触发 422 或被模型输出撑爆；媒体消息带 `humanDelay` 时在打字延迟基础上额外增加 1.5s（图片）/3s（文件、语音）/4s（视频）。**媒体 caption 不再只做记录**：非空 caption 会作为独立文本 outbox 项入队（优先级比媒体低 1，同样受文本重复/群发/链接守卫与额度约束），媒体项 `content` 为 `[图片]/[文件]/[语音]/[视频] 文件名` 占位；caption 被守卫拦截时撤销媒体项。CLI `send --image/--file/--voice/--video` 先把用户文件复制进核心私有 `media/` 再入队；控制台发送队列页与 `POST /api/media`（kind=image/file/voice/video）上传的媒体写入 `media/uploads/`（0600，基名净化、仅管理认证、请求体上限随 `WX_BRIDGE_MEDIA_MAX_BYTES` 计算），并同样经过上述校验与哈希守卫；入队与发送幂等键在重试时复用同一 outbox ID，避免重复外发。

> 账号被停用（`enabled=false`）时，其已入队未发送的任务在调度时作废为 `cancelled`（原因 `account_disabled`）；这与被守卫拦截的 `blocked` 在队列筛选中分开显示。停用同时清除旧的 `risk_until/risk_reason/pace_until`，但保留连续风控次数供 7 天重置规则判断。

### 2.2 发送时动态策略（行为层面）

`server/src/governor/policy.ts` 中的纯函数 `evaluateSend` 按以下顺序判定（`defer` 表示任务保留并移到 `until` 之后再判定；`expire` 表示任务作废；`block` 表示永久拦截为 `blocked`；`cancel` 表示账号停用导致任务作废为 `cancelled`）：

| 序号 | 判定 | 未通过时动作 | 原因码 |
| --- | --- | --- | --- |
| 1 | 账号启用 | `cancel`（进入 `cancelled`，不是守卫拦截的 `blocked`） | `account_disabled` |
| 2 | 账号状态 | `offline` → 延迟 30s；`paused` → 延迟 60s；`risk_paused` → 延迟到 `riskUntil` | `adapter_offline` / `account_paused` / `risk_paused` |
| 3 | 回复有效期 | 若为回复且 `now - 入队时间 > replyTtlMs` → `expire` | `reply_ttl_expired` |
| 4 | 免打扰时段（按时区） | 回复：若等到时段结束会超过有效期则 `expire`，否则延迟到结束；主动消息延迟到结束 | `quiet_hours` / `quiet_hours_reply_expired` |
| 5 | 全局最小间隔 + 抖动 | 延迟到 `paceUntil` | `global_pace` |
| 6 | 全局分钟额度 | 延迟到窗口内最早一条滑出（+60s） | `global_minute_limit` |
| 7 | 全局小时额度（受养号系数缩放） | 延迟到最早一条滑出（+1h） | `global_hour_limit` |
| 8 | 全局 24 小时额度（受养号系数缩放） | 延迟到最早一条滑出（+24h） | `global_day_limit` |
| 9 | 会话小时额度（按私聊/群聊，受养号系数缩放） | 延迟 | `conversation_hour_limit` |
| 10 | 会话 24 小时额度（同上） | 延迟 | `conversation_day_limit` |
| 11 | 会话最小间隔（回复用 `replyMinIntervalMs`，主动用 `minIntervalMs`） | 延迟 | `conversation_min_interval` |
| 12 | 主动消息 24 小时额度（受养号系数缩放） | 延迟；限额为 0 时 `block` | `proactive_day_limit` / `proactive_disabled` |
| — | 全部通过 | 发送 | `reply` 或 `proactive` |

补充规则：

- **回复判定**：策略执行时刻，若该会话最近一条真实入站消息（排除自己发出的回声）的时间 ≥ `任务入队时间 - replyWindowMs`，本次发送视为「回复」；否则为「主动消息」。因此排队期间对方又来信，会把一条主动消息升级为回复。
- **额度计数**：只统计 `outbox` 中 `status='sent'` 且 `sent_at` 落在滚动窗口内的记录（分钟 60s、小时 1h、24 小时）。消息被拦截/过期/取消都不消耗额度。主动消息计数使用发送时记录的 `sent_as_reply=0`。
- **拟人节奏**：规则回复在入队时加入打字延迟 `clamp(800 + 45×字符数, 1200, 5000) ms + 随机抖动(0..jitterMs)` 作为 `notBefore`；每条成功发送后设置 `paceUntil = sentAt + minGapMs + 随机抖动(0..jitterMs)`，跨会话也保持最小间隔。
- **串行**：单账号同一时刻最多一个 in-flight 发送；进程重启时把遗留 `sending` 复位为 `pending`，不会重复发已成功的消息（成功才写 `sent`）。
- **重试幂等**：调度器把 outbox 记录 `id` 作为 `requestId` 传给适配器，sidecar 再用它作为 `wx --idempotency-key`；同一条任务超时/5xx 重试复用同一键，避免“微信已送达但响应超时”造成重复发送（attempts 仍累计，最终以一次 `sent` 记账）。
- **回复不补发**：自动回复超过 `replyTtlMs`（默认 5 分钟）未发出就会过期；深夜收到、免打扰结束前会过期的回复直接过期，不第二天再回。

### 2.3 风控熔断（信号层面）

触发条件：

- 适配器 `send` 返回 `error.code=risk`（sidecar 识别到“操作频繁/需要验证/环境异常”等）；
- sidecar 通过 SSE `risk` 事件上报 `rate_limited` / `verification_required` / `environment_abnormal` / `other`；
- 控制台手动暂停（`manual_paused`，不增加风控次数）。

熔断行为：

- 账号进入 `risk_paused`，记录 `riskStrikes`、`riskReason`、`riskUntil`；
- 暂停时长 `min(baseMs × factor^(strikes-1), maxMs)`：默认 **1 小时 → 4 小时 → 16 小时 → 24 小时（上限）**；
- 已入队任务保留，但全部延迟到暂停结束；自动回复因 TTL 会自然过期；触发熔断的那一条任务在恢复后重试；
- `risk` 类失败不计入 `retry.maxAttempts`（普通 `transient/offline` 重试上限仍为 3 次），任务持续待恢复；同一任务再次触发风控会让 strikes 继续递增并按档推高暂停（上限 24 小时）；
- 到期后调度器自动恢复（适配器在线则 `online`，否则 `offline`）并把该账号 pending 任务的 `nextAttemptAt` 提前到恢复时刻；
- 可在控制台「提前恢复」（`POST /api/accounts/:id/resume`），**不会重置连续风控次数**；
- 连续 7 天没有新的风控信号，下一次风控从第 1 级（1 小时）重新计算；
- **信号去重**：账号已处于 `risk_paused` 且距上次风控计数不超过 10 秒时，重复的 `risk` 信号被合并——不增加 strikes、不延长暂停、不重复产生事件与 Webhook。这避免第三方 sidecar 同时通过 SSE `risk` 与发送错误 `risk` 上报导致「一次故障跳两级」。参考 sidecar 的发送失败只走发送结果单一通道；独立监测（如验证弹窗看门狗）再走 SSE `risk`；
- sidecar 报告 `session_expired`：对 `online/offline` 账号只置离线并记录原因，不增加风控次数，重新登录并发送 `status online:true` 后自动恢复；若账号已处于 `paused`/`risk_paused`，则保留暂停状态、暂停到期时间与风控计数（只记录事件），随后的上线信号不会解除暂停，仍需恢复命令或等待风控到期。

## 3. 内置策略档案

默认策略为 **稳健（cautious）**。新账号创建时默认进入 5 天养号爬坡。

| 限额项 | 稳健 cautious | 均衡 balanced |
| --- | --- | --- |
| 全局 · 每分钟 | 5 | 10 |
| 全局 · 每小时 | 40 | 120 |
| 全局 · 每 24 小时 | 120 | 300 |
| 全局最小间隔 / 抖动上限 | 2.5s / 1.5s | 1s / 0.8s |
| 私聊 · 每小时 / 24 小时 | 6 / 20 | 12 / 40 |
| 私聊最小间隔（主动 / 回复） | 25s / 3s | 12s / 2s |
| 群聊 · 每小时 / 24 小时 | 4 / 15 | 8 / 30 |
| 群聊最小间隔（主动 / 回复） | 40s / 4s | 20s / 3s |
| 主动消息 · 24 小时 | 50 | 150 |
| 回复窗口 / 回复有效期 | 120s / 300s | 120s / 300s |
| 免打扰时段（默认时区 Asia/Shanghai） | 23:00 – 07:30 | 23:00 – 07:30 |
| 重复内容窗口 | 10 分钟 | 10 分钟 |
| 群发拦截：不同会话数 / 窗口 | 5 个 / 10 分钟 | 5 个 / 10 分钟 |
| 单条最大字符数 | 1800 | 1800 |
| 群聊回复需要 @ | 是 | 是 |
| 重试：最大尝试次数 / 退避基数 | 3 次 / 5s | 3 次 / 5s |
| 风控暂停：基数 / 倍数 / 上限 / 重置 | 1h / ×4 / 24h / 7 天 | 同左 |
| 拟人延迟：基础 / 每字 / 下限 / 上限 | 800ms / 45ms / 1.2s / 5s | 同左 |
| 养号：天数 / 曲线 | 5 天 / [0.2, 0.4, 0.6, 0.8, 1.0] | 同左 |

**养号爬坡**：账号创建时刻记为 `warmupStartedAt`，第 N 个 24 小时周期使用曲线系数缩放全局小时/日额度、会话小时/日额度与主动消息日额度（正限额缩放后至少为 1）；分钟额度不缩放。例如均衡策略的新账号第 1 天实际小时额度为 `120 × 0.2 = 24`、日额度 `300 × 0.2 = 60`。控制台创建账号时可勾选「跳过养号爬坡」（`warmupStartedAt: null`），不建议用于新号。

**调度器仍然执行的内建保护与自定义能力**：控制台「风控中心」不再产品化配额、额度条或限额编辑；页面只展示当前状态、队列等待、下一发送窗口、自动保护规则、风控事件与会话发送节奏。后端仍保留内建限流窗口、会话冷却、群发/重复拦截与风控熔断；`GET/PUT /api/accounts/:id/governor` 保留给兼容/高级自动化调用（`custom` 逐项阈值仍由 zod 校验），普通使用不需要配置。

## 4. 按场景的工作建议

- **只做被动回复**：保持回复窗口、免打扰与额度；将 `proactive.perDay` 设小甚至 0；群聊保持需要 @。群聊提及按完整昵称边界识别：只有 `@机器人昵称` 后跟空白（含微信的 U+2005/NBSP）或位于消息结尾才算 @ 了机器人；既可位于消息开头/空白后，也可紧跟中文正文（如「请@小桥 看下」），但 `@小桥流水` 不会被视为 `@小桥`（邮箱样式 `x@小桥` 也不算），因此不会误触发自动回复。
- **个人助手 / AI 机器人**：优先把外部机器人接到 Webhook（`message.inbound`），生成回复后调用 `/api/v1/messages`；回复会因最近入站而按「回复」判定、受更短间隔约束，且仍然受额度与内容守卫保护。
- **通知类主动消息**：预期主动额度（稳健 50 条/24h、均衡 150 条/24h 上限）；不要在夜间运行；避免同一文案发给多个人（会被 `broadcast_pattern` 拦截），必须个性化内容。
- **刚登录/更换环境**：先保持 sidecar 稳定在线 24–72 小时再逐步放量；不要同时用手机/桌面频繁切换或更换 IP；出现验证提示时停止自动发送并人工完成验证。
- **重要账号**：先用稳健档案跑一段时间，观察「发送队列」中的延迟/过期比例与「风控中心」事件，再决定是否切换均衡或自定义。

## 4.5 调度稳定性加固（本轮）

- **瞬时失败停批**：`transient`/`offline` 发送错误不再在同一次 tick 继续尝试下一条，避免网络抖动时连续撞击多个会话；`invalid`/`unsupported` 仅结束当前任务，不影响后续正常任务。
- **带抖动的指数退避**：重试等待 = `backoffMs × 2^(attempt-1)` + 0–50% 正向随机抖动；同一时刻设置账号全局节奏冷却，至少等到退避窗口结束才处理下一条。重试复用原 outbox/requestId 与幂等键，不生成新消息。
- **风控恢复缓起步**：自动或人工从 `risk_paused` 恢复后，先进入 15–60 秒（按最小间隔与抖动推导）缓起步窗口；窗口结束后才取出队列。近期发生风控时，成功发送后的全局节奏按 `1 + 0.5 × 连续风控次数` 放慢（上限 4 倍）；连续 7 天无风控恢复原节奏。
- **重启恢复**：进程重启时遗留的 `sending` 任务不再立即重发，而是延迟 2–5 秒回到 `pending`（`decision=retry, reason=recovered_after_restart`），让已发送回声先入库，并复用同一 requestId 交给 sidecar/内核幂等去重。
- **队列与仪表**：所有外发仍经 `outbox → SendScheduler → evaluateSend → Adapter.send`；控制台只读展示队列与节奏，不提供绕过队列的入口。

## 5. 可观测性与人工控制

- 控制台「发送队列」：按状态筛选（排队中/已发送/失败/已拦截/已过期/已取消）、每条记录的原因文本、取消 pending、重试 failed。
- 控制台「风控中心」：当前状态、队列等待、下一发送窗口/风控恢复倒计时、连续风控次数、过去 24 小时发送/拦截/过期/失败统计、7 条自动保护规则、风控事件（最近 30 条）、会话发送节奏（24 小时）。支持随时暂停、恢复、提前恢复；不再提供配额条或「调整限额」抽屉。
- 控制台「概览」：24 小时收发节奏、最近消息、风控动态；顶部常驻账号状态、实时同步指示灯与唯一全局刷新入口（社交子页不再重复刷新按钮）。
- API：`GET /api/overview`、`GET /api/accounts/:id/overview`、`GET /api/accounts/:id/governor`、`GET /api/outbox`、`GET /api/accounts/:id/risk-events` 等（均需管理会话）。

## 6. 局限与诚实声明

- 阈值不是官方规则；微信风控是多方信号的组合（设备、IP、账号年龄、关系链、历史行为、内容、投诉等），wx-bridge 只覆盖「外发频率与节奏」这一可工程化维度。
- 选择协议模拟/Hook 类 sidecar 的账号风险显著高于使用官方已登录桌面客户端的 UI 自动化方案；请自行评估，优先使用官方客户端与低风险 sidecar。
- 任何第三方 sidecar 的错误分类（`risk` / `transient` / `invalid`）质量决定熔断是否及时；参考 sidecar 的错误映射是启发式的。
- 多实例共享同一 SQLite 文件不受支持；不要同时运行多个桥接进程操作同一账号。
- 真实微信账号上的防封效果尚未在本机验证（环境限制见 [real-device-test.md](real-device-test.md)）；正式使用前请按该文档在测试账号上走一遍并观察至少数天。
