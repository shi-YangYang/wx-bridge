# wx-bridge CLI

`wx-bridge` 是 wx-bridge 的终端主入口，按**服务端部署**开发：在无桌面界面的 Linux / macOS 服务器上通过 SSH 完成扫码登录、保存登录态、启动原生协议栈、发消息、看消息、管理规则和查看日志。

核心服务（Fastify + SQLite，负责 outbox、SendGovernor、规则与消息存储）与 CLI 部署在同一台服务器上，默认不需要打开桌面浏览器。所有**外发**仍必须经过 outbox → Governor → sidecar → wx-bridge 原生内核协议。

```text
wx-bridge CLI（服务器）
  ├─ 管理 HTTP API ──▶ wx-bridge core (127.0.0.1:8789)  ← outbox / Governor / SQLite
  ├─ /health + /api/* ─▶ native_core_sidecar.py (127.0.0.1:18991)
  └─ wx CLI ─────────▶ wx-bridge 原生内核 `wx serve` (127.0.0.1:18990) ──▶ 微信
```

## 快速开始

环境要求：Node.js ≥ 24、Python 3.9+；如果没有安装 wx-bridge 原生内核，先运行仓库的安装/校验脚本。

```bash
npm install
npm run build
bash scripts/build-native-core.sh     # 已安装可跳过；固定 v4.15.0 并校验 SHA-256

# 首次登录（终端里会打印本机登录页 URL 与二维码图片路径）
npm run cli -- login

# 查看状态
npm run cli -- status
```

`npm run cli -- <命令>` 等价于 `node cli/bin/wx-bridge.mjs <命令>`；执行 `npm install` 后也可以使用 `npx wx-bridge <命令>`（workspace bin 链接）。

## 服务器部署

CLI 与核心同机运行在服务器上，默认只监听回环地址；不需要桌面 GUI 或本机浏览器。开发/生产也可使用仓库 AGENTS.md 中的标准命令 `npm install`、`npm run build`、`npm start` 单独启动核心与控制台（核心默认 `:8787`，数据目录默认 `./data`）。CLI 全栈会额外拉起原生 daemon 与 sidecar，默认核心端口为 `:8789`，数据与登录态保存在服务器上的 XDG 目录；两种入口不要同时启动或共用同一数据目录。

```bash
# 在服务器仓库根目录执行
npm install
npm run build
bash scripts/build-native-core.sh
npm run cli -- login    # 首次扫码，并拉起原生 daemon / sidecar / 核心
npm run cli -- status
npm run cli -- status --json   # 监控可解析的结构化状态
npm run cli -- doctor          # 服务器部署自检（运行时/构建/内核/权限/端口/鉴权）
npm run cli -- up       # 服务器重启后复用已保存设备信任
npm run cli -- down
```

**无桌面服务器扫码**：登录页仅监听 `127.0.0.1:18992`，不会直接暴露到公网。

```bash
# 本地终端建立 SSH 转发，然后在本地浏览器打开 http://127.0.0.1:18992
ssh -N -L 18992:127.0.0.1:18992 user@server

# 或直接把服务器生成的二维码图片复制到本地
scp user@server:~/.local/state/wx-bridge/login/qr.png ./
```

长期运行建议由 systemd 等进程管理器在服务器上执行 `npm run cli -- up`，停止时执行 `npm run cli -- down`。可直接生成与当前仓库/用户/Node 路径匹配的 systemd 单元：

```bash
npm run cli -- systemd --name wx-bridge --user wxbridge --output ./wx-bridge.service
# 可选：--node /usr/bin/node、--env-file /etc/wx-bridge/wx-bridge.env（权限 600）、--mode oneshot|serve、--force 覆盖已有输出
# 不传 --output 时把单元内容打印到 stdout；确认后安装到 /etc/systemd/system/ 并 enable --now
# 默认 oneshot 用 up/down；--mode serve 生成 Type=simple，ExecStart 为 wx-bridge serve 并 Restart=on-failure
```

`wx-bridge serve [--interval 5000]` 是前台自愈守护（也可用 `WX_BRIDGE_SUPERVISE_INTERVAL_MS`，范围 200–600000ms）：启动前要求微信已登录，持续探测原生 daemon / sidecar / 核心并对已打开日志做 copytruncate 轮转，仅对失活层先清理旧进程再重新拉起；单层重启失败只记录并在下一轮重试。收到 SIGINT/SIGTERM 时按 `sidecar → 核心 → 原生 daemon` 停止全部服务后退出。它持有 `cli.lock`，与 login/up/down 互斥。

`login/up/down` 在服务器上带互斥锁（`<stateDir>/run/cli.lock`，600），并发调用会被拒绝；异常退出遗留的死进程锁会自动清理。启动失败时，本次新拉起的 daemon / sidecar / 核心会按逆序回滚停止，不会留下半套服务（已在运行的服务不受影响）。CLI 写入配置、token 文件采用同目录临时文件 + rename 原子替换；核心自身也用 `<dataDir>/wx-bridge.lock` 防止同一数据目录被两个核心同时调度。核心管理端口需要远程访问时，只通过 HTTPS 反向代理暴露核心端口（CLI 全栈默认 `:8789`），不要暴露 `18990`（原生内核）、`18991`（sidecar）或 `18992`（登录页）。CLI 的 core / sidecar / native-core 日志在每次启动前按 10 MiB 阈值轮转，保留最近 3 份 `.1/.2/.3`；`wx-bridge serve` 长期运行时每次巡检还会用 copytruncate 方式轮转已打开的日志（不打断子进程文件描述符）。

**服务端标准环境变量**：CLI 启动核心时兼容 `WX_BRIDGE_HOST`、`WX_BRIDGE_PORT`、`WX_BRIDGE_DATA_DIR` 与 `WX_BRIDGE_ADMIN_TOKEN`（`WX_BRIDGE_CORE_PORT` 仍为 CLI 专用覆盖项且优先级更高）。这些覆盖只在本次进程内存生效，不会写回配置文件，令牌也不会落盘到 CLI 配置。读取旧版/部分配置时会自动补全缺失字段并校验端口，损坏的配置会直接报错而不是静默用错值。

**远程核心模式**：如果核心单独部署在服务器上，可在任意机器设置 `WX_BRIDGE_CORE_URL`（仅 `http(s)`，不允许 URL 内嵌凭证/查询串/hash）与 `WX_BRIDGE_ADMIN_TOKEN` 让 CLI 远程管理。远程模式不会读取或发送本地 `admin.token`，鉴权请求默认拒绝 3xx 重定向以防止令牌被转发。

```bash
WX_BRIDGE_CORE_URL='https://bridge.example.com' \
WX_BRIDGE_ADMIN_TOKEN='<server-admin-token>' \
  npm run cli -- status --json
```

- 远程可用：`status [--json]`、`doctor [--json]`、`send`（文本；媒体会经 `/api/media` Base64 上传后入队）、`messages`、`users`、`rules`、`agent`、`onebot`。
- 仅同机：`login`、`up`、`down`、`db`、`chats`、`logs`、`systemd`（远程调用会被明确拒绝）。
- 公网远程核心请使用 HTTPS；私有 CA 可通过 Node 标准环境变量 `NODE_EXTRA_CA_CERTS=/path/ca.pem` 指定。

### 登录与“保存”

`wx-bridge login` 的行为：

1. 需要时启动 wx-bridge 原生内核协议 daemon；
2. 先尝试用已保存的设备登录状态恢复（`saved-device`，不要求扫码）；
3. 如果没有可用登录态，则启动一次性登录页并打印 URL，调用 `wx auth login --strategy qr` 展示二维码：
   - 登录页只监听 `127.0.0.1`；在服务器上通过上面的 SSH 端口转发或复制二维码图片完成扫码，本次扫码期间可刷新/收藏书签；
   - 二维码 PNG 保存到配置的登录目录（默认 `~/.local/state/wx-bridge/login/qr.png`，自动刷新时生成 `qr-1.png` 等）；
   - 手机确认后，wx-bridge 原生内核会把设备信任与账号数据保存到 `~/.local/share/wx-bridge/native-core/data`；
4. 启动 sidecar 与核心服务（若尚未运行）；
5. 自动创建或更新 wx-bridge 的 sidecar 账号，等待上线。

之后直接运行：

```bash
npm run cli -- up      # 启动全部服务，复用已保存登录态，不重新扫码
npm run cli -- status
npm run cli -- down    # 停止由 CLI 启动的服务
```

已在本机验证：执行 `down` 后再次 `up` 约 2 秒内自动恢复微信在线，没有重新扫码。只有微信使设备登录失效、或显式传 `--force-qr` 时才需要再次扫码。

## 命令

| 命令 | 说明 |
| --- | --- |
| `wx-bridge login [--force-qr] [--timeout 900]` | 恢复或扫码登录，并确保 sidecar、核心、账号在线；`--force-qr` 强制重新扫码。 |
| `wx-bridge up` / `start` | 启动 wx-bridge 原生内核 daemon、sidecar、核心，并创建/更新 sidecar 账号（不重新扫码）。 |
| `wx-bridge status [--json]` | 检查核心（含 `/readyz` 的 `core.ready`/`core.checks` 数据库与调度器状态）、原生协议、sidecar 与微信账号的在线状态，并打印 OneBot v11 HTTP/WS 地址与 Agent 启用状态；`--json` 输出含 `mode`（local/remote）的结构化状态，全部正常退出码 0，核心未就绪返回 1。 |
| `wx-bridge doctor [--json]` | 服务器部署自检：Node 版本、构建产物、原生 `wx` 与 sidecar、Python、持久目录与密钥权限、核心实例锁、绑定地址、端口占用、核心管理鉴权与 `/readyz`；远程模式下检查远程 URL/TLS/令牌/核心健康与就绪/账号/Agent；只有失败项使退出码为 1，警告不阻断。 |
| `wx-bridge serve [--interval 5000]` | 前台自愈守护：启动并持续探测三层服务，异常退出自动重启单层；SIGINT/SIGTERM 优雅停止全部；要求已完成登录扫码。 |
| `wx-bridge systemd [选项]` | 生成 systemd 全栈服务单元（`--name`、`--user`、`--node`、`--env-file`、`--mode oneshot|serve`、`--output`、`--force`、`--json`），不直接写系统目录。 |
| `wx-bridge onebot [--show-token] [--json]` | 查看 OneBot v11 的 HTTP API、正向 WS 地址与 Access Token 文件；`--show-token` 或 `--json` 输出 token 明文。 |
| `wx-bridge agent [status\|tools] [--json]` | 查看服务端 Agent 启用状态、provider/model、工具列表。 |
| `wx-bridge agent chat <会话ID> <文本...> [--send] [--sender wxid] [--name 昵称] [--account ID] [--timeout 180] [--json]` | 同步运行一次 Agent；`--send` 将最终回复入队发送到该会话，`--json` 输出原始结果。 |
| `wx-bridge agent sessions [--account ID] [--limit 50] [--json]` | 查看 Agent 会话列表。 |
| `wx-bridge agent history <sessionId> [--limit 100] [--json]` | 查看会话消息与工具调用轨迹。 |
| `wx-bridge agent reset <sessionId>` | 删除 Agent 会话及其消息/运行记录。 |
| `wx-bridge agent run <runId>` | 查看单次 Agent 运行状态、outbox 与投递错误。 |
| `wx-bridge agent runs [--account ID] [--session ID] [--limit 30] [--json]` | 查看最近的 Agent 运行记录（状态、输入、答复、投递错误）。 |
| `wx-bridge down` / `stop` | 停止由 CLI 启动的 sidecar、核心、daemon（清理 pid 文件）。 |
| `wx-bridge send <会话ID> <文本...>` | 经 Bot API 入队，轮询 outbox 到终态并打印结果；支持 `--no-wait`、`--timeout <秒>`、`--idempotency-key <key>`。 |
| `wx-bridge send <会话ID> --image <路径> [--text 说明] [--no-wait]` | 把图片复制到核心私有媒体目录后以 `kind=image` 入队；支持 jpg/jpeg/png/gif/webp。 |
| `wx-bridge send <会话ID> --file <路径> [--text 说明] [--no-wait]` | 把文件复制到核心私有媒体目录后以 `kind=file` 入队；可执行/脚本扩展名会被拒绝。 |
| `wx-bridge send <会话ID> --voice <路径> [--text 说明] [--no-wait]` | 把语音复制到核心私有媒体目录后以 `kind=voice` 入队；支持 silk/amr/mp3/wav/m4a/ogg。 |
| `wx-bridge send <会话ID> --video <路径> [--text 说明] [--no-wait]` | 把视频复制到核心私有媒体目录后以 `kind=video` 入队；仅 mp4。 |
| `wx-bridge messages [--to <会话ID>] [--limit 20] [--json]` | 查看消息记录（时间、方向、会话、发送者、isSelf、类型、内容）。 |
| `wx-bridge users [--no-self] [--search <文本>] [--limit 100] [--json]` | 查看自有 SQLite 用户目录：按 wxid 唯一归并用户，显示昵称、消息数与最近消息时间。 |
| `wx-bridge users profile <wxid> [--json]` | 查看单个用户的画像（备注、标签、扩展属性、统计与记忆）。 |
| `wx-bridge users set <wxid> [--note <备注>] [--tags a,b] [--profile <JSON>]` | 管理端更新用户画像。 |
| `wx-bridge users remember <wxid> [--key key] <内容...>` | 管理端为用户保存一条记忆（source=cli；同 key 更新）。 |
| `wx-bridge users memories <wxid> [--search <文本>] [--limit 100] [--json]` | 查看指定用户的记忆。 |
| `wx-bridge users forget <wxid> <记忆ID或key>` | 删除指定用户的一条记忆。 |
| `wx-bridge db [path\|info]` | 查看自有 SQLite 数据库文件路径，或 schema 版本与各表行数。 |
| `wx-bridge chats [--limit 100] [--json]` | 通过 wx-bridge 原生内核 查询会话与显示名称（群聊名称会解析为真实群名）。 |
| `wx-bridge rules [list]` | 查看自动回复规则。 |
| `wx-bridge rules list` | 列出规则。 |
| `wx-bridge rules add <名称> <关键词或正则> <回复文本> [--match exact\|contains\|prefix\|regex\|any] [--scope all\|private\|group] [--cooldown 0] [--max-per-day 0] [--priority 10]` | 创建规则，例如 `rules add ping ping "pong（{{time}}）" --scope private`。 |
| `wx-bridge rules remove <ruleId>` | 删除规则。 |
| `wx-bridge logs [agent\|sidecar\|core] [--lines 80] [--follow]` | 查看本地服务日志；`agent` 与 `daemon` 等价。 |
| `wx-bridge version` / `wx-bridge help` | 版本与帮助。 |

示例：

```bash
npm run cli -- chats
npm run cli -- users --no-self
npm run cli -- db info
npm run cli -- onebot --show-token
npm run cli -- agent status
npm run cli -- agent chat wxid_friend "你好，介绍一下你能做什么"
npm run cli -- send filehelper "你好，这是 CLI 发出的消息"
npm run cli -- send filehelper --image ./photo.png --text "这是一张图片"
npm run cli -- send filehelper --voice ./voice.silk --text "语音说明"
npm run cli -- send filehelper --video ./clip.mp4
npm run cli -- messages --to filehelper --limit 5
npm run cli -- rules add ping ping "pong from wx-bridge（{{time}}）" --scope private
npm run cli -- logs sidecar --follow
```

`send` 的实际发送时间由 wx-bridge 的 Governor 决定（拟人延迟、频率与间隔、免打扰时段、风控暂停等）；默认最多等待 30 秒，可用 `--no-wait` 只入队不等待。

## 身份模型：wxid 是主键，昵称只是辅助

`wx-bridge` 在接收消息时以微信内部 **wxid** 作为用户的稳定身份，昵称/备注只作为可变的显示信息：

- 每条消息持久化 `senderId`（wxid）和 `senderName`（昵称/备注），二者分开存储；
- 私聊：`conversationId` 是对方 wxid，`senderId` 是对方 wxid；自己账号发出的消息以 `isSelf=true` 和自身 wxid 标识；
- 群聊：`conversationId` 是群 ID（`xxx@chatroom`），`senderId` 是群成员各自的 wxid，因此同一群里不同成员可以稳定区分；
- CLI `messages` 默认以 `conversationId` 和 `senderId` 为主显示，昵称放在括号里（例如 `wxid_xxx（昵称）`）；`--json` 保留原始字段供程序按 wxid 处理；
- 昵称/备注可以重复、修改或为空的成员，不会影响按 `senderId` 归并用户；非好友成员查不到昵称时仅显示 wxid。

如果后续加入用户级白名单、偏好、记忆或按人限流，应以 `(accountId, senderId)` 为键，昵称只做展示缓存，绝不能当作用户主键。当前规则引擎的 `{{nickname}}` 仍只是回复文案的显示变量。

## 用户级画像与记忆

每个用户以 `(account_id, wxid)` 归属，画像与记忆全部保存在我们的 SQLite 中：

- **画像**：`users.note`（备注）、`users.tags_json`（标签数组）、`users.profile_json`（扩展 JSON 对象，≤8KB），
  加上自动统计的昵称缓存、首次/最近出现、消息数、`is_self`；
- **记忆**：`user_memories` 表（`id`、`account_id`、`wxid`、`key`、`content`、`source`、`created_at`、`updated_at`），
  `key` 在同一用户内唯一（省略 key 时追加普通记忆），支持 `command/api/cli/system` 来源；
- 所有查询/修改都必须带 `accountId + wxid`，普通聊天命令只能操作发送者自己的数据；
  管理端通过 CLI/管理 API 可以查看或修改任意 wxid；
- 通过命令、API 或 CLI 修改后都会写库并触发 `user` 事件；删用户/账号时外键级联清理。

```bash
npm run cli -- users profile wxid_friend --json
npm run cli -- users set wxid_friend --note "喜欢简洁回复" --tags "朋友,VIP" --profile '{"city":"杭州"}'
npm run cli -- users remember wxid_friend --key drink "拿铁"
npm run cli -- users memories wxid_friend
npm run cli -- users forget wxid_friend drink
```

## 内置命令系统

命令优先于自动回复规则执行；回复仍经过 `outbox → Governor → sidecar`，不会绕过发送治理。控制台已移除规则页，统一由 Agent 页面的「自动回复」按钮控制（默认开启并接管所有聊天，关闭后 Agent 与规则都不自动回复）；CLI 规则管理仅作兼容保留。
未识别的斜杠文本会继续交给普通规则，因此可以自定义 `/xxx` 规则。命令前缀固定为 `/`。

| 命令 | 范围 | 说明 |
| --- | --- | --- |
| `/help` | 私聊 / 群聊（群聊需 @） | 列出可用命令 |
| `/whoami` | 私聊 / 群聊（群聊需 @） | 返回发送者的 wxid 与昵称 |
| `/profile` | 仅私聊 | 查看自己的用户画像与记忆数量 |
| `/bio <备注>` | 仅私聊 | 设置自己的画像备注 |
| `/remember [key=]内容` | 仅私聊 | 保存记忆；如 `key=value` 则按 key 更新，否则追加 |
| `/memories` | 仅私聊 | 查看自己的最近 10 条记忆（含记忆 ID 与 key） |
| `/forget <记忆ID或key>` | 仅私聊 | 删除自己的一条记忆 |

- 群聊中的命令必须先 `@机器人`（沿用与规则相同的 @ 判定）；
- `/profile`、`/bio`、`/remember`、`/memories`、`/forget` 在群聊中会被拒绝回复，不能写入或泄露画像/记忆；
- 自己的回声 `isSelf=true` 不触发命令，避免循环；
- 命令回复的 outbox `meta` 带 `{ "command": "...", "replyToMessageId": "..." }`，可在队列里审计；
- 被 Governor 的重复/群发守卫拦截时不会直接失败，`command` 事件会记录 `enqueue_failed`。

## OneBot v11 接入

核心内置 OneBot v11 兼容网关，可接入 NoneBot、Koishi 等框架：

- HTTP API：`http://127.0.0.1:<core-port>/onebot/v11/<action>`（也支持 `POST /<action>`）；
- 正向 WebSocket：`ws://127.0.0.1:<core-port>/onebot/v11/ws`；
- 反向 WebSocket：`WX_BRIDGE_ONEBOT_REVERSE_WS=ws://<框架地址>/onebot/v11/ws`；
- 鉴权：`Authorization: Bearer <token>`、`Authorization: Token <token>`、`X-Access-Token` 或 `?access_token=`；
- Access Token：CLI 自动生成并保存在 `~/.config/wx-bridge/secrets/onebot.token`（600），启动核心时通过 `WX_BRIDGE_ONEBOT_TOKEN` 传入。

```bash
npm run cli -- onebot --show-token
curl -s http://127.0.0.1:8789/onebot/v11/get_login_info \
  -H "Authorization: Bearer <onebot-token>" -H "Content-Type: application/json" -d '{}'
```

详细事件字段、数字 ID 映射、支持的动作/消息段与限制见 [docs/onebot.md](../docs/onebot.md)。

## 服务端 Agent（bot = agent）

核心内置 `AgentService`，CLI 启动核心时会继承当前环境变量；配置 `WX_BRIDGE_AGENT_API_KEY`（或显式 `WX_BRIDGE_AGENT_ENABLED=1`）即可启用：

```bash
WX_BRIDGE_AGENT_API_KEY='<模型 API Key>' npm run cli -- up
npm run cli -- status          # 显示 Agent 是否启用、provider/model 与工具数
curl -s http://127.0.0.1:8789/api/agent/tools \
  -H "Authorization: Bearer <admin-token>"
```

常用环境变量：`WX_BRIDGE_AGENT_PROVIDER`（默认 `openai`，可设 `mock`）、`WX_BRIDGE_AGENT_BASE_URL`、`WX_BRIDGE_AGENT_MODEL`、`WX_BRIDGE_AGENT_HEADERS`（额外 LLM 请求头 JSON，支持 `{sessionId}`/`{requestId}` 占位符）、`WX_BRIDGE_AGENT_TOOLS`（默认 25 个安全工具，含 `apply_patch`/`wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video`/`wx_get_media`；`all` 启用 `bash`）、`WX_BRIDGE_AGENT_ALLOWED_WXIDS`、`WX_BRIDGE_AGENT_WORKSPACE`。完整配置、API、工具与限制见 [docs/agent.md](../docs/agent.md)。

CLI 的 Agent 子命令：

```bash
npm run cli -- agent status
npm run cli -- agent tools
npm run cli -- agent chat wxid_friend "你好"          # 只运行并打印结果，不发送到微信
npm run cli -- agent chat wxid_friend "你好" --send   # 最终回复经 outbox 入队到 wxid_friend
npm run cli -- agent sessions
npm run cli -- agent history <sessionId>
npm run cli -- agent run <runId>
npm run cli -- agent runs --limit 20
npm run cli -- agent reset <sessionId>
```

## 自有 SQLite 数据库

wx-bridge 的业务数据全部保存在我们自己的 SQLite 数据库
`~/.local/share/wx-bridge/core/wx-bridge.sqlite`（WAL 模式，使用 Node 24 内置 `node:sqlite`，
启用了外键与 `busy_timeout=5000`）；wx-bridge 原生内核 自己的 profile/数据库只作为协议端数据，
不用于我们的业务查询或用户识别。

- schema 由 `PRAGMA user_version` 驱动迁移，当前版本为 **11**；
- 核心表：`accounts`、`users`、`contacts`、`messages`、`rules`、`rule_hits`、`rule_once`、
  `user_memories`、`onebot_entities`、`agent_sessions`、`agent_messages`、`agent_runs`、`outbox`、`api_tokens`、`webhooks`、`webhook_deliveries`、`risk_events`、`settings`；
- `users` 是自有用户目录，主键 `(account_id, wxid)`：`nickname` 是可变的显示缓存，
  `is_self`、`first_seen_at`、`last_seen_at`、`last_message_at`、`message_count` 均由消息自动维护；
- 迁移 v3 会从已有 `messages` 回填 `users`，并创建 `AFTER INSERT ON messages` 触发器；
  后续无论入站、回声还是出站写入，都会按 wxid 归并，不会按昵称拆分用户；
- 迁移 v4 增加 `users` 的 `note/tags_json/profile_json/updated_at` 列与 `user_memories` 表；
- 迁移 v5 增加 `onebot_entities` 表，持久化 `(account_id, entity_type, entity_id)` 与 OneBot 数字 ID 的映射；
- 迁移 v6 增加 Agent 的 `agent_sessions`、`agent_messages`、`agent_runs` 表；
- 迁移 v7 重建 `outbox`，使 `kind` 支持 `text / image / file` 并新增 `media_path`；
- 迁移 v8 为 `messages` 增加 `media_path`，记录已发送媒体供控制台消息页预览；
- 迁移 v9 扩展 `outbox.kind` 支持 `voice / video`（OneBot record/video 段）；
- 迁移 v10 为 `agent_runs` 增加 `attachment_message_ids`，保存运行附件消息 ID，支持多轮图片上下文重放；
- 迁移 v11 合并历史重复的自身回声与出站消息，回填 external_id 并重算用户消息数；
- `wx-bridge users` 查看用户目录，`wx-bridge db info` 查看 schema 版本与表行数，
  `wx-bridge db path` 打印数据库文件路径；备份时请同时保留 `-wal`/`-shm` 文件。

## 配置、数据与登录保存位置

默认遵循 XDG 目录，全部位于仓库之外：

| 用途 | 默认路径 | 权限 |
| --- | --- | --- |
| CLI 配置 | `~/.config/wx-bridge/config.json` | 600 |
| API/密钥 | `~/.config/wx-bridge/secrets/{agent.token,admin.token,sidecar.key,onebot.token}` | 600 |
| wx-bridge 原生内核登录数据（设备信任、账号） | `~/.local/share/wx-bridge/native-core/data` | 700 |
| wx-bridge 原生内核 `wx` 可执行文件 | `~/.local/share/wx-bridge/native-core/wx` | 755 |
| wx-bridge 核心数据库（消息、规则、队列） | `~/.local/share/wx-bridge/core` | 700 |
| pid 文件 | `~/.local/state/wx-bridge/run` | 700 |
| 日志 | `~/.local/state/wx-bridge/logs/{native-core.log,sidecar.log,core.log}` | — |
| 登录页二维码 | `~/.local/state/wx-bridge/login/qr*.png` | 仅登录期间生成/展示 |

可用环境变量覆盖：

- 目录：`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_STATE_HOME`，或单独指定 `WX_BRIDGE_CLI_CONFIG_DIR`、`WX_BRIDGE_CLI_DATA_DIR`、`WX_BRIDGE_CLI_STATE_DIR`；
- 可执行文件：`WX_BRIDGE_WX_BIN`、`WX_BRIDGE_PYTHON`；
- 端口：`WX_BRIDGE_AGENT_PORT`（默认 18990）、`WX_BRIDGE_SIDECAR_PORT`（默认 18991）、`WX_BRIDGE_CORE_PORT`（默认 8789；兼容 `WX_BRIDGE_PORT`，CLI 专用项优先）、`WX_BRIDGE_LOGIN_PORT`（默认 18992）。
- 服务端核心：`WX_BRIDGE_HOST`（监听地址，默认 `127.0.0.1`，设为 `0.0.0.0` 时 CLI 仍通过 `127.0.0.1` 访问）、`WX_BRIDGE_PORT`、`WX_BRIDGE_DATA_DIR`（默认 CLI 的 XDG core 目录；相对路径相对仓库根目录）、`WX_BRIDGE_ADMIN_TOKEN`（≥16 字符，优先于 CLI `admin.token`；不写配置文件）。
- 远程核心：`WX_BRIDGE_CORE_URL`（http/https）必须与 `WX_BRIDGE_ADMIN_TOKEN` 一起使用；远程模式不读取本地令牌文件。

安全说明：

- CLI 生成的 token / API Key 只保存在 600 权限的私有文件里，不打印、不写入仓库；
- sidecar 通过 `--api-key-file` 读取密钥，避免密钥出现在进程命令行；
- wx-bridge 原生内核 daemon token 传给 `wx` CLI 的参数是私密 token 文件路径；
- 不把 `~/.config/wx-bridge`、`~/.local/share/wx-bridge` 或日志目录复制进仓库。
- 不要手动移动 wx-bridge 原生内核的登录数据目录：其 `registry.sqlite` 的 `accounts.profile_path` 与
  `account_settings.keys_file` 记录绝对路径。如需迁移旧目录，请先停止 daemon，再同步更新这两个路径字段
  并把目录权限保持为 700；否则 daemon 会提示 `worker pass stopped: No such file or directory`。

## 启动/停止行为的边界

- `up` / `login` 会检查已有服务：端口/健康检查已通过就直接复用；不是由当前 CLI 启动的进程不会被 `down` 擅自杀掉（没有对应 pid 文件时只报告未运行）。
- `down` 按 `sidecar → 核心 → 原生协议 daemon` 顺序 SIGTERM，等待退出后清理 pid 文件；若进程不退出再 SIGKILL。
- 停止/重启后再次 `up`，wx-bridge 原生内核会根据保存的设备信任自动恢复登录；wx-bridge 核心继续使用原来的 SQLite 数据（规则、消息、outbox 状态保留）。
- 默认单账号 `wxbridge`；多账号/多实例可通过不同 `WX_BRIDGE_CLI_CONFIG_DIR`、端口来隔离。

## 测试

```bash
npm run test:cli     # 31 项 CLI 测试（参数解析、wxid/用户显示格式、私有配置/环境变量/旧配置补全、fake 核心发送、db path、users、onebot、agent、图片/语音/视频发送、status JSON、doctor、systemd、命令锁、启动回滚、日志轮转、远程核心、重定向拒绝、serve 自愈守护、help/version）
cd sidecars/native_core && python3 -m unittest -v test_sidecar.py   # 28 项 sidecar 测试
npm test             # 119 项服务端测试
npm run typecheck
```

CLI 测试使用临时 XDG 目录和本地 fake 核心，不需要真实微信或 daemon。
