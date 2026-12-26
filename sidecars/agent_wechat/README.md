# Agent WeChat 原生协议 sidecar

本目录是 wx-bridge 的第三个真实传输适配器，把
[`thisnick/agent-wechat`](https://github.com/thisnick/agent-wechat) 的原生微信协议 CLI/daemon
翻译成 [Sidecar Protocol v1.1（兼容 v1）](../../docs/sidecar-protocol.md)。协议实现不在 wx-bridge 核心内，
也不依赖官方 ClawBot/iLink、付费协议云、Windows wxauto、DLL Hook 或 GUI 自动化。

本目录内由 wx-bridge 编写的适配器、测试与文档适用仓库根目录的
[wx-bridge 自有许可协议](../../LICENSE)；Agent WeChat 是独立第三方 MIT 开源项目，不是腾讯官方产品，
其协议代码与发布二进制版权归原作者（Nick Yu and contributors），本项目只做适配和固定版本集成。
请自行确认使用场景与微信平台规则。

> 日常使用推荐直接运行 `npm run cli -- login` / `npm run cli -- up`，由 [wx-bridge CLI](../../cli/README.md)
> 自动管理 daemon、sidecar、核心、账号与持久登录态；本文下面保留手动启动/排障步骤。

## 固定版本

| 项目 | 值 |
| --- | --- |
| 上游 | `thisnick/agent-wechat` |
| 版本 | `v4.15.0` |
| release 源码提交 | `0e4e24956dba537790fde2021f7874b998ffe0e1` |
| 协议实现 | 纯 Rust `wechat-protocol` / `wx` 原生 daemon |
| 下载与校验 | [`scripts/install-agent-wechat.sh`](../../scripts/install-agent-wechat.sh)（固定 release + SHA-256） |
| 适配器 | `sidecars/agent_wechat/agent_wechat_sidecar.py`（Python 3.9+，仅标准库） |

上游保持 MIT 许可，可审计、可 fork、可自行修改；不依赖厂商授权码或付费后端。

### 原生好友拒绝补丁（真实 reject）

stock `wx`（4.15.0 及 4.16.0）只有 `contacts requests accept/delete`，没有远端拒绝入口；但原生协议 `verifyuser` 支持 **opcode 4 = 拒绝好友申请**。仓库提供 [upstream patch](../../patches/agent-wechat/0001-contact-request-native-reject.patch) 与 [构建脚本](../../scripts/build-agent-wechat-patched.sh)：脚本稀疏拉取上游 `v4.16.0` 源码（当前补丁基线，上游版本号仍为 4.16.0）、应用补丁（新增真实 `contacts requests reject` CLI 与 daemon `/contact-requests/{id}/reject`）、需要 Rust ≥1.93.1 与 cmake，编译后校验并原子安装到 `~/.local/share/wx-bridge/agent-wechat/wx`（自动备份 stock 二进制）。

sidecar 启动后会探测当前二进制是否带 `reject` 子命令并暴露 `capabilities.friendRequestRemoteReject`：有补丁时 `reject` 提交真实远端拒绝，只有 confirmed accepted 才返回 `remoteRejected:true`；没有补丁时回退本地删除并明确 `localOnly:true, remoteRejected:false, fallbackReason`。`cancel`/`ignore` 仍只本地清理（`remoteCanceled:false`）。真实探测过程、证据与验证边界见 [docs/upstream-protocol-probe.md](../../docs/upstream-protocol-probe.md)。
当前适配器只在 **macOS arm64** 上做了真实账号验证；其他平台（Linux/Windows）使用相同的
`wx --json` CLI 契约，仍需按下方步骤实机确认。

## 整体链路

```text
wx-bridge 核心
  └─ Sidecar Protocol v1.1 (HTTP + SSE, localhost:8791)
       └─ agent_wechat_sidecar.py
            ├─ wx --json messages watch  → message.committed / recalled / social 事件
            ├─ wx --json messages send   → 原生协议发送（带 idempotency key）
            ├─ wx --json contacts/groups/moments → social.py 显式 action 白名单
            └─ wx --json auth status / me get / chats list
                 └─ Agent WeChat `wx serve` daemon (localhost:18990)
                      └─ 原生 Rust 协议 → 微信服务器
```

所有外发仍必须经过 wx-bridge 的 **outbox → SendGovernor → SidecarAdapter → 本适配器**；
本适配器不自行重试、不做风控判断、不绕过队列，只返回 Sidecar Protocol v1.1 的错误分类；社交扩展写操作保留上游原始错误码与 `uncertain/unknown` 语义。stock 上游没有远端好友拒绝入口；安装仓库补丁后走真实原生 verifyuser opcode 4，否则明确回退本地删除并标记 `remoteApplied:false, remoteRejected:false, localOnly:true`。取消/忽略始终仅本地清理（`remoteCanceled:false`）。

## 1. 安装 `wx`

macOS arm64 / Linux x64 / Linux arm64：

```bash
bash scripts/install-agent-wechat.sh
# 默认安装路径：~/.local/share/wx-bridge/agent-wechat/wx
# 可用 --dest DIR 指定路径；脚本会校验固定版本的 SHA-256
```

Windows 或其它平台请从 [Agent WeChat Releases v4.15.0](https://github.com/thisnick/agent-wechat/releases/tag/v4.15.0)
下载对应 `wx-v4.15.0-*` 文件，并确认 `wx --version` 输出 `wx 4.15.0`。
不要把二进制、账号数据库、token 文件或聊天记录提交进仓库。

## 2. 启动 Agent WeChat daemon 并扫码登录

以下路径为本机私有运行目录示例，可替换为任意不纳入 git 的绝对路径：

```bash
WX="${WX:-$HOME/.local/share/wx-bridge/agent-wechat/wx}"
DATA="${AGENT_WECHAT_DATA_DIR:-$HOME/.local/share/wx-bridge/agent-wechat/data}"
mkdir -p "$DATA" && chmod 700 "$DATA"

# daemon API token（只保存在本地私有文件，不要输出到日志/仓库）
python3 -c "import secrets;print('aw_'+secrets.token_urlsafe(24))" > "$DATA/api.token"
chmod 600 "$DATA/api.token"

# 启动原生 daemon（前台；生产可交给 systemd/launchd 或独立 tmux）
"$WX" serve --data-dir "$DATA" --listen 127.0.0.1:18990 --token-file "$DATA/api.token"
```

另开终端创建账号槽位并扫码登录：

```bash
"$WX" --json accounts create --alias wxbridge \
  --server http://127.0.0.1:18990 --token-file "$DATA/api.token"

"$WX" --json auth login --account wxbridge --strategy qr --force-qr \
  --qr-refresh auto --max-refreshes 3 --timeout 900 \
  --qr-output "$DATA/login-qr.png" \
  --server http://127.0.0.1:18990 --token-file "$DATA/api.token"
```

把 `$DATA/login-qr.png` 展示到手机微信扫码并确认；命令返回后可用下面的命令确认在线：

```bash
"$WX" --json auth status --account wxbridge \
  --server http://127.0.0.1:18990 --token-file "$DATA/api.token"
# 期望 authenticated=true、connection=online、ownUsername 非空
```

登录后的账号会话会保存在 daemon 数据目录，后续重启 daemon 优先复用设备信任；不要复制/泄露该目录。

## 3. 启动 sidecar

生成一个与 wx daemon token 不同的 sidecar API Key（核心与 sidecar 共享）：

```bash
python3 -c "import secrets;print('sc_'+secrets.token_urlsafe(26))" > "$DATA/sidecar.key"
chmod 600 "$DATA/sidecar.key"

export AGENT_WECHAT_BIN="$WX"
export AGENT_WECHAT_TOKEN_FILE="$DATA/api.token"
export AGENT_WECHAT_ACCOUNT=wxbridge
export AGENT_WECHAT_CURSOR_FILE="$DATA/sidecar-cursor"

python3 sidecars/agent_wechat/agent_wechat_sidecar.py \
  --server-url http://127.0.0.1:18990 \
  --port 8791 \
  --api-key "$(cat "$DATA/sidecar.key")"
```

先做协议冒烟（只读健康检查，不发消息）：

```bash
node scripts/smoke-sidecar.mjs --url http://127.0.0.1:8791 --api-key "$(cat "$DATA/sidecar.key")"
# 期望 [health] OK，driver=agent-wechat，account.wxid / nickname 非空
```

要实时观察入站/回声事件（不会发消息）：

```bash
node scripts/smoke-sidecar.mjs --url http://127.0.0.1:8791 \
  --api-key "$(cat "$DATA/sidecar.key")" --listen 30
```

然后在 wx-bridge 控制台「账号 → 添加账号」选择 **Sidecar HTTP**：

- 地址：`http://127.0.0.1:8791`
- API Key：`$DATA/sidecar.key` 的内容
- 账号保存后应在数秒内变为 `online`，并自动回填 wxid 与昵称。

或使用管理 API：

```bash
curl -X POST http://127.0.0.1:8787/api/accounts \
  -H "Authorization: Bearer <ADMIN_TOKEN>" -H "Content-Type: application/json" \
  -d '{"name":"原生微信","adapter":"sidecar","adapterConfig":{"baseUrl":"http://127.0.0.1:8791","apiKey":"<SIDECAR_KEY>"},"profile":"balanced"}'
```

## 4. 环境变量与参数

| 参数 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--wx-bin` | `AGENT_WECHAT_BIN` | `wx` | Agent WeChat CLI 路径 |
| `--server-url` | `AGENT_WECHAT_URL` | `http://127.0.0.1:18990` | `wx serve` 监听地址 |
| `--token-file` | `AGENT_WECHAT_TOKEN_FILE` | 空 | daemon owner token 文件；也可用继承环境变量 `AGENT_WECHAT_TOKEN` |
| `--account` | `AGENT_WECHAT_ACCOUNT` | `wxbridge` | Agent WeChat 账号 ID 或 alias |
| `--cursor-file` | `AGENT_WECHAT_CURSOR_FILE` | `~/.cache/wx-bridge-agent-wechat/cursor` | `wx messages watch` 游标，重连后从上次位置续读 |
| `--port` | — | `8791` | Sidecar Protocol HTTP 端口（只监听 `--host`，默认 `127.0.0.1`） |
| `--api-key` | — | 空 | 与 wx-bridge `adapterConfig.apiKey` 一致；留空仅适合本机测试 |
| `--api-key-file` | — | 空 | 从私有文件读取 API Key（优先于 `--api-key`，CLI 自动使用此项避免密钥出现在进程命令行） |
| `--poll-interval` | — | `4.0` | 账号在线状态轮询间隔（秒） |
| `--command-timeout` | — | `15.0` | 单次 `wx` CLI 超时（秒） |

## 5. 消息映射与行为

- **入站/回声**：后台运行 `wx --json messages watch --cursor-file <file>`，读取 `message.committed` 事件后调用
  `wx messages get <id>` 取完整消息；`direction=incoming` 映射为侧车消息，`outgoing` 映射为 `isSelf=true` 的回声。
- **稳定 externalId**：使用 Agent WeChat 的消息 `id`；wx-bridge 以 `(accountId, externalId)` 去重，sidecar
  或核心重连时不会重复触发规则/Webhook。
- **会话类型**：`threadId` 以 `@chatroom` 结尾为 `group`，否则 `private`；`conversationId = threadId`。
- **显示名**：`chats list`（30 秒缓存）→ `contacts get` → 原始 ID；`filehelper` 固定为“文件传输助手”。
- **群聊 @ 提及**：Agent WeChat 的 `mentions.self=true` 时，若 `body` 中尚未出现 `@<账号昵称>`，适配器会补上
  `@<账号昵称> `，再由 wx-bridge 核心做严格 @ 判定与去除；不会凭空把普通群消息当成 @。
- **类型**：`type 1/3/34/43/47/49` → `text/image/voice/video/sticker/file`，type 49 `appMessageType=5` → `link`（`meta.link` 携带 title/url/sourceName/description）；其余为 `other`；type 47 表情包默认正文为 `[表情]`。撤回后的 `type 10000` 通知壳转换为 `kind=system` 并携带 `meta.recall.targetExternalId`；watch 同时处理 `message.recalled` 事件并发布 `message` SSE，daemon 尚未更新消息壳时也会补写撤回元数据。只有 `text` 参与旧规则自动回复；Agent 入站接受 `[表情]` 并保存附件到 `inbox/`。
- **消息持久化**：sidecar 只负责传输；核心在入库后立即把入站媒体归档到项目数据目录 `media/inbound/`，撤回事件只合并原消息的 `meta.recall`，不会删除原正文与附件。
- **文件传输助手 / 同一账号的其它设备**：从手机向自己的「文件传输助手」发消息，Agent WeChat 仍上报为
  `direction=outgoing`，sidecar 会映射成 `isSelf=true`，wx-bridge 只入库、不触发规则（防回环）。
  要用它验收自动回复，请让**另一个微信账号**给当前账号发私聊，或在群里 @ 当前账号（并配置群规则）。
- **发送**：`POST /messages` 支持 `kind=text|sticker|image|file|voice|video`；文本调用 `wx --json messages send <thread> --text <content> --idempotency-key <requestId>`，可选 `quoteMessageId` / `quoteServerId` / `quoteText` / `quoteOccurrence` / `mentions` / `mentionAll`；表情使用 `stickerId` + 可选 `stickerPack` 调用 `wx stickers send --to <thread> <id>`（不需要本地文件）；媒体需要 `mediaPath`（本机存在的普通文件），分别调用 `--image` / `--file` / `--voice` / `--video`，成功后返回 Agent WeChat 的
  `serverId`（缺失时退回 `id`/`localMessageId`/`messageId`）。失败不重试，直接按 `risk/offline/invalid/unsupported/transient`
  返回，由 wx-bridge 的 Governor/调度器决定熔断、退避或失败。
- **扩展协议**：`GET /stickers`（Saved 表情 ID/说明）、`POST /stickers/preview`（生成临时 PNG 预览，首次缓存未就绪时短暂重试）、`POST /chats`（get/read/unread/mute/unmute/pin/unpin）、`POST /group-members`、`POST /messages/recall`（先 `messages get` 取 serverId 再 recall）。全部通过 Bearer 鉴权，错误沿用 `{ok:false,error:{code,message}}`。
- **媒体下载**：`POST /media` 接收 `{conversationId, messageId, maxBytes}`，调用 `wx messages media <thread> <id> --output <临时文件> --wait 20`，返回 `{media:{contentBase64, contentType, size, sha256, filename}}`；临时文件随请求清理，超过 `maxBytes` 返回 `invalid`。此端点仍只按请求下载；核心在消息入库后主动调用一次归档，并在预览时补存，因此已撤回消息的本地附件仍可用。
- **健康与状态**：`/health` 调 `wx auth status` + `wx me get`；后台轮询 `auth status`，状态变化时通过 SSE
  发送 `status` 事件（`online` + `wxid` + `nickname`）。
- **心跳**：SSE 每 15 秒发送注释心跳；HTTP 全部 JSON UTF-8，Bearer 鉴权在启用 API Key 时生效。

### 已知限制（如实说明）

- **媒体范围**：本适配器支持发送文本、表情包、图片、文件、语音与视频（本地媒体的扩展名/签名由核心校验；表情包以 Saved sticker ID + 可选 pack 发送，不经过本地文件校验但同样经过 outbox 防重/群发守卫与 Governor；OneBot record→voice、video→video）。入站图片由核心自动经 `/media` 下载并送入多模态 Agent；入站表情/文件/语音/视频在 Agent 启用时自动保存到 Agent `inbox/`，`wx_get_media` 仍可按需下载；表情包在消息页直接内联展示（GIF/图片或 MP4 回退）。媒体 caption 由核心作为独立文本 outbox 项发送，不随媒体请求；wx-bridge 的 outbox 支持 `kind=text|sticker|image|file|voice|video`。
- **依赖 `wx` CLI 的 JSON 契约**：上游 CLI 字段改变时需要更新 `AgentWechatDriver` 的映射与测试；stock 安装脚本固定为 4.15.0，原生拒绝补丁构建基于上游 v4.16.0（实际运行版本可由 `wx version --json` 查看，sidecar 能力按 CLI help 实测而非仅看版本号）。
- **SSE 无事件回放**：消息 watcher 的游标文件保证 sidecar 进程重启后能从游标续读；但如果只有 SSE 客户端短暂断开、
  sidecar 进程仍存活，断开期间的实时事件不会重播。核心重连后会依靠健康检查恢复账号在线；短暂窗口内的消息可能
  需要通过下一次 `messages watch` 游标重放或重新查询消息历史补齐。
- **无自动风控文案识别保证**：仅对 `wx` 返回的错误码/文案做启发式分类；真实账号若触达微信限制，仍需人工处理。
- **群聊 @ 依赖上游 `mentions.self`**：已在单元测试中覆盖；需要真实群聊消息再确认上游字段稳定。
- **不内置上游二进制**：仓库只提供下载/校验脚本，不会提交或自动升级二进制；升级需人工改版本常量与校验值并重跑测试。

## 6. 单元测试

不需要真实账号/daemon/微信；用一个假 `wx` CLI 验证调用契约：

```bash
cd sidecars/agent_wechat
python3 -m unittest -v test_sidecar.py
```

覆盖：JSON 回执尾行解析、消息/回声映射、群聊 @ 补全、错误分类、`health`/`send`/`media` CLI 参数与幂等键、
未在线状态、watcher 取消息并发布 SSE、HTTP 鉴权与 503、发送参数校验、`POST /media` 下载、SSE 消息帧转发。

## 7. 真实测试记录

真实账号测试的结果、证据与未执行项见 [`docs/real-device-test.md`](../../docs/real-device-test.md)。
