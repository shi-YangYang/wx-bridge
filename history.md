# wx-bridge 项目历史

> 本文件是原 `constitution/`、`specs/`、`.ai/decisions/`、`docs/` 中阶段性材料的压缩摘要，只保留影响当前代码与后续维护的关键事实。

## 阶段一：调研与 MVP（Spec-001）

- 目标：在没有个人开发者官方微信机器人 API 的前提下，提供一个自托管、可审计、发送治理优先的个人微信机器人桥接服务。
- 架构选型：
  - 核心与微信传输解耦，通过版本化 Native API Protocol（HTTP + SSE）接入传输；核心只依赖 `Adapter` 接口，内置 `native-api` 与仅开发测试用的 `mock` 适配器。
  - 所有外发统一走 `OutboxService.enqueue → SendScheduler → SendGovernor → Adapter`，任何路由或适配器不得绕过队列直发。
  - 发送治理：频率/会话限额、最小间隔、回复窗口与有效期、免打扰、养号额度爬坡、拟人延迟、风控熔断（1h → 4h → 16h → 24h，7 天无风控重置）与手动暂停；每条外发保留决策、原因和审计记录。
  - 存储使用 Node.js 24 内置 `node:sqlite`（WAL、迁移、外键），管理端使用 `ADMIN_TOKEN` + HttpOnly 会话 Cookie/Bearer，Bot API 使用独立令牌且只存哈希，实时刷新使用 SSE。
  - 前端采用 React 19 + Vite + Ant Design 6 + TanStack Query，beUI 动效组件经 registry 源码引入；Tailwind 仅服务 beUI 类名，不引入 preflight。
  - 开发机当时缺少可用的 Windows / 自动化真机环境，真实微信链路未被宣称实测；以服务端自动化、Python Native API 单测、跨进程 mock 联调与生产构建 UI 核验替代。
- 交付：Fastify 核心服务（账号、消息、规则、队列、Governor、Bot API、Webhook、SSE）、中文管理控制台、Python 参考 Native API 服务、演示与冒烟脚本、Docker 部署配置。
- 验收与返工：
  - 首轮独立验收 FAIL 后修复了风控双通道重复计数、`session_expired` 解除暂停、账号删除级联、一次性规则永久标记、规则试跑语义、认证边界、Webhook 重启续投、blocked 幂等键等问题。
  - 后续又修复群聊 @ 提及完整昵称边界（`@小桥流水`/邮箱样式不误判、紧邻中文与微信空白可识别）及 Compose 管理令牌映射。
  - MVP 最终验收 PASS：服务端 46/46、Python Native API 9/9，类型检查与构建通过；首轮 36 项、后续 44 项仅作为历史基线。

## 阶段二：真实协议链路与功能扩展

- 接入并内化自有 Rust 原生协议内核 `native-core/`，取代旧 wxauto 参考实现；`native-api/` 以 Python 标准库适配 `wx` CLI/daemon，CLI 成为面向服务器的统一入口。
- 增加 `wx-bridge` CLI：登录态持久化、服务启停、发送/消息/用户/规则/Agent/OneBot 操作与日志。
- 增加本地 SQLite 用户目录、用户画像与长期记忆、命令系统（优先于规则并支持群聊 @/隐私命令约束）。
- 增加 OneBot v11 兼容网关（HTTP API、正向/反向 WebSocket），所有发送动作仍只入队经过治理。
- 增加服务端 Agent：OpenAI-compatible/mock provider、会话上下文、运行记录、工具调用、多模态图片历史重放、工具白名单；默认启用安全工具集，`bash` 需显式开启。
- 扩展媒体链路：图片/文件/语音/视频入站与出站、内容签名校验、媒体上传 API、受控远程下载、链接扩散守卫、视频 Range 播放与聊天工作台媒体预览。
- 控制台持续产品化：聊天式消息工作区、头像与备注名优先、表情包/引用/聊天记录展示、统一时间线、回复管理、Agent 设置页、API Key 页面与模型/思考强度目录。

## 阶段三：社交扩展、原生内核内化与产品收敛

- 社交扩展全链路：联系人、标签、好友申请、朋友圈、群组；写操作白名单、`social_actions` 审计与幂等、结果未知时不盲目重试、SSE 实时刷新。
- 原生协议实现好友申请真实拒绝（verifyuser opcode 4）；旧能力缺失时明确回退本地处理，不再伪造远端成功。
- 自有 `native-core/` 统一品牌为 `wx-bridge-native 1.0.0`，扩展资料、收藏、转账、小程序、账号操作等协议域，并由 Native API 实测能力后调用。
- 控制台改为社交四页、备注名优先、朋友圈懒加载与瀑布流媒体布局、自定义视频播放器、靛蓝主题与新交互动效；API Key 页面内置 OpenCode Go、阿里云 Token Plan / Coding Plan、智谱 GLM Coding Plan、OpenRouter 与自定义服务。
- 发送治理与风险中心收敛：保留夜间免打扰与群聊回复需 @ 两项可配置保护；重复内容与跨会话群发不再硬拦截，信息队列按实际媒体格式预览；修复风控恢复后缓起步、瞬时失败抖动退避与重启恢复。

## 阶段四：服务器化、统一入口与当前基线

- CLI 面向服务器部署补齐：标准 `WX_BRIDGE_*` 环境变量、`doctor` 自检、`status --json`、日志轮转、远程核心模式、管理令牌校验、启动回滚、实例锁与自愈 `serve`/systemd 生成。
- 核心增加 `/readyz` 就绪探针，并将 Docker 健康检查与 CLI `status` 切换到就绪状态；`/healthz` 保留健康检查兼容语义。
- 统一唯一启动入口 `npm run dev`：自动重建 web/server，复用或引导扫码登录，启动原生 daemon（127.0.0.1:18990）、Native API（18991）、核心（8789）与 Vite 控制台（6100，代理到同一核心）；数据、配置、登录态与日志统一到 XDG 目录，仓库内 `./data` 与旧的独立开发核心不再使用。
- 内部服务默认仅监听回环地址，对外通过 HTTPS 反向代理暴露核心；服务器扫码登录通过 SSH 端口转发或读取保存的二维码完成。

## 阶段五：流程审计与统一命名（2026-12-29）

- 完成全量流程逻辑审计与修复：接口鉴权编码路径、Agent 会话串行与取消、DSH 工具路径隔离、发送队列时序与记账事务、原生 CLI 结果判定、登录生命周期、社交幂等与联系人目录同步、OneBot 消息编号统一、规则账号隔离、前端写操作未知态与请求竞态。
- 原 `sidecars/native_core/` 统一更名为 `native-api/`：服务文件 `native_api.py`，协议名 Native API Protocol v1，适配器类型 `native-api`，CLI 分组 `nativeApi`；CLI、脚本、Docker、CI、Web 标签与文档同步更新。
- SQLite 迁移 v21 将历史账号适配器类型 `sidecar` 迁移为 `native-api`；旧 CLI 配置段、旧环境变量与 Docker 旧密钥文件保留兼容读取/迁移。

## 阶段六：Native Worker 合并进核心（2026-12-29）

- 将原独立 `native-api/` Python HTTP + SSE 服务迁入 `server/native-worker/`，协议改为 stdin/stdout JSON 行 IPC，不再监听 18991 端口、不再使用内部 API Key、PID 与独立日志。
- 每个 `native-api` 账号由 Fastify 核心 spawn 独立 Native Worker 子进程：独立队列、请求 id、超时/取消、并发与输出上限、空闲健康检查、崩溃指数退避重启；一个账号故障只影响自身。业务 SQLite 仍只由主进程读写。
- Worker 事件带 `eventId` 与可选 `cursor`：核心业务处理成功后才回 ack，Worker 收到 ack 才原子提交游标；处理失败/超时/崩溃保留旧游标重放，按 `externalId` 与业务幂等键去重。
- CLI 与 Docker 不再启动/保存独立 Native API 服务，只注入 Worker 脚本、主账号别名、游标与原生 daemon 信息；旧 `baseUrl` 账号保留 HTTP 适配兼容并由 CLI 自动迁移到内嵌 Worker。旧 sidecar/native-api 配置与游标路径兼容读取。

## 当前验证基线（2026-12-29）

| 检查 | 结果 |
| --- | --- |
| `npm run test:all`（服务端 + CLI） | 169 / 169 + 38 / 38 通过 |
| `server/native-worker: python3 -m unittest discover -s server/native-worker -p 'test_*.py'` | 49 / 49 通过 |
| `cargo check -p wx-native --manifest-path native-core/Cargo.toml` | 通过（仅既有 warning） |

- 已在 macOS arm64 真实微信账号上验证扫码登录、受治理外发、回声入库、真实私聊触发自动回复、CLI 发送与重启复用登录、OneBot v11 只读调用、图片/文件与多模态 Agent 追问。
- 群聊 @/命令触发、离线重连/熔断/会话失效演练、OneBot 触发真实联系人外发、另一账号入站触发 Agent 回复等仍仅由自动化覆盖。
- 当前限制：SQLite 单机单实例；发送治理是经验规则，不能保证账号不被限制或封禁。

## 阶段七：Agent 上下文身份与串行发送收敛（2026-12-29）

- Agent 上下文记录消息发送者身份并去重导入账号本人在手机/其他设备发出的消息，按 `contextMaxChars` 保留最近消息块、压缩旧历史并截断超长工具结果（`9926909`）。
- 发送治理移除额度窗口冷却、发送后全局节奏与风控信号自动暂停（含 1h→4h→16h→24h 熔断、恢复缓起步与风险节奏倍率）；`risk` 信号仅记录审计并按普通传输失败退避重试。
- Outbox 队列保留：调度器全局最多一个发送在途，按优先级、创建时间和入队顺序逐条串行处理；手动暂停、离线、免打扰、回复有效期与未知结果保护继续生效。
