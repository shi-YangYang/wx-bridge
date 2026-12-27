# 真实微信设备测试记录与操作手册

本文档如实区分「已在本机真实执行」与「未执行」的验证项。仓库不保存真实微信账号标识、
聊天记录、daemon token、sidecar key、管理令牌或数据库文件。

## 1. 当前状态（2026-12-25）

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| wx-bridge 原生内核 `wx` v4.15.0 原生协议 daemon（macOS arm64） | **已通过** | 从官方 GitHub Release 下载单文件并校验 SHA-256；`wx serve` 启动；手机扫码确认后 `auth status` 为 `authenticated=true, connection=online, incomingTransport=native_push` |
| `sidecars/native_core` sidecar 真实健康检查 | **已通过** | `GET /health` 返回 `ok=true, driver=native-core`，并回填真实 wxid/昵称 |
| wx-bridge 接入真实 sidecar 账号 | **已通过** | `POST /api/accounts` 创建 `adapter=sidecar` 账号，数秒内由 `offline` 变为 `online`，账号资料自动回填 |
| **wx-bridge → outbox → Governor → sidecar → 真实微信** 主动发送 | **已通过** | `POST /api/v1/messages` 返回 202；队列记录状态变为 `sent`（`decision=send, attempts=1`）；真实账号的「文件传输助手」收到消息；wx-bridge 消息表同时出现 `out` 记录 |
| 真实发送回声经 SSE 回流入库 | **已通过** | sidecar 从 `wx messages watch` 读取 `message.committed`，经 `wx messages get` 取完整消息并发布 SSE；wx-bridge 消息表出现方向为 `in`、`isSelf=true` 的回声记录，同一 `externalId` 可用于去重 |
| 手机同一账号向「文件传输助手」发送消息 | **已执行，符合预期不触发规则** | 用户从手机向文件传输助手发送 `ping`；wx-bridge 原生内核记录为 `direction=outgoing, senderId=当前账号`，sidecar 映射为 `isSelf=true`；wx-bridge 入库为 `direction=in, isSelf=true`（手机→iPad 的回声），未触发规则/未生成回复 |
| **另一微信账号发来的真实入站私聊消息触发自动回复** | **已通过** | 2026-12-25 11:23:25，另一个微信账号向当前账号私聊发送 `ping`；wx-bridge 实时入库 `direction=in, isSelf=false, kind=text`；规则「原生协议 ping」命中，生成 outbox `source=rule, reason=reply`；约 2.9 秒后经 Governor/sidecar 真实发送，队列 `status=sent, attempts=1`；回复内容 `pong from wx-bridge 原生协议（11:23）` 入库为 `out` 并收到协议端回声 |
| 真实群聊消息与 @ 提及 | **@ 触发未执行；非 @ 抑制已观察到** | 测试期间真实群聊收到未 @ 机器人的图片与文本消息，均已入库（`conversationType=group`），未生成群回复；群聊 `mentions.self` → `@昵称` 补全仍仅有单元测试覆盖，需用测试群验证 @ 触发 |
| 离线/重连/重启恢复、风控熔断、会话失效 | **未执行** | 自动化测试覆盖核心逻辑；真实微信环境未主动触发 |
| CLI 持久化配置与登录态（`wx-bridge down` → `up`） | **已通过** | 数据迁移到 CLI 的 XDG 私有目录后，执行 `down` 停止三层本地服务，再执行 `up` 约 2.1 秒恢复在线，未重新扫码；`status` 显示核心/原生协议/sidecar/微信账号均在线 |
| CLI 真实发送（`wx-bridge send`） | **已通过** | 11:37:20 通过 CLI 入队并发往文件传输助手，outbox `status=sent, reason=proactive, attempts=1`；`wx-bridge messages` 显示发出记录与协议端回声；`chats`、`rules`、`logs` 命令均可用 |
| CLI 真实图片发送、上传 API 与 v7-v11 媒体链路 | **已通过（协议端成功，未人工确认手机显示）** | 14:00 左右用 69 字节 PNG 执行 `wx-bridge send filehelper --image <tmp.png> --text 'wx-bridge 图片测试'`：CLI 复制到私有 `media/`，核心当时迁移到 `schema_version=7`（现为 11），`POST /api/v1/messages` 入队 `kind=image`，sidecar 调用 `wx messages send --image` 成功；outbox `status=sent, decision=send, reason=proactive, attempts=1`，`messages` 出现 `direction=out, kind=image`。随后实测 `POST /api/media`（Base64）返回 201 并将图片写入 `media/uploads/`，再以返回的 `mediaPath` 调用 `POST /api/messages/send` 返回 202，最终 outbox 同为 `sent/proactive/attempts=1`。另外直接调用 sidecar `POST /media` 与核心 `GET /api/messages/:id/media` 下载自有图片回声，均返回 200、`contentType=image/png`、72 字节合法 PNG。迁移到 `schema_version=8` 后再次发送 69 字节 PNG，出站消息记录 `mediaPath`，`GET /api/messages/:id/media` 实测返回 200、`image/png`、69 字节合法 PNG。另用 CLI `send filehelper --file <txt>` 真机发送文本附件：outbox `kind=file,status=sent,reason=proactive,attempts=1`，`messages` 记录 `direction=out,kind=file,mediaPath` 非空；`GET /api/outbox/:id/file` 实测返回 200、`application/octet-stream`、`attachment; filename*=UTF-8''…` 与 31 字节原文。媒体 caption 已改为独立受治理消息并真机验证：带 caption 的图片产生媒体项（`[图片] 文件名` 占位，`meta.captionOutboxId` 指向文本项）和单独文本 outbox 项，二者均最终 `status=sent,reason=proactive`，文件传输助手收到独立说明文本 |
| 自有 SQLite `users` 用户目录 | **已通过** | 迁移 v3 已在真实核心库执行（当时 `schema_version=3`，现为 11）；从现有消息回填并按 `(account_id, wxid)` 归并身份；`wx-bridge users` 与 `db info` 可用；昵称改名/同名不拆分 wxid |
| 用户画像与记忆（v4） | **迁移已实测，API/命令由自动化覆盖** | 真实核心库已执行 v4 迁移（`schema_version=4`）；CLI `users profile` 可读真实用户画像；画像/记忆 API（备注、标签、扩展属性、key upsert、删除）与用户隔离由服务端测试覆盖，真实微信内的命令触发待验收 |
| 命令系统（`/help`、`/whoami`、`/profile`、`/bio`、`/remember`、`/memories`、`/forget`） | **自动化已通过；真实微信命令待验收** | 通过 dev inbound 集成测试覆盖：命令优先于规则、未识别命令回落规则、群聊需 @、隐私命令仅私聊且群内拒绝、按 wxid 隔离记忆、回复经 outbox；真实微信账号尚未发送斜杠命令 |
| OneBot v11 网关（HTTP / 正向 WS / 反向 WS） | **只读真实核心检查已通过；OneBot 外发动作由自动化覆盖** | 当时真实核心 `schema_version=5`（现为 11）；HTTP 动作 `get_version_info`/`get_login_info`/`get_status`/`get_friend_list`/`get_group_list` 与正向 WS lifecycle、`get_status` 实测成功；线上 `can_send_image`/`can_send_record` 实测均返回 `yes:true`；HTTP API、正向/反向 WS 事件与动作、图文混排、多图、file/record/video 消息段、用户/群 ID 映射、`get_msg` 由 3 项服务端测试覆盖；未通过 OneBot 向真实联系人外发测试；公网远程媒体下载已用真实 `httpbin.org/image/png` 实测（8090 字节 PNG，SSRF 防护链路） |
| 服务端 Agent（bot = agent） | **真实多模态 LLM 调用、多轮图片上下文与真实微信出站已验证；另一微信账号的真实入站触发待验收** | 真实核心 `schema_version=11`，当轮默认 18 个工具（含 `wx_send_voice`/`wx_send_video`；当前默认 25 个 / 加 `bash` 26 个）。通过本机 OpenCode Go 凭证（不写入仓库）与自定义请求头（`User-Agent: opencode/1.18.29`、`x-opencode-client: dsh`、`x-opencode-session: {sessionId}`、`x-opencode-request: {requestId}`）启动 Agent，模型 `deepseek-v4.1-flash`：① 文本问答返回“一加一等于二。”（1 步，outbox `sent/proactive/attempts=1`）；② 通过 `imageMessageIds` 传入真实图片回声，经真实 sidecar `POST /media` 下载并以 `image_url` 送入多模态模型，识别红色成功（1 步，outbox `sent`）；③ 多轮图片上下文：经真实微信发送 69 字节绿色 PNG 生成回声，管理 API 带 `imageMessageIds` 运行把附件 ID 写入 `agent_runs.attachment_message_ids`，随后同会话**不带附件**的纯文本追问“刚才那张图片主要是什么颜色？”返回“绿色”（第二轮 `attachment_message_ids` 为 NULL，证明来自历史图片重放），outbox `sent/proactive/attempts=1`；④ 公网 `https://httpbin.org/image/png` 经 `downloadRemoteMedia` 实测返回 8090 字节 PNG。自动化覆盖：19 个全部工具（默认 18 个，`bash` 仅 all）、全媒体入站（图片多模态+文件保存 inbox）、历史图片重放、远程媒体 SSRF 防护、CLI/API/Web 四类媒体上传；另一真实微信账号发消息/图片/语音/视频触发 Agent 入站仍需第二账号参与。Web 控制台已用无头 Chrome 登录实测 `/agent`、`/`、`/messages`：Agent 页为仿微信聊天气泡（真实会话名、账号昵称、可折叠工具记录），真实头像接口实测 self 126458B JPEG、contact 2029B JPEG、group 9843B 与未缓存群头像自动刷新 11526B JPEG；页面无 JS 错误。已修复“发出消息的微信回声与出站记录同时入库/左右各显示一次”的问题：服务层按会话+类型+内容（媒体按 kind）+30 秒窗口双向合并 externalId，迁移 v11 清理历史重复并重算出站 external_id；真机库重复对 8→0，实测发送「回声去重验证」后仅 1 条 `direction=out` 且带 `external_id`，无头 Chrome 检查群聊只保留单条右侧绿色气泡、控制台无错误。聊天输入区已抽为共用 `ChatComposer`：消息页与 Agent 页外层仅保留一个圆角边框，内层 textarea 的 border / box-shadow / outline 均为 none，发送按钮右对齐且位于输入框内部右下（实测距右 15px）；头像移除边框并统一底图/真实图圆角，控制台无错误。已接入全局 `useNativeBehaviorGuard`：无头 Chrome 实测非编辑区右键菜单/选中拖拽/图片拖拽/文件误拖入默认行为均被阻止，中键默认行为禁用，输入框保留粘贴与右键，Enter 无 Shift 发送（默认换行被阻止）、Shift+Enter 允许换行；聊天输入关闭 autocomplete/spellcheck/autocorrect/autocapitalize，body 为 `user-select:none`、`touch-action:manipulation`、`overscroll-behavior:none` 且点击高亮透明，消息气泡/输入区/表格/代码仍可选中复制。消息页与 Agent 页气泡排版已重做：头像与气泡顶端对齐（群聊/Agent 显示发送者名称时头像下移 23px 对齐气泡顶），气泡四角统一 14px 圆角，文字 14.5px / 行高 1.6，时间 12px 紧贴气泡下方 4px 右对齐；无头 Chrome 实测消息行内头像顶 720、气泡顶 718、气泡底 761、时间顶 765，右侧头像与气泡间隔 10px，控制台无错误。图片消息改为直接展示 12px 圆角图片本身，不再包裹气泡背景、边框或内边距；默认 `[图片] 文件名` 占位不显示，真实说明文字作为无气泡说明显示在图片下方；群聊与 Agent 页面截图/控制台检查无错误。Web 控制台精简：Agent 顶栏合并为单行（标题内嵌在线状态与模型，仅保留「详情」「新对话」），运行记录与工具合并为「Agent 详情」抽屉内双 Tab，工具项去掉原始代码名/来源标签/重复数量，移除手动刷新、手输会话 ID、重复空态新建按钮和发送开关的提示图标；规则页将试跑收纳为「试跑」弹窗、移除空态重复新建按钮，试跑会话选项仅显示会话名称不暴露 wxid；无头 Chrome 检查 Agent 页、详情抽屉、新对话弹窗、规则页及试跑弹窗，控制台无错误 |
| Web 账号小白化接入、多账号与导航重组 | **已通过（隔离测试核心 + 假 wx/扫码助手/假 sidecar E2E；真实第二个微信扫码待验收）** | 隔离核心（临时数据目录与独立端口）注入假 `wx`、假 sidecar 与登录二维码：浏览器空态只显示「添加账号 → 输入名称 → 手机扫码」，添加弹窗仅「账号名称」一个输入项；提交后创建使用独立 alias/端口的本机账号并自动弹出「扫码登录 · 测试微信A」，写认证标记后假 wx 退出 0、假 sidecar `/health` 通过，弹窗进入「登录成功」且账号卡片显示在线；保持「添加账号」可见并成功添加第二个账号，第二个弹窗标题为「扫码登录 · 测试微信B」，取消后卡片为离线且仅显示「扫码登录」「删除」，第一个在线账号仅保留「删除」。导航实测为 `概览/消息/Agent/发送队列/设置`，设置二级菜单默认折叠、展开为「账号/风控中心」，访问子页自动展开；`API 管理` 页面与菜单已移除，旧 `/api-management`、`/integrations` 重定向首页，后端 Bot API/Webhook 接口保留。服务端自动化覆盖两个账号独立端口/alias、注册表持久化、删除清理、独立 `wx auth login` 与 sidecar 启动、主账号登录代理与取消。真实线上账号保持在线，未被隔离测试影响 |
| Web 细节优化：顶栏、视频、Logo、删除入口 | **已通过** | 真实视频消息经 sidecar 下载 `GET /api/messages/:id/media` 携带 `Range: bytes=0-15` 返回 `206 video/mp4`、`content-range: bytes 0-15/364464`、`content-length: 16`；无头 Chrome 在消息页验证自定义仿微信视频播放器：`video` 元素无原生 `controls` 属性；暂停时显示首帧封面、居中玻璃播放按钮与右下角时长 `0:03`，悬停时显示自定义进度条、`0:00 / 0:03`、静音与全屏按钮（控制层 `opacity: 1`，未悬停为 `0`）；真实鼠标事件点击居中按钮后 `paused=false`、`currentTime` 从 `0.1` 前进到 `0.95`、`is-playing` 生效且居中按钮消失，再次点击视频后暂停并恢复居中播放按钮；父容器背景透明、无边框、无内边距。Agent 会话删除图标未悬停时计算样式 `opacity: 0`，悬停时 `opacity: 1`，不再常亮。账号卡片在线仅保留「删除」，离线本机账号保留「扫码登录 + 删除」；顶栏仅保留「已连接/未连接」状态标签与刷新按钮，无「实时」文字与退出按钮。新 Logo 已在 36/46/64/180px 尺寸渲染检查。无头 Chrome 控制台无错误；线上真实账号保持在线 |
| Agent 全聊天自动接入与单一自动回复按钮 | **已通过（线上浏览器 + 服务端自动化；未主动触发真实联系人消息）** | 线上 Agent 页仅保留「自动回复已开启 / 详情」按钮，移除「新对话」「同步发送到微信」和规则菜单（旧 `/rules` 重定向 `/agent`）；左侧自动列出全部 7 个微信会话（不要求先手工绑定/新建对话），导航为 `概览/消息/Agent/发送队列/设置`。用真实鼠标点击顶部自动回复按钮：成功切换为「自动回复已关闭」且 `GET /api/agent/settings` 返回 `autoReply:false`；再次点击恢复「自动回复已开启」且接口返回 `true`（最终保持开启）。服务端新增测试覆盖：默认开启；群聊不带 @ 也由 Agent 回复并落入 outbox（`source=api`）；关闭后即使存在 any 规则也无自动回复；关闭时管理端手动 `/api/agent/chat` `deliver=false` 仍可对话且不入队；重新开启后私聊恢复自动回复；非法参数返回 422。部署后线上 Agent 可用且自动回复已开启；本轮未主动向真实联系人发送消息 |
| 消息与 Agent 合并为统一工作区 | **已通过（线上无头 Chrome 验证）** | 一级导航精简为 `概览/消息/发送队列/设置`；旧 `/agent`、`/rules` 均重定向到 `/messages`。消息页右上保留 `自动回复` 按钮与 `Agent 详情` 按钮，每个聊天头部显示 `聊天 / Agent` 分段切换。实际选择一个存在 Agent 会话的聊天并切换到 `Agent`：工具栏显示 `Agent 在线 · deepseek-v4.1-flash · 4 条消息`，成功显示 Agent 消息气泡、可展开工具执行记录（读取微信消息）、清除记录按钮与控制台输入框（占位 `在控制台问 Agent…`）；切回 `聊天` 后恢复真实微信消息与发送输入框。无头 Chrome 控制台无错误。自动回复开关保留当前持久化状态（QA 时显示「自动回复已关闭」，未擅自修改；点击页面右上按钮即可开启） |
| 表情包适配、协议扩展与工具补充 | **已通过（真实账号表情包预览/发送 + 自动化）** | 先在线上数据目录执行 SQLite `.backup` 备份，再重启完成 schema `v11 → v12` 迁移并确认账号在线。`GET /api/stickers` 返回 `supported=true`、3 个已保存表情；3/3 通过 `GET /api/stickers/:id/preview` 返回 PNG（8674 / 366764 / 67610 字节，预览首次缓存未就绪时内部重试成功）。无头 Chrome 在消息页选择文件传输助手，打开「表情包」选择器：3 张缩略图全部 `naturalWidth>0`；点击发送第一枚表情后 outbox `kind=sticker, source=api, decision=send, status=sent`，无 `lastError`；回声合并 `external_id`，`GET /api/messages/:id/media` 返回 `200 image/gif`（2584 字节），界面 `.wb-sticker-message img` 加载成功且选择器关闭。真实只读协议调用：`GET /api/chats/info` 读取文件传输助手成功；`GET /api/groups/members` 在真实群返回 5 名成员及 id/displayName/nickname/mentionName。`GET /api/agent/tools` 返回 25 个默认工具（含 7 个新工具）；引用回复/@提及、会话状态变更、撤回未对真实会话主动触发，由服务端协议测试 + sidecar 单测覆盖。自动回复开关保持当前持久化值（本轮 QA 时为关闭，未修改）。 |
| 统一消息时间线、标准消息格式与 Agent 设置页 | **已通过（真实核心迁移 + 线上浏览器；结构消息用隔离样例验收）** | 线上数据库先 `.backup` 到 `/tmp/wx-bridge-pre-v13.sqlite`，重启后 `schema_version` 从 12 迁移到 13，`messages.role` 统计 `user=117, agent=4`（历史 Agent 出站按 outbox `meta.agent` 回填），账号在线。线上浏览器：消息页页头只有 `Agent 设置`，无聊天/Agent 页签；`Agent 设置` 打开 `/agent-settings`（设置侧栏也显示该项），页面展示 `自动回复已关闭`、Agent 在线、运行记录 5 条、工具 25 个；可信鼠标点击开关：`false → true`（按钮变自动回复已开启）→ 再点恢复 `false`（最终保持原状态），控制台无错误。消息时间线中历史 Agent 回复显示独立 `Agent` 角色标签；历史误标为文件的引用消息（content 为正文、无 mediaPath）显示为普通文本气泡而不是文件卡片。隔离核心（临时 SQLite，预置引用/文件/聊天记录/Agent 行）视觉验收：引用块显示 `阿明 · [图片]` + 正文，文件卡片显示 `季度报告.pdf · 文件 · 点击下载`，聊天记录卡片标题 `周末计划`、`3 条` 与 3 行摘要，Agent 消息显示 `Agent` 标记、人工消息无标记，控制台无错误。真实主账号未新收到合并聊天记录或文件消息；对应的 `messages` meta 入库、文件下载/元数据缓存、聊天记录摘要由服务端协议测试与 sidecar 单测覆盖 |
| 队列页签卡顿、消息页图片/文件发送、Agent 自定义设置 | **已通过（真实核心浏览器验收；媒体外发因免打扰时段仅到待发队列）** | 发送队列：单次加载账号队列快照（18 条已发送），真实鼠标依次点击「排队中/已发送/失败/已拦截/已过期/已取消/全部」7 个页签，期间 `/api/outbox` 请求 0 次、MutationObserver 未观察到 loading/spinner/skeleton，各页签即时显示对应本地筛选结果；页面加载与队列刷新仍走 API。消息页：输入区显示「表情包 / 图片 / 文件」，通过文件输入分别选择 199 字节 PNG 与 37 字节 TXT，真实走 `/api/media` 上传（`/api/outbox/:id/media|file` 返回字节与本地一致）→ `/api/messages/send` → outbox（kind=image/file、source=dashboard、mediaPath 存在），待发内容保留原始展示名 `[图片] wxbridge-ui-test.png` / `[文件] wxbridge-ui-test.txt`，UI 出现对应排队气泡与「图片已进入发送队列」「文件已进入发送队列」提示；当时处于免打扰时段（23:00–07:30），Governor 返回 `quiet_hours` 延迟，未真实发往微信；测试任务均通过取消接口取消并清理（无待发残留）。Agent 设置：浏览器编辑系统提示词、temperature 0.3、maxSteps 7、historyLimit 35，未保存标记与按钮状态正确，保存后 `GET /api/agent/settings` 与刷新页面均回读一致且 `autoReply` 保持原值 `false`；随后清空提示词并恢复原值（temperature 0.7、maxSteps 6、historyLimit 30、autoReply false）。服务端/OpenAI-compatible 测试验证自定义系统提示词进入 system 消息、temperature 0.25 随请求发送，设置越界/空 patch 返回 422，模型参数持久化与校验由服务端测试覆盖，控制台无 JS 错误 |
| Agent 详情/工具移除、回复管理表、概览图表、微信表情与系统通知 | **已通过（真实核心浏览器验收 + 自动化）** | 数据库先 `.backup` 到 `/tmp/wx-bridge-pre-v14.sqlite`，重启后 schema `13→14` 并存在 `agent_reply_overrides`，账号在线。Agent 设置页无「Agent 详情」「运行记录」「工具目录」文案与 `.wb-run-list/.wb-tool-list` 节点，仅保留自动回复与自定义表单及「回复管理/返回消息」按钮。回复管理页 `/reply-settings`（设置侧栏入口）显示真实 9 个会话（5 个群聊、4 个私聊）表格，列为会话/最近消息/当前状态/单独控制；全局默认关闭时 9 行均为不回复；对「文件传输助手」逐行切到「开启」→当前状态变「会回复」→切「关闭」→「跟随全局」，API 与 UI 同步且最终不遗留覆盖；在全局默认关闭前提下一键全部关闭（9 行 mode=off、effective=false）→全部跟随全局（9 行 mode=inherit、覆盖清空），搜索「文件传输助手」得 1 行、清除后恢复 9 行，控制台无 JS 错误。其余后端测试覆盖：单群在全局关闭时单独开启会触发 Agent、单独关闭的群不回复、单会话覆盖优先、批量开/关/继承、无效 mode 422、缺 accountId 400、未知账号 404、账号删除级联；Agent 不可用时旧规则回退遵循同样策略。概览：四个顶部卡片 `.wb-stat-sub` 数量 0；新图表 24 个自然小时桶（API 标签 `00:00`…`23:00`，共 24 点）、48 根并列轨道、横轴 8 个整点标签（最后 `23:00` 完整可见不裁切）、底部「共收到 79 条 · 发出 18 条」与图例「收到/发出」，无旧 `.wb-chart` 节点。消息页：历史 `[旺柴][旺柴]` 与 `[得意]` 文本短码渲染为内联系统彩色 emoji（4 个 `.wb-wechat-emoji`，标签 `[旺柴]`/`[得意]`，气泡原始 `[旺柴][旺柴]` 不再出现），历史 type 10000 好友添加通知（旧 `other` 非空行）改为居中系统提示与时间、无「[其他消息]」气泡；聊天列表旧空 `other` 预览回退 `[表情]`。侧车单测覆盖 type 10000/10002 → system 及撤回 replacementText 回退；服务端协议测试覆盖 system 入库。 |
| 控制台右侧区域排版改版（去卡片堆叠） | **已通过（真实核心无头浏览器多尺寸验收）** | 设计参考 Linear Dashboards、LogRocket 仪表盘对比与 Joinery Settings 模式的公开资料后落地：单一主画布、内部分隔、设置双栏锚点与更少表面。1440×1000 实测：顶栏显示「当前账号」标签；概览、Agent 设置、回复管理、发送队列、风控中心均只有 1 个主 `.wb-card` 表面（概览由原 8 张卡合并为 `wb-ov-surface` 指标带+图表/额度+最近消息/风控四区，风控中心同构；Agent 设置 `wb-settings-workspace` 左锚点信息栏宽 216、右 `wb-settings-canvas` 宽 894；回复管理与发送队列各自为单表面）；页头说明文案可见（`.wb-page-desc display:block`，概览/设置/风控等 6 个页面回读非空，风控说明保持单行），无横向溢出与 JS 错误。功能回归：Agent 锚点链接可写 hash 到 `#agent-custom`；发送队列切「排队中」显示空态、切回「全部」仍 18 行，期间 `/api/outbox` 请求 0 次、无 loading 闪现；回复管理仍为单表面且 9 行全部 `inherit`。响应式 1024/900/820/390 宽度下概览、Agent 设置、回复管理、发送队列、消息页均 `scrollWidth === clientWidth`；概览指标带 4 列→2 列，设置双栏→单栏，390 宽度发送队列独立冷启动加载后仍显示 18 行。本轮仅改前端版式与样式，未改后端/数据库（schema 仍 14），服务端 94 / CLI 13 / sidecar 18 项测试保持不变。 |
| 去模板化：移除页内 title/description，顶栏承载路由标题与页面操作 | **已通过（真实核心浏览器验收）** | 设计依据：Vercel Web Interface Guidelines（对齐/排版/单一页面标题与操作）、Genus Page layout（顶栏是唯一页面标题，不在页内重复，页头仅承载操作或摘要）与 Vercel Geist（中性表面+细边线、颜色只表达状态）。实现：移除 `PageHeader` 与全部页内标题/描述；顶栏左侧小号面包屑+唯一 `h1` 路由名+账号切换，右侧 `PageActions` portal 承载该页主操作/上下文标签。1440×1000 实测 7 个页面（概览/消息/发送队列/风控中心/Agent 设置/回复管理/账号）`.wb-page-header/.wb-page-title/.wb-page-desc` 数量均为 0，首张内容表面 y=80，顶栏高 56；面包屑分别为 工作台/概览、工作台/消息、工作台/发送队列、设置/风控中心、设置/Agent 设置、设置/回复管理、设置/账号；顶栏操作分别出现 Sidecar HTTP+均衡策略、Agent 设置、发送媒体、调整限额+暂停发送、返回消息、添加账号，回复管理无多余操作。交互实测：消息页顶栏「Agent 设置」导航到 `/agent-settings`，Agent 设置顶栏「返回消息」回到 `/messages`；发送队列顶栏「发送媒体」打开模态框（`.ant-modal` 存在）、风控中心「调整限额」打开抽屉（`.ant-drawer-open` 存在）、账号页「添加账号」打开新增弹窗；回复管理正常渲染 9 行；发送队列顶栏式布局下切「排队中」0 行/「全部」18 行。移动端修正：390px 顶栏右侧 `display:contents` 使操作插槽成为独立整行，390/900 宽度概览、Agent 设置、发送队列均无横向溢出（scrollWidth===clientWidth）；控制台无 JS 错误。本轮仅前端与文档，后端/数据库未改，服务端 94 / CLI 13 / sidecar 18 项测试保持。 |
| 去掉右侧内容区外层卡片容器，改为平铺画布 | **已通过（真实核心浏览器验收）** | 移除页面与状态组件中全部 `.wb-card` 包裹：概览/风控 `wb-ov-surface`、Agent 设置 `wb-settings-canvas`、回复管理 `wb-reply-surface`、发送队列 `wb-table-surface`、消息 `wb-chat`、账号行与空/加载/错误态均不再嵌套卡片；仅用上下/左右细线与留白分区。1440×1000 实测 7 个页面 DOM 中 `.wb-card` 数量均为 0；概览/消息/发送队列/风控/Agent 设置/回复管理/账号的首个区块均从 (262, 80) 起、宽 1144；概览指标带上下细线与下方图表/额度、最近消息/风控动态分隔线清晰，无外框；Agent 设置左右两栏直接落在画布，表单分组输入仍可辨识；回复管理与发送队列表头透明、圆角 0px，无卡片底；消息列表/聊天区/输入区以细线组织；账号平铺行宽 1144（`align-items:stretch` 修正后原 299px 收缩问题），状态在行右端。视觉截图逐页检查；390/900 宽度概览、Agent 设置、发送队列仍无横向溢出，390 冷启动发送队列显示 18 行且 `cards=0`。回归：回复管理切换三态后恢复 allInherit（global=false）、顶栏发送媒体弹窗与调整限额抽屉、概览图表标签、微信表情渲染均正常，无 JS 错误。本轮仅改前端与文档，后端/数据库未动，服务端 94 / CLI 13 / sidecar 18 项测试保持。 |
| 品牌统一为 wx-bridge、重写 README 与 banner 重制 | **已通过（真实核心浏览器 + SVG 边界验收）** | 全仓旧中文品牌名检索 0 处；同步更新 AGENTS.md、constitution、中英文 README、登录页、侧栏、页脚、页面 title/meta、默认规则名、服务端测试文案与 CLI 默认本地账号名（旧默认名 → `wx-bridge`），线上本地账号显示名也通过 PATCH 改为 `wx-bridge`，账号保持 online/connected。README 顶部重写为徽章 + 核心能力 + 状态 + 架构，保留快速开始、Bot API 示例、文档索引和基线说明；中英文链接检查 0 失效，旧品牌/旧页头表述 0 命中。登录页 title/meta/loginTitle 与侧栏 brand 均为 `wx-bridge`，页脚 `wx-bridge · v0.1.0`，顶栏账号 `wx-bridge · 在线`，1440 无横向溢出、无 JS 错误、`web/dist` 旧名 0。Banner 重制为 1280×400：左侧眉题（x100..343，胶囊 x64..358）、标题、定位、微文案、四枚功能标签独立占位；右侧两个气泡 y54..130（尾尖至 y142），桥面弧线位于其下，护盾占据 y175..271，与气泡最小间距 33px；渲染后对全部 13 个 `<text>` 做 `getBBox` 两两检测，重叠数为 0，逐项截图核验。回归：服务端 94 / CLI 13 / sidecar 18 测试通过，类型检查与构建通过；无后端功能改动（除默认规则回退名与测试文案）。 |
| 设置折叠图标、回复管理去重与右侧全幅画布 | **已通过（真实核心浏览器验收）** | 设置二级菜单右侧折叠标记由文字 `▾` 改为 Ant Design `DownOutlined` SVG（11×11，线性 chevron）；可信鼠标连续点击：`aria-expanded false→true→false`、`.wb-nav-sub` 同步出现/消失、图标 `transform none→rotate(180deg)→none`，无文字字符残留。回复管理顶部 `.wb-reply-global-card` 与对应 `globalMutation` 已删除，DOM 条带数量 0；9 行会话保留，表格头部「一键全部开启 / 一键全部关闭 / 全部跟随全局」均在；验证全程只读，未改现有全局开关、回复覆盖、Agent 配置与账号状态。右侧铺满：`.wb-content` 取消 max-width/外边距，`.wb-main` 背景铺满全高；1440×1000 下 `.wb-main`/`.wb-content` 均为 x=228→1440、宽 1212，内容从 y=56 顶栏下边线开始；概览指标带、回复管理、发送队列、风控、Agent 设置工作区、账号行首区块均从 x=228 起、宽 1212；消息页 `.wb-chat` 占满 y=56→1000（高 944）。Agent 设置左栏 268px、右侧全宽并以整屏高竖线分隔；底部留白由主画布背景连续填充。多宽度检查：1920 首区块宽 1692、1024 宽 946、900 宽 822、820 宽 742、390 宽 312，均 `scrollWidth===clientWidth`；820/390 风控页均正常铺满无溢出；390 宽度指标带折成 2 列、设置折叠为单栏。无 `.wb-card`、无 JS 错误；服务端 94 / CLI 13 / sidecar 18 项测试通过，类型检查与构建通过。本轮仅前端与文档，后端/数据库未改。 |
| 分享链接卡片、撤回消息保留与入站媒体本地归档 | **已通过（协议级自动化 + 真实核心浏览器验收）** | 分享链接：sidecar 将 type 49 appMessageType 5 解析为 `kind=link`、`meta.link={title,url,sourceName?,description?}`、`content=[链接] 标题`；核心白名单/前端类型新增 `link`，新增单测断言映射与元数据。真实核心中 11:33 的旧 `other` 行（`[Link] 标题\n长 URL`，旧 sidecar 遗留）被前端兼容解析：在「AI 时代」打开后显示 `.wb-link-card`（来源 `mp.weixin.qq.com`、标题「京东宣布上线行业首个Computer Use语音支付…」、打开链接按钮、`href` 为 https 微信文章地址），不再把整段 URL 铺在气泡里，气泡文本中无原始 `mp.weixin.qq.com/s?`；会话预览显示 `[链接] 京东宣布…`；1440×1000 截图与 DOM 验证通过、无 JS 错误。撤回/归档：sidecar watch 增加 `message.recalled`，`wx messages get` 撤回壳映射 `kind=system` + `meta.recall={targetExternalId,replacementText?,observedAt?}`；核心 `MessageService.ingest` 在原消息存在时只合并 `meta.recall` 并保持 kind/content/media_path、不新增行，原消息缺失时存 `externalId=recall:<target>` 提示。`MediaArchiveService` 入库后异步归档入站附件到 `dataDir/media/inbound/`（0600），媒体路由首次下载补存，`wx_get_media`/Agent 图片优先复用本地副本。协议级测试：`sc_recall_img_1` 图片入站后 `media_path` 指向 `media/inbound/` 且字节一致；随后 fake sidecar 对同类请求返回 410 `message_recalled`，并投递带 `meta.recall` 的同 `externalId` 撤回事件，同一消息行保留 `kind=image`、原 `media_path`、`meta.recall.replacementText`，`/api/messages/:id/media` 仍由本地归档返回 200 image/jpeg 与原字节；数据库该 externalId 仅 1 行。真实核心复核：本轮浏览消息后 7 张历史入站图片被路由补存到 `~/.local/share/wx-bridge/core/media/inbound/msg_*.jpg`（含 contentType/sha256 元数据）；12:29 被撤回的 `Nothing` 图片在微信端已 410 `message_recalled`，原图字节无法从微信恢复（本机未提前归档），原消息行仍保留；已按 daemon `message.recalled` 事件为该行补写 `meta.recall`，`/messages` 显示原记录与「已撤回」标记（tooltip 明确「原附件未能归档」），会话预览 `已撤回 · [图片]`，界面无报错。服务端 94 / CLI 13 / sidecar 18 项测试通过，类型检查与构建通过；仅归档附件与元数据更新，无数据库 schema 变更（仍为 14）。 |
| 图片 beUI 遮罩预览、账号编辑、Agent 设置降噪、新会话默认关闭 | **已通过（真实核心浏览器验收 + 服务端自动化；新会话默认关闭未向真实联系人发消息）** | 产品经理子 agent（只读调研，`task-1`）检查当前设置页并在 1440×900 / 390×844 实测，结论是同一状态与操作被页内侧栏、正文和顶栏重复表达；按其方案删除页内 268px 侧栏、英文 eyebrow、编号 kicker、状态胶囊、大号自动回复按钮与嵌套灰底参数卡，收敛为「摘要栏 → 自动回复 Switch → 提示词与模型」单栏画布，未保存操作只在顶栏出现，补充放弃确认与站内/刷新离开守卫。真实核心 1440×1000 实测：无 `.wb-settings-aside/.wb-settings-workspace`、旧胶囊/大按钮，正文两个 H2「自动回复」「提示词与模型」，摘要含「全局设置 · 对所有账号生效 / Agent 可用 / 模型 openai / deepseek-v4.1-flash / 管理会话例外」，参数区透明无边框三列（345×3），干净状态顶栏操作位为空；输入草稿后顶栏显示「未保存 / 放弃 / 保存修改」，点击侧栏链接触发离页确认且取消后草稿保留，确认放弃后输入与顶栏操作清空；390×844 实测页面高 959px、`scrollWidth=390` 无横向溢出、参数单列 280px、textarea 278px、摘要两行，脏状态顶栏操作换行完整。线上原设置未被验收草稿改动：`autoReply=false`、`systemPrompt=''`、温度/步数/历史为 `0.7/6/30`，11 个会话覆盖均为 `off`。账号页真实点击「编辑」打开弹窗：标题「编辑账号」、名称 `wx-bridge`、策略「稳健/均衡」且均衡选中；保存返回「账号已更新」；自动化新增 `PATCH /api/accounts/:id` 改名断言并通过，策略切换由既有 governor API 测试覆盖。图片预览：从 beUI registry 原样引入 `ImageViewer` / `morphing-lightbox` 源码及辅助文件（`ImagePreviewProvider` 全局挂载），消息图片、表情与发送队列缩略图改为按钮触发；真实消息页 5 个图片触发器均为 `button`、新标签锚点 0；点击归档历史竖图（1080×1919）打开 `role=dialog` 遮罩灯箱，仍只有 1 个浏览器页面，遮罩/缩放按钮/标题/底部说明可见，点击放大后 `aria-pressed=true`，Esc 与点击遮罩均关闭；无 JS 异常。新会话默认关闭：线上先备份数据库到 `/tmp/wx-bridge-pre-v15.sqlite`，重启后 `user_version=15` 且 `trg_messages_new_conversation_reply_off` 存在，既有覆盖未重写；服务端测试覆盖新私聊与新群聊即使全局 `autoReply=true` 首次消息也写入 `mode=off` 且不生成回复，显式开启后才回复，显式恢复 `inherit` 后跟随全局；未向真实联系人发消息验证默认关闭，真实核心验证限于迁移、既有数据不受影响与自动化。服务端 94 项、CLI 13 项、sidecar 18 项通过，typecheck/build 通过。 |
| 社交扩展：好友申请/拒绝限制、联系人标签、朋友圈、群组全链路 | **已通过（隔离自动化 + 真机只读冒烟；未在真实账号执行写操作）** | 扩展 Sidecar Protocol 1.1：sidecar 新增 `/contacts`、`/contact-labels`、`/friend-requests`、`/moments`、`/groups` 显式动作白名单与 `social` SSE；核心新增 v16 `social_actions`/`friend_request_rejections`、`SocialService`、全部社交 API、`/social` 四标签页与 6 个 Agent 工具；真实账号只读冒烟确认 capabilities 全部可用，联系人/标签/好友申请/朋友圈/群/通知接口均返回 200 且 schema=16；未对真实账号执行发送申请/同意/拒绝/发帖/建群等写操作，写路径由假 sidecar 与 sidecar 单测覆盖。真机只读复核发现 `contacts/groups list --search` 会被 CLI 接受但实际不过滤（无匹配查询仍返回条目），已改为转 `contacts find`/`groups find` 并复测无匹配均返回 0；朋友圈媒体临时文件无扩展名，已按魔术字节识别真实 MIME，真机只读返回 `image/jpeg`（缩略图）且群二维码为 `image/png`。**好友拒绝/取消原生内核限制**：核对 wx 4.15 CLI/HTTP 路由与二进制错误表后确认只有 `accept`/`send`/`delete`（delete 仅本地），无远端 reject/cancel mutation；本实现不伪造远端成功：`reject`/`cancel` 调用本地 delete，持久化 `friend_request_rejections` 并按 requestId+expectedVersion 过滤，响应明确 `remoteApplied:false/localOnly:true`，UI 二次确认说明“仅本地拒绝，不会通知对方”（该项为当时旧版记录，随后已由自有原生内核 verifyuser opcode 4 的真实拒绝实现替代，旧内核才回退本地；以第 5 节及 native-core-protocol 为准）；版本变化的新申请不被隐藏。朋友圈：`post/comment` 幂等键复用返回缓存；`moment_post_uncertain` 等错误记录 `unknown` 并返回 409，同幂等键重试不再触发 sidecar；媒体/下载/二维码均可代理。服务端 98 项、sidecar 20 项、CLI 13 项测试通过，typecheck/build 通过，构建后数据库 schema 16 备份位于 `/tmp/wx-bridge-pre-v16.sqlite`。 |
| 自有原生内核整合、方向修复、朋友圈重构与扩展协议 | **已通过（真实核心只读 + 隔离自动化；真实微信写操作未执行）** | 仓库 `native-core/` 全量纳入 MIT 衍生源码并统一产品为 `wx-bridge-native 1.0.0`，`scripts/build-native-core.sh` 仅从仓库源码构建安装；线上二进制、数据与配置迁移到 `native-core` 私有路径，旧数据密文保留只读域隔离兼容。schema v17 将历史 37 条手机端自消息 `direction=in,is_self=1` 修正为 `out`（当前 in/self=1 为 0）；sidecar 按 `senderId == wxid` 判定自消息；会话预览/概览/气泡统一使用 `isOutgoingMessage`。朋友圈改为多列瀑布流，卡片高度随内容自适应，媒体按钮/容器背景透明，原图 409 自动回退缩略图，真机 1440 宽度实测 12 卡 3 列、高度 11 种、26 图全加载、无破图、滚动无横向溢出，390 宽度单列。新增 5 个扩展域（me/favorites/transfers/miniprogram/account-operations）共 20 个白名单动作，`/api/native/{domain}/{action}`、`/api/native/capabilities` 与 `wx_native_protocol` 工具接通；真机只读成功：me/get、favorites/list(0 条)、favorites/tags、transfers/list(0 条)，非法 appId 返回 422 invalid。回退原因改为 `native_core_reject_capability_missing_local_delete`；真实待处理申请拒绝成功/写操作仍待第二可控账号验收，取消/忽略仅本地。 |
| 社交四页产品化重构、去前缀与朋友圈自定义视频 | **已通过（真实核心浏览器桌面 1440×1000 + 移动 390×844 验收，零 JS 异常）** | 会话预览与概览不再渲染发送者/方向文字前缀，仅展示消息内容；朋友圈视频复用消息页 `VideoPlayer` 自定义播放器：2 个视频均无原生 `controls`，实测点击播放 `is-playing=true`、`paused=false`、进度 1.39s/30s。四页重排：好友申请将添加好友收进弹窗、突出待处理并中文化状态；联系人 90 人主从双栏、列表内部滚动、详情不裸露 wxid、标签管理弹窗；朋友圈联系人相册筛选 + 分层可见性发布器（公开/仅自己/部分可见/不给谁看 + 图片/视频 + 可选链接折叠区）；群组 23 群主从布局、群设置弹窗聚合设置/退群、成员与置顶分区，隐藏 `@chatroom` 原始群 ID。桌面联系人/群组工作区高 824px 无页面级纵向滚动；390 宽四标签完整平铺、无横向溢出、联系人列表限高 360px、朋友圈发布弹窗宽 368px 无底部溢出。 |
| 服务端自动化测试 | **已通过（基线）** | 102 项服务端测试（users/画像/命令系统/自身回声乱序去重/仅名称本地多账号建号/独立 wx alias 登录与 sidecar 启动/主账号扫码登录代理与取消/视频预览与 Range/Agent 全局默认自动回复与群聊默认接入/按会话回复策略（覆盖优先级、批量开关、规则回退、账号级联）/表情包 sticker 入站预览外发与 v12→v14 迁移/引用/文件/聊天记录/系统通知 meta 与文件下载/Agent role 标记/引用提及/会话状态/群成员/撤回/7 个新 Agent 工具/自然小时概览序列、v11 历史重复清理/OneBot 混排/媒体/语音/视频段/远程 URL SSRF/DSH 工具/Agent 全媒体入站与多模态/历史图片重放/runs API/文本格式化/媒体 caption 独立入队/哈希签名守卫/链接扩散守卫/Base64 上传/媒体下载/Agent 四类媒体工具/v6→v12 迁移/稳定 requestId 重试）；CLI 13 项测试（含 `send --voice/--video`）；`npm run typecheck` 与 `npm run build` 通过；另有社交扩展测试：能力声明、联系人/标签/图片路径、好友申请同意/隐私/幂等/本地拒绝与过滤、朋友圈发布/评论幂等与不确定状态不重试/媒体与文章代理/下载/通知、群组 find/lookup/成员/管理员/公告/置顶/二维码/退群等全部路由（见根目录 README） |
| wx-bridge 原生内核 sidecar 单元测试 | **已通过** | 25 项：假 `wx` CLI 调用契约（含 type 10000/10002 系统通知与撤回 replacementText 回退）（含 `--image`/`--voice`/`--video`、头像读取、表情包 list/preview/send、quote/mention 发送参数、会话状态/群成员/撤回），消息/回声/表情包 type 47 映射，引用回复/文件/合并聊天记录（type 49 appMessageType 57/6/19）转换与 meta，群 @ 补全，群名称回退，错误分类，SSE，HTTP 鉴权与 503，文本/表情包/图片/文件/语音/视频发送校验，`POST /media` 下载校验，`fetch_avatar` 头像读取，扩展 HTTP 端点，社交协议 1.1（health 能力声明、联系人/标签 set 参数、好友申请 expectedVersion/隐私/幂等与本地拒绝标记、朋友圈发帖/媒体/目录下载、群组 find/lookup/create/二维码、扩展能力真实 reject 成功/旧版本地回退/probe 能力） |

### 本轮真机测试环境

- 主机：macOS 26.4（arm64）；Node.js 24；Python 3.9.6。
- 协议端：自有 wx-bridge 原生内核（源码纳入 `native-core/`；初始 MIT 代码归属见 `native-core/LICENSE`，当前产品 `wx-bridge-native 1.0.0`）
  `0e4e24956dba537790fde2021f7874b998ffe0e1`；macOS arm64 资产
  `wx-v4.15.0-darwin-arm64`，实测 SHA-256 与 release 校验清单一致）。
- 协议端不是官方客户端、不经过 ClawBot/iLink、不需要 Windows、不使用 RPA/Hook。
- 运行时数据与凭据均存放在仓库外的 CLI XDG 私有目录（`~/.config/wx-bridge`、`~/.local/share/wx-bridge`、`~/.local/state/wx-bridge`）；测试账号只向自己的「文件传输助手」或测试会话发送测试文案。

## 2. 原生协议真机操作步骤（可复现）

以下命令中的 `<...>` 均为占位符；请用本机私有目录中的真实值替换，不要把真实值写入文档或提交。

**推荐直接用 CLI**（会自动完成下面 A–C 的 daemon、sidecar、核心与账号接入，并把登录状态保存到 XDG 私有目录）：

```bash
bash scripts/build-native-core.sh   # 首次安装固定版本 wx v4.15.0
npm install && npm run build
npm run cli -- login                   # 首次扫码；之后 `up` 自动复用
npm run cli -- status
npm run cli -- down && npm run cli -- up   # 已验证：不重新扫码，约 2 秒恢复在线
npm run cli -- send filehelper "wx-bridge CLI 测试"
npm run cli -- messages --to filehelper --limit 5
```

以下 A–C 为底层等价手动步骤，便于排障与精确控制。

### A. 安装并启动原生 daemon

```bash
bash scripts/build-native-core.sh
# 默认：~/.local/share/wx-bridge/native-core/wx
WX="$HOME/.local/share/wx-bridge/native-core/wx"
DATA="$HOME/.local/share/wx-bridge/native-core/data"
mkdir -p "$DATA" && chmod 700 "$DATA"
python3 -c "import secrets;print('aw_'+secrets.token_urlsafe(24))" > "$DATA/api.token"
chmod 600 "$DATA/api.token"
"$WX" serve --data-dir "$DATA" --listen 127.0.0.1:18990 --token-file "$DATA/api.token"
```

- [x] `wx --version` 显示 `wx 4.15.0`；`wx version` 的 `Backend` 为 `native`。
- [x] `GET http://127.0.0.1:18990/health` 返回 200，daemon 状态 `ready`。

### B. 创建账号槽位并扫码登录

另开终端：

```bash
"$WX" --json accounts create --alias wxbridge \
  --server http://127.0.0.1:18990 --token-file "$DATA/api.token"
"$WX" --json auth login --account wxbridge --strategy qr --force-qr \
  --qr-refresh auto --max-refreshes 3 --timeout 900 \
  --qr-output "$DATA/login-qr.png" \
  --server http://127.0.0.1:18990 --token-file "$DATA/api.token"
```

把 `$DATA/login-qr.png` 显示在只监听本机的页面，手机微信扫码并点击确认。

- [x] `wx --json auth status --account wxbridge ...` 返回
  `authenticated: true`、`connection: "online"`、`incomingTransport: "native_push"`、`ownUsername` 非空。
- [x] `wx --json me get` 返回真实昵称；`wx --json chats list` 初始为空，向文件传输助手发送第一条约后出现该会话。

### C. 启动 sidecar 并接入 wx-bridge

```bash
python3 -c "import secrets;print('sc_'+secrets.token_urlsafe(26))" > "$DATA/sidecar.key"
chmod 600 "$DATA/sidecar.key"
python3 sidecars/native_core/native_core_sidecar.py \
  --wx-bin "$WX" --server-url http://127.0.0.1:18990 \
  --token-file "$DATA/api.token" --account wxbridge \
  --cursor-file "$DATA/sidecar-cursor" \
  --port 8791 --api-key "$(cat "$DATA/sidecar.key")"
```

冒烟（只读）：

```bash
node scripts/smoke-sidecar.mjs --url http://127.0.0.1:8791 --api-key "$(cat "$DATA/sidecar.key")"
```

在 wx-bridge 控制台「账号 → 添加账号」选择 **Sidecar HTTP**，地址 `http://127.0.0.1:8791`，
API Key 为 `$DATA/sidecar.key`；或使用管理 API 创建 `adapter=sidecar` 账号。

- [x] 冒烟输出 `[health] OK`，`driver=native-core`，`account.wxid`/`nickname` 非空。
- [x] 账号数秒内变为 `online`，`connected=true`，wxid 与昵称自动回填。

### D. 真实主动发送（经完整发送队列）

在 wx-bridge 创建一个私聊规则（供下一步入站验证）：

```json
{
  "name": "原生协议 ping",
  "enabled": true,
  "priority": 10,
  "matchType": "exact",
  "pattern": "ping",
  "scope": "private",
  "replyText": "pong from wx-bridge 原生协议（{{time}}）",
  "cooldownSec": 0,
  "maxPerDay": 0,
  "oncePerConversation": false
}
```

通过 Bot API（管理会话 Bearer 或 Bot Token）入队一条主动消息：

```bash
curl -X POST http://127.0.0.1:8789/api/v1/messages \
  -H "Authorization: Bearer <ADMIN_OR_BOT_TOKEN>" -H "Content-Type: application/json" \
  -H "Idempotency-Key: real-out-<timestamp>" \
  -d '{"accountId":"<ACCOUNT_ID>","conversationId":"filehelper","text":"wx-bridge 原生协议队列发送测试 · <时间>"}'
```

- [x] 响应 202，返回 outbox 记录；轮询 `/api/v1/outbox/<id>` 在约 2 秒内变为
  `status=sent, decision=send, reason=proactive, attempts=1`。
- [x] 真实微信号的「文件传输助手」收到该文本（由测试账号人工确认）；
  `GET /api/v1/messages?conversationId=filehelper` 出现 `out` 记录。
- [x] 同一次发送的 `message.committed` 回声经 sidecar 的 SSE `message` 事件回流，
  wx-bridge 消息表出现 `direction=in, isSelf=true` 的回声；`externalId` 非空。

### E. 真实入站自动回复（已通过）

**本轮实测（2026-12-25 11:23）**：另一个微信账号向当前账号私聊发送 `ping`。wx-bridge 消息表
实时出现 `direction=in, isSelf=false, content=ping`；同一时间段 outbox 新增一条
`source=rule, reason=reply, status=sent, attempts=1` 记录，内容为
`pong from wx-bridge 原生协议（11:23）`；从入站记录到真实发送完成约 2.9 秒；协议端回声
`direction=in, isSelf=true` 与 wx-bridge 的 `out` 记录同时存在，`conversationId` 指向发起私聊的会话。

> **注意：不能用文件传输助手验收入站规则。** 文件传输助手里的消息都是当前账号自己发出的
> （即使是在另一台手机上操作），wx-bridge 原生内核上报为 `direction=outgoing`，sidecar 按 Sidecar
> Protocol 映射为 `isSelf=true`，wx-bridge 只入库、**不触发自动回复规则与 Webhook**。这是防止
> 机器人回复自己/形成回环的设计，不是故障。2026-12-25 实测：同一账号从手机向文件传输助手发送
> `ping`，daemon 记为 outgoing，wx-bridge 入库 `in / isSelf=true`，消息数从 2 变 3，outbox 仍只有主动消息 1 条。

1. 确认规则「原生协议 ping」已启用（scope=`private`），wx-bridge 账号 `online`，sidecar 与 daemon 均在运行。
2. 用**另一个微信账号**（测试小号/可信任的朋友）先添加当前账号为好友，然后向当前账号私聊发送纯文本 `ping`。
   如果只有同一个微信号，也可以改用群聊：拉当前账号进测试群，另建一条 `scope=group` 的 `ping` 规则，
   由群成员发送 `@<当前账号昵称> ping`；不要把群规则当作私聊规则的验收。
3. 期望: 消息在 1–3 秒内经 SSE 入库为 `in / isSelf=false`；规则命中；
   outbox 生成一条 `source=rule, reason=reply` 记录；Governor 拟人延迟后经 sidecar 真实发送；
   发来 `ping` 的私聊会话收到 `pong from wx-bridge 原生协议（HH:mm）`；消息表出现对应 `out` 记录。

- [x] 入站 `ping` 实时到达核心（SSE）。
- [x] 自动回复规则命中并入队（`source=rule, reason=reply`）。
- [x] 经 Governor 的回复真实送达发来 `ping` 的私聊（`status=sent, attempts=1`，协议端有回声）。

### F. 尚未执行的项目

- 群聊 @ 提及真机验证（需要测试群）；当前仅用单元测试覆盖 `mentions.self` 与 `@昵称` 补全。
- 断开 daemon / sidecar / 核心后的离线、重连、重启恢复真机验证。
- 主动风控/验证码/会话失效场景；真实设备上不应主动触发。
- 另一真实微信账号向当前账号发送文本/图片/文件/语音/视频从而自动触发 Agent 入站（需要第二账号）；真实 LLM 多模态调用、多轮图片上下文与真实 sidecar 图片附件已验证通过。
- Agent 通过真实 LLM 调用 `wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video` 的工具链路（由自动化覆盖）；CLI `--voice/--video` 与语音/视频的真实微信设备投递（由自动化与 OneBot 测试覆盖，未用真实设备发送）。
- OneBot 向真实联系人外发图文/文件/语音/视频（自动化覆盖；未用真实联系人测试）。
- wx-bridge 原生内核在 Linux/Windows 平台的运行验证；本轮仅在 macOS arm64 实测。

## 3. 判定标准与清理

- 对真实账号做验收至少应完成 A–E；本轮 A–E 已通过（其中 A–D 为主动发送与回声链路，E 为另一微信账号入站触发自动回复）。
- 群聊、离线重连、风控等未验证项应保留为已知限制，不要写成已通过。
- 测试结束：停用测试账号、停止 sidecar 和 daemon；测试数据仅保留在仓库外私有目录，
  不在提交中保留任何 token、数据库、登录二维码或真实聊天内容。


## 4. 2026-12-26 晚间迭代真机只读验收（无真实写操作）

**环境**：macOS arm64，仓库 `dev` 分支，自有内核 `wx-bridge-native` 与 sidecar 在线；账号 `online`。

### 已执行（真实账号，只读）

- 重启后联系人目录自动同步：核心 `contacts` 表含 102 行、其中 30 行有备注（90 个真实联系人中 30 个设置了备注）；11 个会话名称与联系人备注 100% 一致，39 条匹配到备注的私聊入站消息发送者名称已替换为备注名。
- 朋友圈 30 条首屏中 14 条可见动态，其中 9 条作者属于备注联系人，9/9 的 `authorName` 已替换为备注名；2 个点赞者与 1 条评论者的备注映射 2/2、1/1 正确，无备注时保留原显示名（自动化测试覆盖）。
- 分页接口只读验证：`GET /api/moments?limit=12` 连续翻页共 12 页（130 条缓存动态），每页返回 6–12 条且跨页无重复 ID，`next` 游标不循环；新版前端首屏 12 条，滚动后依次 24、36 条，请求的游标不重复。
- 浏览器（headless Chrome 1440×1000 与 390×844）：朋友圈懒加载、顶栏唯一刷新、子页零重复刷新按钮、互动消息单一已读操作、风控中心禁止词与配额抽屉检查、群列表 23 个/成员 5 人、消息页无“我：”前缀、移动端无横向溢出、零控制台异常。
- （上一轮版本记录，随后已精简）风控中心真实只读数据渲染正常：4 个概览指标、3 个排队节点、7 条自动保护规则，页面无“调整限额/额度/配额”文案，操作区仅有“暂停发送/恢复发送”。当前版本改为 4 指标 + 24 小时节奏图 + 8 条保护规则，见第 5 节。
- 原生协议真机只读：`/api/native/capabilities` 返回 6 个域（新增 `messages`）；`POST /api/native/messages/reminders` 返回当前提醒列表（本机为空）；`POST /api/native/favorites/list` 只读调用成功；Agent 工具仍为 32 个且 `wx_native_protocol` 已列出新域/动作。

### 未执行（仅自动化/隔离夹具覆盖）

- `favorites add-text`、`add-message`、`messages translate`、`reminder-add/remove` 的真实账号写操作：不在真实账号执行，仅用核心/协议自动化夹具验证参数白名单、幂等重放、审计与 `unknown` 保护。
- 真实 `favorites media`（当前账号收藏列表为空）、真实语音 `messages transcribe`、真实公众号文章 `article` 与消息提醒增删：只验证了协议构造与参数校验，未对真实内容调用（避免产生外部写/通知副作用）。
- 真实微信发送未用于本次迭代测试；调度稳定性（抖动退避、错误停批、风控恢复缓起步、重启延迟恢复）由服务端确定性时间测试验证，未主动触发真实风控。


## 5. 2026-12-26 深夜迭代：只读页面/工具审计与隔离写入验收

**环境**：macOS arm64，仓库 `dev` 分支，自有内核与 sidecar 在线、账号 `online`；真实账号只做只读请求与打开原链接，设置保存/自动回复开关仅通过浏览器请求拦截（mock）或自动化隔离夹具验证，未写入真实账号。

### 已执行（真实账号只读 + 浏览器）

- `GET /api/accounts/:id/protections` 返回默认保护：夜间免打扰 23:00–07:30、重复内容拦截 10 分钟、群发/链接拦截 5 个会话/10 分钟、群聊回复需 @；真实状态保持默认未改。
- 非公众号分享链接调用 `/api/moments/:id/article` 只读复现：HTTP 422 已改为 HTTP 409，`code=article_link_required`，消息为可读中文“这条分享不含可读取的公众号文章，请直接打开原链接”，`message` 中不再出现 `{` 或 `daemon request failed`；前端朋友圈卡片「查看」已是 `target=_blank`、`rel="noopener noreferrer nofollow"` 的原链接，不再请求 article 接口。
- 通过带用户手势的浏览器链接点击：成功打开外链新标签（`mp.weixin.qq.com`），`/api/moments/*/article` 请求数为 0、错误 toast 为 0、异常为 0。
- 浏览器只读验收（桌面 1440×1000，全新 profile）：风控页解释性说明段落数为 0，4 指标 + 24 小时节奏图 + 8 条保护行（4 可配置/4 内置），禁用/允许词检查通过；保护设置抽屉默认值与恢复默认正常。用 CDP 请求拦截模拟保存（重复内容关闭、把群发阈值改为 4、群聊 @ 关闭）后页面即时更新；真实 protections 与真实全局自动回复均保持不变。
- Agent 设置页不再出现“自动回复”文字或全局开关，只剩提示词与模型；回复管理顶部全局自动回复开关为唯一入口。用隔离会话数据验证切换全局开关后 `inherit` 会话的有效状态与统计从 0 更新为 1，显式 `off` 保持不变；真实 autoReply 保持未改。
- 账号页与编辑弹窗无“发送策略/稳健/均衡”残留（卡片展示接入时间与风控记录）；概览页无“发送额度/调整策略/额度/策略”残留，改为发送保护 4 项摘要。全站 SPA 只读巡检主路由无异常、无控制台错误/警告；首屏（12 条）无失败请求，朋友圈 `full:false` 媒体直接取缩略图（不再请求原图，实测 200）。滚动到 48 条时另有 5 条元数据 `full:true` 的旧缓存媒体原图返回 422，前端按设计回退缩略图（重试状态机只真正重挂一次，超过上限后隐藏占位），不会显示原始错误或破图。
- 手机 390×844 全新会话：风控页无横向溢出，唯一“保护设置”抽屉宽 390、完全在视口内，底部恢复默认/取消/保存可见；概览/Agent 设置/回复管理/账号/社交无横向溢出。
- Web SSE 订阅补齐 `social` 事件（静态回归测试覆盖）；联系人目录同步改为仅在字段真实变化时写库/广播（自动化验证重复同步不重复触发 `directory.updated`），避免自动失效刷新循环。真机未主动制造外部好友/群变更事件。
- 工具静态审计：`wx_groups` 工具枚举移除 sidecar 不支持的独立 `search` 动作（群搜索走 `list`+`search` 或 `find`），保留 26 个有效动作；`wx_native_protocol` 域枚举与 sidecar 6 域一致。服务端 116 项、CLI 13 项、sidecar 28 项自动化测试全通过。

### 未执行（仅隔离/自动化覆盖）

- 真实账号上保存保护设置、切换全局自动回复、改群聊 @、关闭/开启重复或群发保护：会改变真实账号行为，本轮未对真实账号执行；仅通过后端测试（隔离数据库）和浏览器 mock 请求验证。
- 原生协议/消息工具的新写动作（收藏添加、翻译、提醒增删、转写等）同上一轮，仅自动化/参数校验验证；真实只读 `messages/reminders` 与 `favorites/list` 已在前节验证。


## 6. 2026-12-27 界面状态再精简与联系人朋友圈入口

**范围**：仅调整控制台展示/交互；消息发送队列内部状态、调度器、审计字段和兼容 API 不变。真实账号只做只读打开与浏览器 mock 写入验证，未在真实账号执行同意/拒绝/发帖等写操作。

### 已完成（最新构建，桌面 1440×1000 + 移动 390×844）

- **发送队列三态**：`/outbox` 真实数据页签为 `全部 21 / 发送中 0 / 已发送 21 / 发送失败 0`；内部 `pending/sending` 合并为发送中，`failed/blocked/expired/cancelled` 合并为发送失败，原因文本仍保留在状态下方。切换页签只做本地过滤，`/api/outbox` 请求增量为 0。消息时间线待发气泡同步显示「发送中」。自动化映射测试覆盖全部 7 个内部状态。
- **移除策略/适应期界面**：概览与风控中心不再出现「新号适应期」或底部适应期/拦截/过期/失败小字；风控页保留 4 指标 + 4 可配置/4 内置保护 + 风控事件/会话节奏；账号页与添加账号弹窗不再出现「跳过养号期」「发送策略/稳健/均衡」，账号接入时间在缺少 `warmupStartedAt` 时回退 `createdAt`。旧样式已清理。
- **朋友圈精简**：社交标签页为 `新的朋友 / 联系人 / 朋友圈 / 群组`；朋友圈页不再出现「有新动态」、`全部动态 | 置顶` 切换、好友相册下拉、置顶标签/置顶按钮；真实首屏 12 条正常，旧筛选控件数与置顶按钮数均为 0。
- **联系人查看好友朋友圈**：联系人详情操作区新增「朋友圈」按钮；用真实只读数据选中一位有动态的好友后点击，模板/标签切到朋友圈并显示「{好友} 的朋友圈 + 查看全部」范围条，`/api/moments` 请求携带 `author=`，只展示该作者动态（实测 10 条且作者一致）；点击「查看全部」清除范围条、恢复全部动态（12 条）且后续请求不再携带 author。移动端长昵称范围条已截断省略，390px 下无横向溢出（修复前实测把布局撑到 420px）。
- **新的朋友三态与 mock 全状态验证**：CDP 拦截列表接口返回 pending/waiting/sent/accepted/contact/rejected/ignored/canceled/expired/未知关闭等 10 条夹具，页面仅渲染 `申请中(3) / 已添加(2) / 已拒绝(5)`；顶部显示「3 条申请中」，「仅申请中」本地筛选后为 3 条且均为申请中，不再发送 `actionable=1` 请求。页面无「待处理/等待通过/已通过/已忽略/已取消/已过期/已发送/已是好友/已处理/好友申请」旧文案；该 mock 只拦截 GET，未写真实数据。
- 当时最终构建线上资源：`index-BQotPwfp.js` / `index-BbGCnrA_.css`；桌面/移动验收 JS 异常与控制台错误均为 0。

### 自动化与构建

- 服务端测试 **116/116**（新增发送队列三态与好友申请三态映射回归）；
- CLI **13/13**，原生 sidecar **28/28**；
- `npm run typecheck`、`npm run build` 通过；
- 真实账号未执行任何设置/发送/好友操作；本轮 mock 仅用于 GET 列表展示验证，未写库。


## 7. 2026-12-27 社交拆分为四个独立页面并改为二级菜单

**范围**：仅调整前端信息架构与路由，社交业务 API、数据和状态规则不变。真实账号只做只读页面打开、联系人跳转与内部朋友圈查看，无写操作。

### 已完成（桌面 1440×1000 + 移动 390×844）

- **侧栏结构**：移除顶层「社交」直达项，主菜单为 `概览 / 消息 / 发送队列`；「社交」改为和「设置」一致的可折叠二级菜单，展开后为 `新的朋友 / 联系人 / 朋友圈 / 群组`。
- **四个独立页面**：路由为 `/social/requests`、`/social/contacts`、`/social/moments`、`/social/groups`；顶栏面包屑分别为 `社交 / 新的朋友`、`社交 / 联系人`、`社交 / 朋友圈`、`社交 / 群组`，侧栏对应子项和父项高亮。旧 `/social` 自动重定向到 `/social/requests`。
- **移除页内标签栏**：旧 `.wb-social-head / .wb-social-tabs / .wb-social-tab / .wb-social-account` 结构与样式已删除；桌面遍历四页面均检测不到旧标签栏且无横向溢出，内容直接从各自工具栏开始。
- **好友朋友圈跳转保持**：联系人详情「朋友圈」按钮导航到 `/social/moments?author=<wxid>`；桌面实测带状态跳转与直接刷新带 `author` 的 URL 都保留范围条、好友备注名与仅该作者的动态（当前第一页 12 条且作者全部一致）；点「查看全部」去掉查询参数、清除范围条并回到全部动态（12 条）。侧栏朋友圈子项保持高亮，父菜单保持展开。
- **移动端**：390×844 直接打开 `/social/moments` 时社交二级菜单自动展开，4 个子项均为 25px 宽图标入口、位于 78px 侧栏内且当前项高亮；点击联系人子项切换页面正常；旧标签栏不存在，文档无横向溢出、无 JS 异常/控制台错误。
- **构建资源**：`index-BHmGFh-4.js` / `index-ClgHv34n.css`；`npm run typecheck`、`npm run build` 通过。

### 文档与测试

- README/架构文档同步为「社交二级菜单下四个独立页面」，并记录 `/social` 重定向；侧栏旧标签栏样式清理。
- 服务端/CLI/sidecar 自动化均与上一节同一代码基线（116/13/28）；本改动为前端路由与样式，不涉及服务端逻辑。


## 8. 2026-12-27 UI 主题换色、去二级菜单竖线与动效升级

### 已完成（桌面 1440×1000 + 移动 390×844）

- **整体主题换色**：由旧松绿/米白改为深墨靛蓝侧栏（`#0b1020 → #11182b`）+ 冷白画布（`#f4f5fb`）+ 靛蓝主色（`#4f46e5`）；同步更新 Ant Design theme token、CSS 变量、按钮/输入聚焦/分段/表格 hover、内联文字色、图表收发柱色、头像色板、侧栏 Logo 与 favicon。旧主题绿色除成功/在线语义色外已全部清除。
- **二级菜单竖线移除**：`.wb-nav-sub` 的 `border-left` 置 0、`padding-left` 置 0；导航项与子项不再使用左侧伪元素竖条，改为圆角胶囊高亮。浏览器实测 `borderLeftWidth=0px`；移动端子项宽 58px、全部位于 78px 侧栏内（修复前为 25px 且带竖线），无横向溢出。
- **动效升级**：路由内容增加 `wb-route-enter`（0.32s 缓动上浮淡入），二级菜单展开/收起使用 `wb-submenu-in` + 子项 stagger（0.035s 间隔）；导航 hover/active、按钮 hover 上浮与按压、卡片 hover 阴影、表单控件/链接/滚动条均统一到 `cubic-bezier(0.22, 1, 0.36, 1)` 与 140–320ms；AntD 配置 `motionDurationFast/Mid/Slow` 与缓动；增加 `prefers-reduced-motion` 降级。
- **回归检查**：消息、账号、Agent 设置、回复管理、风控、四个社交页面及移动端社交媒体页均正常加载、无横向溢出、无 JS 异常或控制台错误；路由过渡计算样式为 `wb-route-enter`。
- **构建结果**：`index-DaDYArMV.js` / `index-DihJB6OL.css`；服务端 116/116 测试、类型检查与生产构建通过。


## 9. 2026-12-27 发送详情、API Key/模型自定义、回复管理收紧与全站 beUI 组件化

### 已完成（桌面 1440×1000 + 移动 390×844）

- **发送队列查看详情**：内容列改为可点击触发器，悬停/键盘聚焦时文字由 `rgb(17,24,39)` 变为靛蓝 `rgb(79,70,229)` 并带淡紫底；点击打开「发送详情」模态框，展示完整原文（保留换行）、会话、状态、类型/来源、创建/发送/计划时间、尝试次数与最近错误，文件可下载、图片可预览。已实测点击模态框打开与关闭、无 JS 异常。
- **Agent 设置更多自定义**：新增模型 ID（可从隐藏式自动同步的模型目录选择，也可自定义）、思考强度（自动读取该模型可用档位并默认采用 OpenRouter `default_effort`）、最大输出 Token（0–32768，透传 `max_tokens`）、可用工具多选（全部启用/关闭，服务端工具白名单约束模型可见工具与实际执行），保留系统提示词、随机性、最大工具步数、历史条数。动态 provider 会在下一次 LLM 调用使用新 API/模型/思考强度，不需重启核心。
- **回复管理**：删除顶部「全局自动回复」卡片、状态查询与 Switch；页面顶部内边距收紧为 14px，表格标题距顶栏底部 16px，直接呈现「会话与群聊」与表格式会话控制。后端全局默认/会话覆盖 API 保持兼容，供旧测试与脚本使用。
- **API Key 设置页（设置 → API Key）**：支持新增/编辑多个 API（名称、Base URL、Key）、保存、测试连接（失败与成功有独立状态、延迟与上游错误信息）、设为当前、删除、环境变量备用配置展示。Key 输入不回显明文，接口仅返回形如 `sk-••••••3456` 的掩码，响应/页面文本不含原始 Key。保存后或打开已有 API 时自动拉取模型目录（10 分钟缓存）；点击「一键获取模型 ID」可手动刷新；OpenRouter `/models` 的 `reasoning.supported_efforts` / `default_effort` 随目录隐式解析，无需额外按钮，页面显示「已自动读取思考强度」与每个模型的思考档位标签。选中模型与思考强度后可「应用到 Agent」。默认 Base URL 为 `https://openrouter.ai/api/v1`，也兼容任意 OpenAI-compatible `/models` 服务。
- **beUI 二开组件层**：新增 `web/src/components/beui.tsx`，基于 beUI motion 交互语言与 Ant Design 内核二次封装 `BeButton`（悬停上浮/按压缩放）、`BeInput`、`BePasswordInput`、`BeTextArea`、`BeAutoComplete`、`BeSelect`、`BeSwitch`、`BeSegmented`、`BeCheckbox`、`BeTag`、`BeTooltip`、`BeModal`、`BeDrawer`、`BePopconfirm`、`BeAlert`、`BeBadge`、`BeStack`、`BeRow`、`BePanel`、`BeText`、`BeTitle`、`BeLink` 等。全站页面与聊天输入框的按钮、输入框、下拉、弹窗、提示等控件均已改用该层；浏览器源码检查无页面级原生 `<button>/<input>/<select>/<textarea>`（`BeRangeInput`/`BeFileInput` 作为组件库内部实现封装）。另修复模型目录、工具选择、API 配置卡片、移动端布局，无横向溢出。

### 验证

- 服务端测试新增 `server/test/agent-api-keys.test.ts`：覆盖多 API 创建/脱敏/编辑保留 Key、连接测试成功与失败、模型与 OpenRouter 思考强度解析、缓存读取、Agent 新字段与非法值校验、保存 API 动态覆盖 provider、`max_tokens`/`reasoning.effort` 请求体和工具白名单实际过滤、删除后回退环境变量。全套 **117/117 通过**。
- 隔离 E2E（临时核心 + 模拟 OpenRouter 上游）：真实浏览器依次验证错误 Key 测试失败 → 正确 Key 测试成功 → 保存后无需点击即自动出现 2 个模型及各自思考档位 → 选中模型自动启用思考强度（默认 medium）→ 应用到 Agent → Agent 设置页自动回显模型、档位与 `high / medium / low`；进入 Agent 设置未重复拉取模型（缓存时间戳不变），页面文本不含原始 Key，控制台/异常为空。
- 桌面回归 12 个路由：概览、消息、社交四项、账号（含添加账号弹窗）、API Key、Agent 设置、回复管理、发送队列（含详情弹窗）、风控均加载正常、无横向溢出、无控制台错误/JS 异常。
- 移动端 390×844 复验 API Key、回复管理、Agent 设置、发送队列均无横向溢出；独立移动端截图确认二级菜单无竖线、卡片/按钮可读。
- 最终构建资源：`index-D8oipnCo.js` / `index-Bf0E_lNA.css`；`npm run typecheck`、`npm run build`、`npm test` 均通过。


## 10. 2026-12-27 发送详情按默认消息格式展示富内容

### 改动

- 新增 `web/src/components/OutboxRichContent.tsx`，发送队列详情不再显示纯文本原文，而是复用消息页的默认消息视觉：
  - **文本 / emoji**：与默认消息相同的淡紫气泡（`#cfd1f3` / `#12153b`）与 `WeChatEmojiText` 替换；`[微笑]`→😊、`[强]`→👍，Unicode emoji（如 🥵）原样显示，多行与长文本自动换行。
  - **图片**：内联展示 `GET /api/outbox/:id/media` 的实际图片，支持点击查看大图；小尺寸测试图在详情内至少 96px（移动端 84px）可见；有自定义说明时在图片下方以 caption 展示，`[图片] 文件名` 占位不再重复输出。不可预览或加载失败显示 `[图片] 文件名` 回退。
  - **表情包**：通过 outbox `meta.sticker.id` 调用 `GET /api/stickers/:id/preview?accountId=` 内联展示表情包；加载失败先尝试视频表情，再回退 `[表情]`。
  - **视频**：复用消息页 `VideoPlayer`，读取 `GET /api/outbox/:id/media`（新增 HTTP Range 支持），保留播放、静音、全屏、进度条能力；加载失败回退 `[视频] 点击打开`。
  - **语音**：内联音频播放器（`GET /api/outbox/:id/media`，新增音频 MIME 与 Range 支持），显示文件名并支持浏览器可解码的 wav/mp3/m4a/ogg；silk/amr 等浏览器不支持的格式仍显示播放器与文件名，无法解码时由浏览器降级。
  - **文件**：复用消息文件卡（文件图标、文件名、大小、点击下载），下载走 `GET /api/outbox/:id/file`；保留自定义说明。
- 详情元信息删除「创建时间」「尝试次数」与底部「查看图片预览」按钮/重复下载行；保留会话、状态、类型/来源、发送时间、计划发送时间（待发送时）与最近错误。
- 服务端 `GET /api/outbox/:id/media` 从仅图片扩展为图片/视频/语音白名单；`resolveSendableMedia` 仍强制校验目录、扩展名、内容签名与大小上限；文件附件不通过 `/media` 暴露，文本/表情记录仍返回 404，未认证仍 401。

### 验证

- 新增 `server/test/outbox-media.test.ts`：视频完整响应 + `Range: bytes=0-4` 206/Content-Range/Length + 越界 416；语音 MIME 与后缀 Range；文件/文本 `/media` 404、未认证 401。服务端全套 **118/118 通过**。
- 真实线上数据桌面验收（1440×1000）：文本链接气泡；图片「wx-bridge v8 图片预览测试」自然像素 1×1、详情实际渲染 96×96 且加载成功并显示 caption；`[图片]` 无 caption 图片；表情包预览 200 image/png 内联渲染（180×44）；文件卡显示文件名/大小/说明且链接带 `download`。五类详情模态框均不含「创建时间」「尝试次数」「查看图片预览」，无控制台错误/异常。
- 隔离夹具浏览器验收：文本 `[微笑][强] 🥵` 渲染为 `😊👍 🥵` 且 `.wb-wechat-emoji` 两个；WAV 语音 `audio.readyState=4, duration=0.5, content-type=audio/wav`；视频 `video.readyState=4, duration=1.25, 64×64, content-type=video/mp4`，`Range: bytes=0-99` 返回 206/100 字节，自定义播放器正常显示。
- 移动端 390×844：详情模态框宽 374px、图片 84×84、无横向溢出，详情元信息精简后正常显示。
- 最终线上资源：`index-_QwYBoDj.js` / `index-gAkJJTt5.css`。


## 11. 2026-12-27 API Key 页面精简与内置订阅预设

### 改动

- **删除左侧「模型服务」整块区域**：移除已保存 API 列表、环境变量备用配置卡与底部说明小字；API Key 页面改为单栏精简布局（当时为居中白卡；同日后续按全局规则进一步改为全幅无页内标题、无卡片载体，见第 12 节），不再有左右分栏。
- **精简页面文案**：删除页面副标题、字段提示、模型名称/上下文长度标签、模型数量统计、模型支持档位重复说明等小字；只保留标题、字段标签、必要标签与空状态一行提示。浏览器实测页面中小于 12px 的文本节点为 0，无「模型服务 / 环境变量备用配置 / 还没有保存 API Key / API Key 仅保存在本机…」等旧文案。
- **内置订阅预设**（点击即预填名称与 Base URL，Key 始终空白由用户填写）：
  - OpenCode Go — `https://opencode.ai/zen/go/v1`（默认预设；服务端按 `presetId=opencode-go` 自动附带 `User-Agent: opencode/1.18.29`、`x-opencode-client/session/request` 请求头，测试连接、模型目录与模型调用均生效）；
  - 阿里云 Token Plan — `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`（官方文档 Token Plan 专用 Base URL，需用 `sk-sp-` 专用 Key）；
  - 阿里云 Coding Plan — `https://coding.dashscope.aliyuncs.com/v1`；
  - 智谱 GLM Coding Plan — `https://open.bigmodel.cn/api/coding/paas/v4`（OpenAI Chat Completions 兼容端点）；
  - OpenRouter — `https://openrouter.ai/api/v1`；
  - 自定义 — 清空地址，由用户填写任意 OpenAI-compatible Base URL。
- **保存配置仍可管理**：顶部「已保存 API（N）」下拉切换、右上「新增」按钮；编辑已有配置时保留「设为当前」和删除图标按钮。保存后仍自动获取模型与思考强度（10 分钟缓存），模型列表每行只显示模型 ID 与「思考 low / high / max」档位标签。
- **OpenCode Go 模型元数据解析**：`api-catalog` 同时兼容 OpenRouter `reasoning.supported_efforts` 与 OpenCode `capabilities.reasoning.effort` / `limit.context`；真实 Key 实测连接成功、返回 42 个模型，`deepseek-v4.1-flash` 解析出思考档位 `low / high / max`、默认 `high`、上下文 1000000。

### 验证

- 服务端测试扩展 `agent-api-keys.test.ts`（OpenCode 能力解析、默认档位、预设请求头、`presetId` 持久化），全套 **118/118 通过**。
- 真实 OpenCode Go Key 仅用于本机无输出探测（未写入仓库/文档/SQLite 测试数据）：`testApiConnection(..., 'opencode-go')` 返回 HTTP 200；模型目录 42 个，样本 `deepseek-v4.1-flash` → `reasoning=true, efforts=['low','high','max'], default='high', contextLength=1000000`。
- 浏览器桌面 1440×1000：单栏精简布局（4.0 已改为全幅细线分区）；无左侧模型服务/环境变量备用区；6 个订阅预设点击预填名称与 Base URL 全部正确；输入 Key 后保存/测试连接启用，未保存时「获取模型 ID」保持禁用；无横向溢出、无控制台/JS 异常。移动端 390×844：卡片宽 284px，预设自动换行，无横向溢出。
- 隔离 E2E（新版页面）：自定义预设填入隔离上游 → 错误 Key 连接失败 → 正确 Key 连接成功 → 保存后顶部出现「E2E OpenRouter · 当前」下拉并自动获取 2 个模型与档位 → `openrouter/e2e-reasoner` 显示「思考 high / medium / low」→ 选中后思考强度自动为 medium → 应用到 Agent → Agent 设置回显同一模型/档位；页面无明文 Key、无左侧面板、无异常。
- 最终线上资源：`index-C6E51r1p.js` / `index-CHXa7O93.css`。


## 12. 2026-12-27 全站右侧画布对齐消息页：无页内标题、无卡片载体

- **背景**：API Key 页面 3.0 重新出现了右侧页内大标题「API Key 配置」与两张白底圆角卡片，违反此前已确定的「右侧不要 title、不要卡片作为载体，像消息页一样全幅画布」规则。本次收回并统一对齐消息页。
- **API Key 页面 4.0**：
  - 删除页内 `<title>` / `API Key 配置` 大标题及卡片头「添加 API / 编辑 API」「模型与思考强度」；页面不再渲染任何 `.wb-be-title`。
  - 删除两张白底圆角阴影卡片载体：分区背景透明、无边框（仅保留横向 1px 分隔线）、无圆角、无阴影；内容全幅铺满右侧画布（1440 宽度下分区宽 1212px、x=228，与消息页同宽起止）。
  - 「已保存 API」下拉与「新增」按钮通过 `PageActions` 移入顶栏操作区，右侧画布首行直接是订阅预设与表单，不再有页面标题。
  - 表单/预设/模型选择/模型列表逻辑保持不变；内容区内限制 1000px 防止宽屏输入框过长，仍位于全幅透明分区内。
- **全站检查**：消息页（基准）、概览、发送队列、社交四页、账号、Agent 设置、回复管理、风控、API Key 均为无页内页面标题的全幅画布；账号/概览/风控/回复管理/发送队列/API Key 的载体均已改为透明背景 + 细线分区，不再有外层白卡；朋友圈卡片为内容项而非页面载体。
- **验收**：桌面 1440×1000 与移动 390×844 截图实测 API Key 页分区透明、圆角 0、阴影 none，右侧内容区无任何 h1/标题组件；移动端无横向溢出、顶栏新增按钮正常换行；控制台无错误/JS 异常。类型检查通过，服务端 118/118 测试通过。
- **线上资源**：`index-DAUjv1wm.js` / `index-s7mmyvI1.css`。


## 13. 2026-12-27 发送队列富内容、Agent 精简、hover 仅变色与会话标签对齐

- **发送队列内容列按默认格式展示**：`OutboxListContent` 统一渲染，文本经微信 emoji 渲染；图片显示 44px 缩略图；表情显示原始比例缩略图（实测 258×30 表情以 200×23 展示，不再压成细线）；文件显示文件图标 + 真实文件名 + 下载链接；视频/语音显示对应媒体图标；有自定义说明时显示说明。实测线上 23 条发送记录：16 文本、5 图片、1 表情、1 文件，内容列 `[图片]` / `[表情]` / `[文件]` / `[视频]` / `[语音]` 等占位文本 **0 条**；点击缩略图/内容打开详情模态框（表情、图片类型识别正确）；移动端 390×844 无横向溢出（`scrollWidth=390`）。
- **Agent 设置移除模型与服务**：删除「模型与服务」整块（模型 ID、思考强度、API 地址、模型目录联动）、「API Key 配置」入口及摘要中的模型/思考/输出标签和模型查询；Agent 设置现在仅保留提示词、运行参数（随机性、最大工具调用步数、历史消息条数、最大输出 Token）和可用工具。`PUT /api/agent/settings` 仍为部分更新，省略模型字段不会覆盖 API Key 页应用的模型与思考强度。实测页面无「模型与服务 / 模型 ID / 思考强度 / API Key 配置 / 环境变量模型」文案，且无横向溢出。
- **hover 统一为只变色**：
  - `BeButton` 不再默认附带 `y: -1` 悬浮位移或按压缩放；全局按钮去掉 hover/active 的 transform 与主按钮 hover 上移、阴影跳变。
  - 发送队列内容触发器 hover 只改文字颜色：前后 `transform=none`、`border=0px`、`box-shadow=none`、背景透明，BoundingRect 完全一致（x=253, y=197.625, w=350.953, h=27.203）。
  - 消息页会话项 hover 仅背景变色：前后 rect 一致（x=236, y=116, w=275, h=60），`border=0px`、`transform=none`、`box-shadow=none`。
  - 菜单栏项/分组按钮 hover 仅背景与文字颜色变化，`transform=none`、rect 不变；覆盖 Ant Design 动态 hover 边框，菜单分组 hover 保持深色栏配色。
- **回复管理会话类型标签左对齐**：`.wb-reply-conversation-info` 改为纵向左对齐，名称与群聊/私聊标签左边缘一致；实测 12 个会话的 name/tag 左边缘差均为 0px。
- **验证与资源**：类型检查通过，服务端测试 **118/118** 通过；桌面 1440×1000 与移动 390×844 截图、悬停前后样式/位置对比与点击详情验证无 JS/控制台异常。当前线上前端资源：`index-DwcmiQ5w.js` / `index-DbdgpWoi.css`。


## 14. 2026-12-27 概览媒体标签、风控简化、移除内容拦截与全部工具描述优化

- **概览最近消息**：非文本消息不再显示原始占位内容（如 `[图片] cli_...png`），按消息格式只显示标签：`[图片]`、`[视频]`、`[表情]`、`[语音]`、`[文件]`，聊天记录/链接/系统消息/其他分别显示 `[聊天记录]` / `[链接]` / `[系统消息]` / `[消息]`；文本消息保持摘要。用 CDP 响应拦截注入 6 条夹具（image/video/sticker/voice/file/text）验收，列表渲染为 `[图片]` / `[视频]` / `[表情]` / `[语音]` / `[文件]` / `普通文字消息`，无控制台/JS 异常。
- **风控中心与保护设置简化**：
  - 删除「重复内容拦截」「群发与链接拦截」的可配置 UI、`duplicateGuard` / `broadcastGuard` 字段与校验、`OutboxService` 中重复内容/跨会话群发/链接扩散/媒体哈希拦截、`content-guard.ts` 及其测试；`GovernorLimits.content` 仅保留 `maxChars`。同一文案与同一媒体可再次入队或发往多个会话，入队不再返回 429 `duplicate_content` / `broadcast_pattern` / `link_broadcast_pattern`；幂等键、账号暂停/停用、内容长度、媒体路径/魔数/大小校验仍生效。项目当前不存在独立的「5 分钟内最多 N 条」规则，本轮也未向工具描述引入任何短窗口配额文案。
  - 保护设置仅保留夜间免打扰与群聊回复需 @；内置规则只展示「逐条发送」「会话冷却」「风控暂停」3 条。风控中心实际抓取 `rows` 为 5 条（2 可配置 + 3 内置），页面文本不含「重复内容拦截 / 群发与链接拦截 / 回复优先不补发 / 5 个会话 / 10 分钟」；保护设置抽屉仅 2 个开关、无数字输入框。
  - 概览「发送保护」移除「24 小时拦截」指标，保留待发送队列、下一发送窗口、连续风控 3 项；桌面三列平铺、无横向溢出。真实账号 protections 只读获取为 `keys=[quietHours, requireMention]`，与 defaults 一致；验收未改动真实保护设置（当前为夜间免打扰关闭、群聊需 @ 关闭）。
  - 测试调整：删除内容守卫测试文件；保护设置、桥接 E2E、媒体、表情包、OneBot、返工回归旧拦截断言改为校验同内容/同媒体正常入队或使用可回滚的超长尾段。
- **优化全部 tools（33 个）**：
  - 重写 `dsh-tools.ts` 8 个与 `wx-tools.ts` 25 个工具及其 75 处参数说明：统一为简短英文用途描述，去掉 `SendGovernor` / `outbox` / `wx-bridge` / `sidecar` / `opaque` / `outcomeUnknown` 等内部术语和冗长规则；默认顶层描述最长 439 字符（`wx_moments`），不少于 59 字符。
  - 7 个发送工具（`wx_send_message` / `wx_send_image` / `wx_send_file` / `wx_send_voice` / `wx_send_video` / `wx_send_sticker` / `wx_reply_message`）统一以 `Queue` 开头，明确“只负责入队、系统自动排队投递、不要重复调用”；工具描述不写短窗口配额数字。
  - 默认系统提示同步精简为 5 条：自动回复当前会话、主动外发仅入队不重发、群聊遵守 @、不泄露/不编造、只操作工作目录文件；不再把所有工具清单塞进系统提示，交由工具 description 自解释。
  - 新增 `server/test/agent-tool-descriptions.test.ts`，校验 33 个工具名称齐全、顶层/参数描述非空且长度受限、无内部术语、无短窗口配额文案、发送工具以 Queue 开头。`/api/agent/tools` 当前返回 32 个已启用工具（bash 默认关闭），jargon 检查 0，maxDesc 439。
- **最终验证与资源**：类型检查通过；服务端 **117/117** 测试通过（删除 1 个内容守卫测试、扩展/重写旧断言并新增工具描述测试）。前端构建资源：`index-DkYteR7B.js` / `index-DCJfLoLm.css`。


## 15. 2026-12-27 启动命令对齐 AGENTS.md 与 CLI/核心服务端部署说明

- README 中英文版快速开始改为与 `AGENTS.md` 一致的标准命令：`npm install`、`npm run dev`、`npm run build`、`npm start`、`npm run demo`、`npm test`、`npm run typecheck`；明确 `npm start` 是核心 + 控制台的标准生产启动命令，默认 `127.0.0.1:8787`，`web/dist` 由核心托管。
- 将 CLI 与核心定位为服务端部署：在无桌面 Linux / macOS 服务器上通过 SSH 使用，不依赖本机浏览器或桌面 GUI。CLI 全栈（`npm run cli -- login/up`）在服务器本机编排原生 daemon、sidecar 与同一份 `server/dist` 核心，默认核心端口 `8789`、XDG 数据目录；与独立 `npm start`（`:8787`、`./data`）二选一，不并行、不共用数据目录。
- 补充服务器无桌面扫码步骤：登录页仅监听 `127.0.0.1:18992`，通过 `ssh -N -L 18992:127.0.0.1:18992 user@server` 转发到本地浏览器，或复制服务器 `~/.local/state/wx-bridge/login/qr.png`；不暴露 `18990/18991/18992` 到公网，核心只经 HTTPS 反向代理对外。
- 同步更新 `AGENTS.md`（加入服务器 CLI 命令、服务端开发与网络边界约束）、`cli/README.md`（服务器部署、无桌面扫码、更新测试基线为 117/13/28）与 `docs/deployment.md`（第 5 节服务器 CLI 管理、端口差异与扫码说明）。
- 验证：README 中英文相对链接检查均无缺失，`git diff --check` 通过；本轮只改文档与开发约束，无运行时代码变更，沿用最近一次 117/117 服务端、13/13 CLI、28/28 sidecar 测试结果。


## 16. 2026-12-27 CLI / 核心服务端化补强：标准环境变量、状态 JSON、doctor 与日志轮转

- **标准服务端环境变量接入 CLI**：`loadConfig` 支持 `WX_BRIDGE_HOST`（监听地址）、`WX_BRIDGE_PORT`、`WX_BRIDGE_DATA_DIR`（相对仓库根解析）与 `WX_BRIDGE_ADMIN_TOKEN`（≥16 字符）；`WX_BRIDGE_CORE_PORT` 仍为优先级更高的 CLI 专用覆盖。环境覆盖只作用于内存配置，不写回 `config.json`，令牌不会落盘；`adminApi` 与核心启动统一经 `adminTokenFor` 取得令牌。监听 `0.0.0.0` 时 CLI 客户端仍访问 `127.0.0.1`。
- **`wx-bridge status --json`**：新增监控友好的结构化状态（`ok`、`core`、`native`、`sidecar`、`account`、`onebot`、`agent`）；原有人类可读输出与退出码保持不变。
- **`wx-bridge doctor [--json]`**：上线前/排障自检，覆盖 Node ≥24、平台、`server/dist`、`web/dist`、原生 `wx` 可执行文件、sidecar 脚本、Python 运行时、配置/数据/状态/核心/原生内核/日志目录及可写/700 权限、密钥文件 600、管理令牌来源、默认 Web 密码风险、回环/非回环绑定、核心/daemon/sidecar 端口健康或可用性、登录页端口、核心管理 API 鉴权。只有 fail 项使退出码为 1，warn 不阻断。
- **日志轮转**：`spawnDetached` 每次启动前按 10 MiB 阈值轮转 `native-core.log` / `sidecar.log` / `core.log`，保留 `.1/.2/.3` 三份备份，避免服务器长期运行单文件日志无限增长。
- **文档/约束同步**：`cli/README.md` 增补服务器命令、标准环境变量、doctor/status JSON、日志轮转与 systemd 示例；`docs/deployment.md` 增补 doctor、JSON 状态、环境变量覆盖、CLI 全栈 systemd `Type=oneshot` + `RemainAfterExit` 示例；README/AGENTS 加入 doctor 命令。
- **验证**：CLI 新增 4 项测试（环境变量覆盖与不落盘、`status --json`、`doctor --json`、日志轮转），共 **17/17** 通过；真实运行环境只读执行 `doctor` 得到 19 通过 / 3 警告 / 0 失败，`status --json` 在服务停止时输出合法 JSON 并按约定返回 1。服务端测试 **117/117**、sidecar **28/28** 沿用最近一次通过结果；无真实凭据写入文件或输出。


## 17. 2026-12-27 持续一小时迭代（服务端化第二阶段）：远程管理、启动回滚、实例锁与自愈守护

- **配置与服务端稳健性**：`loadConfig` 对旧版/缺失字段配置自动补全（端口 1–65535 校验，损坏配置报错）；`saveConfig`/私有令牌改为同目录临时文件 + rename 原子写入，不把 `core.remote` 或环境令牌写入配置。CLI 命令 `login/up/down/serve` 使用 `<stateDir>/run/cli.lock`（O_EXCL，600）互斥，死进程遗留锁自动清理；新增配置字段补全与命令锁测试。
- **启动清理与事务回滚**：`ensureAgent/ensureSidecar/ensureCore` 启动等待失败会停止本次新拉起的进程；复用已有核心时先检查 `/readyz`，已存活但数据库/调度器未就绪会明确失败；`up/login/serve` 在任一后续步骤失败时通过 `rollbackStarted` 逆序停止本次新启动的服务，不影响此前已经在运行的实例；复用已有核心时先验证管理 API 鉴权，令牌不匹配明确报错而非继续。
- **远程核心模式（远程 CLI 管理）**：`WX_BRIDGE_CORE_URL`（仅 http/https，不允许凭证/查询串/hash）+ `WX_BRIDGE_ADMIN_TOKEN`。远程模式下 `status [--json]`、`doctor [--json]`、`send`（文本；媒体经 `POST /api/media` Base64 上传返回 `mediaPath` 后入队）、`messages`、`users`、`rules`、`agent`、`onebot` 可用；`login/serve/up/down/db/chats/logs/systemd` 被明确拒绝。远程模式强制环境令牌，绝不读取或发送本地 `admin.token`；HTTP 客户端默认拒绝 3xx 重定向避免令牌外泄。`doctor` 本地分支增加 `/readyz` 就绪检查（数据库+调度器），远程分支检查 URL/TLS/环境令牌/`/healthz`/`/readyz`/管理鉴权/账号/Agent（不读取本地服务状态）。
- **systemd 单元生成**：`wx-bridge systemd` 输出 `Type=oneshot`（默认，`up`/`down`）或 `--mode serve`（`Type=simple` + `Restart=on-failure`），支持 `--name/--user/--node/--env-file/--output/--force/--json`；只写指定输出路径，不直接操作系统目录。
- **前台自愈守护 `wx-bridge serve`**：要求登录态在线后启动三层服务；`StackSupervisor` 每 `--interval`/`WX_BRIDGE_SUPERVISE_INTERVAL_MS`（200–600000ms，默认 5000）探测原生 daemon/sidecar/核心，仅对失活层先清理再重启，单层失败下轮重试，SIGINT/SIGTERM 优雅停止全部服务并释放命令锁。
- **长期运行日志轮转修正**：`serve` 运行期间子进程持有 O_APPEND 日志 fd，不能 rename 当前文件；新增 `rotateActiveLogFile` 使用 copytruncate（复制 `.1` 后原地截断），由 `StackSupervisor` 每次巡检调用，避免 `.1` 继续膨胀；启动前仍使用 rename 轮转 `spawnDetached` 日志。新增 CLI 测试覆盖活动日志轮转与权限 600。
- **核心就绪探针 `/readyz`**：新增匿名只读就绪端点，与 `/healthz` 存活探针分离；Dockerfile `HEALTHCHECK` 与 `status --json` 的 `core.ready`/`core.checks` 均已接入（旧核心无端点时 `ready=null` 不误判），`doctor` 本地/远程分支亦检查该探针；仅当 `SELECT 1` 数据库可查且发送调度器 `started` 时返回 200，否则 503；响应仅 `{ok, ready, name, version, uptimeSec, checks:{database, scheduler}}`，不含账号、令牌或队列。调度器新增 `started` getter。
- **核心实例锁与优雅退出**：`server/src/instance-lock.ts` 在 `<dataDir>/wx-bridge.lock` 用 O_EXCL + PID 写入保证同一数据目录只允许一个核心进程，死进程遗留锁自动清理；启动/构建失败释放锁；SIGINT/SIGTERM 关闭 app 后释放锁，15s 超时强制退出；`doctor` 本地分支报告核心实例锁状态（活跃/陈旧/未持有），远程分支不检查本地锁。
- **验证（已执行）**：
  - `npm run test:cli`：**32/32** 通过（新增配置补全、systemd 生成/模式、命令锁、启动回滚、远程核心、重定向拒绝、serve/supervisor、远程 URL 安全校验、已有核心令牌不匹配测试）。saveConfig 仅屏蔽确实被环境变量覆盖的字段，保留运行时合法修改（如切换测试核心 URL）。
  - `npm test`：**119/119** 通过（新增核心实例锁测试与 `/readyz` 就绪测试，覆盖调度器未启动与数据库关闭降级）；`npm run typecheck` 通过。
  - 隔离真实核心冒烟（端口 18777、独立临时数据目录、`WX_BRIDGE_ADMIN_TOKEN` 临时值）：`/healthz` 返回 `{ok:true,name:"wx-bridge",version:"0.1.0"}`；第二核心同数据目录启动退出码 1，报“另一个 wx-bridge 核心已在使用该数据目录”；锁文件权限 600；SIGTERM 后核心退出且锁文件删除。`/readyz` 在生产调度器运行时返回 200（`checks.database=true`、`checks.scheduler=true`），测试中未启动调度器时为 503。
  - 镜像冒烟：`docker build -t wxbridge-smoke:local .` 成功；隔离容器（临时名称、端口 18782→8787、临时管理令牌）启动后 `/readyz` 返回 200（database=true、scheduler=true），Docker `HEALTHCHECK` 状态达到 `healthy`；容器与镜像已清理。
  - 远程 `status --json` 对接隔离真实核心（端口 18783）：`core.ok=true`、`core.ready=true`、`checks={database:true,scheduler:true}`、`auth.ok=true`、`accounts=[]`，因无在线账号按约定返回 1。
  - systemd 单元仅通过生成器测试与 CLI `--json` 断言，未在真实 Linux systemd 宿主上 `systemctl enable --now`（环境为 macOS）；Docker 健康检查冒烟已实际执行。
  - 远程 CLI 对接隔离真实核心（端口 18778）：`doctor --json` 返回 `mode=remote`、`ok=true`、且加入 `/readyz` 后为 8 通过 1 警告 0 失败（警告为尚无微信账号）；`status --json` 返回 `core.ok=true`、`auth.ok=true`、`accounts=[]` 并按约定退出 1；无账号时 `send` 明确报错未入队；`systemd --output` 正确生成单元。未使用任何真实微信账号或凭据。


## 18. 2026-12-27 统一启动入口：以后只使用 `npm run dev`

- **问题原因**：仓库同时存在两套独立启动链路：根 `npm run dev` 启动独立 `server` 开发进程（`:8787`、仓库 `./data`、默认 mock）与 Vite（原先 `/api` 代理到 `8787`）；真实微信全栈则由 CLI 在 XDG 目录编排原生 daemon/sidecar/核心 `:8789`。登录信任与账号 SQLite 位于 CLI 的 XDG 数据，因此独立 `npm run dev` 看到的 `./data` 账号数为 0；登录态实际未被删除（原生 `registry.sqlite` 仍保留账号）。
- **统一改造**：根 `npm run dev` 改为 `scripts/dev.mjs` 唯一启动器：自动构建最新 `web + server` → 调用 CLI 登录流程（复用设备信任或弹出一次性扫码页）→ 启动原生 daemon `18990`、sidecar `18991`、核心 `8789` → 启动 Vite `127.0.0.1:5173`（`/api` 与 `/api/events` 代理到同一核心 `8789`）；Ctrl+C / SIGTERM 先停止 Vite 再按 `sidecar → 核心 → 原生 daemon` 清理全部服务。`npm start` 改为入口保护脚本（退出码 1 并提示使用 `npm run dev`），删除根 `dev:server` / `dev:web` 别名；Vite 代理目标改为环境变量 `WX_BRIDGE_DEV_API_TARGET`（由启动器设为当前核心 URL，默认 `http://127.0.0.1:8789`），并固定回环 `127.0.0.1:5173` + `strictPort`。
- **登录恢复竞态修复**：原生 daemon 启动后约 1 秒处于 `reconnecting` 并异步恢复 profile；`cmdLogin` 原先立即 `getAuthStatus` 并调用 `saved-device`，会因过早调用得到 `no_usable_saved_trust (exit 5)` 而误进入扫码。现先等待最多 6 秒自动恢复在线，再按需尝试 `saved-device`，最后才进入二维码登录；重新启动 `npm run dev` 已实测无需扫码。
- **文档同步**：`AGENTS.md`、中英文 README、`cli/README.md`、`docs/deployment.md`（重写）、`docs/agent.md`、`docs/onebot.md`、`docs/architecture.md` 相邻说明、`constitution/tech-stack.md`、`sidecars/native_core/README.md`、`.env.example` 统一为 `npm run dev` 唯一启动入口与 `:8789` 核心/XDG 数据目录；旧 `:8787`、`npm start`、CLI 登录/up 仅保留为废弃或说明性文字。
- **验证（实际执行）**：停止旧 `npm run dev` 进程组后运行新入口：自动构建 `web/dist` + `server/dist` 成功；原生 daemon `18990`、sidecar `18991`、核心 `8789`、Vite `5173` 均在回环监听；Vite `/api/accounts` 返回 200 且原有 sidecar 账号 `online/connected=true`；`/readyz` 200；`npm run cli -- status --json` 返回 `mode=local, ok=true, core.ready=true, account.online=true`；8787 无监听。SIGINT 测试后四层进程与端口全部退出，输出 sidecar/核心/原生 daemon 已停止。`npm start` 返回退出码 1 并提示只能 `npm run dev`。CLI 测试 **32/32**、服务端 **119/119**、sidecar **28/28**、`npm run typecheck` 与启动器自动构建通过；未输出真实 wxid/令牌。
