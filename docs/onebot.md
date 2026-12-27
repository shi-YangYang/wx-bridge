# OneBot v11 接入

wx-bridge 内置 **OneBot v11 兼容网关**：微信账号可以像 OneBot 机器人一样接入 NoneBot、Koishi 或自建机器人框架。OneBot 负责标准事件与动作，wx-bridge 负责把动作映射到微信会话，并强制经过 `outbox → SendGovernor → adapter`。

## 1. 连接地址与鉴权

统一入口 `npm run dev` 启动的核心端口为 `8789`（`WX_BRIDGE_CORE_PORT`；地址会随 `npm run cli -- status` 打印）：

| 传输 | 地址 |
| --- | --- |
| HTTP API | `POST http://127.0.0.1:8789/onebot/v11/<action>` |
| HTTP API（根路径别名） | `POST http://127.0.0.1:8789/<action>`，例如 `POST /send_private_msg` |
| 正向 WebSocket | `ws://127.0.0.1:8789/onebot/v11/ws` |
| 反向 WebSocket | 由 wx-bridge 主动连接 `WX_BRIDGE_ONEBOT_REVERSE_WS` 配置的 `ws://` 地址（逗号分隔多个） |

Access Token 读取顺序：

1. `WX_BRIDGE_ONEBOT_TOKEN` 或 CLI 私有目录中的 `onebot.token`（CLI 首次运行生成，`wx-bridge onebot --show-token` 可查看）；
2. 未配置专用 OneBot Token 时，回退到管理令牌 `ADMIN_TOKEN`。

鉴权方式（任选其一）：

```text
Authorization: Bearer <access_token>
Authorization: Token <access_token>
X-Access-Token: <access_token>
?access_token=<access_token>
```

HTTP 未认证返回 `401`；正向 WebSocket 未认证会以 close code `1008` 关闭。建议始终使用专用 OneBot Token，不要复用管理令牌。

```bash
curl -s http://127.0.0.1:8789/onebot/v11/get_login_info \
  -H "Authorization: Bearer $ONEBOT_TOKEN" \
  -H "Content-Type: application/json" -d '{}'

curl -s http://127.0.0.1:8789/send_private_msg \
  -H "Authorization: Bearer $ONEBOT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"user_id":100000001,"message":[{"type":"text","data":{"text":"hello"}}]}'
```

CLI 查看/输出配置：

```bash
wx-bridge onebot                 # 地址与 token 文件位置（隐藏 token）
wx-bridge onebot --show-token    # 显示本机 OneBot access token
wx-bridge onebot --json          # 机器可读配置
```

## 2. 数字 ID 映射

OneBot v11 使用整数 `user_id` / `group_id`，微信使用 `wxid` / 群会话 ID。wx-bridge 在自有 SQLite 的
`onebot_entities` 表中持久化映射：

| 类型 | 数字范围 | 说明 |
| --- | --- | --- |
| 用户 | `100000001+` | 每个 `(account_id, wxid)` 一个稳定数字 ID；机器人自己也是一个用户 |
| 群 | `2000000001+` | 每个 `(account_id, 群会话 ID)` 一个稳定数字 ID |

- 改昵称、改备注不会改变数字 ID；重启后映射不变；
- 动作里的 `user_id` / `group_id` 必须是映射表中的数字 ID（找不到返回 `retcode=104`）；
- 为方便调试，动作的 `user_id` / `group_id` 也接受直接传原始 `wxid` / 群会话 ID（数字字符串会被当作 OneBot ID 查找）。

`get_friend_list` 返回的是用户目录中已见过的非自己用户（不等于“微信好友关系”的完整同步，协议不抓取好友申请/通讯录）。

## 3. 事件格式

入站消息（非自己、`direction=in`）会转换为 OneBot v11 `message` 事件并广播到所有正向/反向 WebSocket 客户端。自己的回声（`isSelf=true`）和出站消息不会再回送，避免机器人自循环。

私聊事件示例：

```json
{
  "time": 1798169005,
  "self_id": 100000001,
  "post_type": "message",
  "message_type": "private",
  "sub_type": "friend",
  "message_id": 17,
  "user_id": 100000002,
  "message": [{ "type": "text", "data": { "text": "你好" } }],
  "raw_message": "你好",
  "font": 0,
  "sender": {
    "user_id": 100000002,
    "nickname": "阿明",
    "card": "",
    "role": "member"
  }
}
```

群聊事件额外带 `group_id`，`message_type` 为 `group`、`sub_type` 为 `normal`；群聊正文中符合完整昵称边界的 `@机器人昵称` 会拆成 `at` 消息段：

```json
{
  "post_type": "message",
  "message_type": "group",
  "sub_type": "normal",
  "group_id": 2000000001,
  "user_id": 100000003,
  "message": [
    { "type": "at", "data": { "qq": "100000001" } },
    { "type": "text", "data": { "text": " 你好" } }
  ],
  "raw_message": "@小桥 你好"
}
```

非文本入站消息（图片/文件/语音等）当前以文本段 `[<kind>] <原内容>` 近似表示；OneBot 网关暂不提供图片、文件下载地址。

连接建立后依次收到：

- `meta_event` / `lifecycle` / `sub_type=connect`；
- 周期性 `meta_event` / `heartbeat`（默认 30 秒，`WX_BRIDGE_ONEBOT_HEARTBEAT_MS` 可调）。

暂不发送 `message_sent` 事件、通知事件和请求事件。

## 4. 动作

HTTP 动作统一返回 OneBot v11 响应结构：

```json
{ "status": "ok", "retcode": 0, "data": {}, "message": "", "wording": "" }
```

失败时 `status` 为 `failed`、`data` 为 `null`，`message/wording` 说明原因；WebSocket 响应会原样带回来请求的 `echo`。常见 retcode：`0` 成功、`100` 参数错误、`102` 数据/消息段不支持、`103` 禁止（含账号暂停/停止）、`104` 不存在、`1404` 不支持的 action、`500` 内部错误。

| 动作 | 状态 | 说明 |
| --- | --- | --- |
| `get_login_info` | 已支持 | 返回机器人数字 `user_id` 与昵称 |
| `get_status` | 已支持 | 返回 `{online, good}` |
| `get_version_info` | 已支持 | `app_name=wx-bridge`, `protocol_version=v11` |
| `get_friend_list` | 已支持 | 已见用户目录（不含自己） |
| `get_group_list` / `get_group_info` | 已支持 | 已见群会话与名称 |
| `get_group_member_list` / `get_group_member_info` | 已支持 | 基于已入库群消息的成员与昵称；自己 role 为 `owner` |
| `get_stranger_info` | 已支持 | 返回 `user_id / nickname / sex=unknown / age=0` |
| `get_msg` | 已支持 | 支持入站消息的数字 `message_id`，以及已发送 outbox 记录的数字 ID |
| `send_private_msg` | 已支持 | 入队后返回 `{message_id}`；`message_id` 是 outbox 行号（整数） |
| `send_group_msg` | 已支持 | 同上，目标为群会话 ID |
| `send_msg` | 已支持 | 按 `message_type` / `user_id` / `group_id` 分发到私聊或群聊 |
| `can_send_image` | 已支持（恒 true） | 支持图片段外发（可混排/多图），仍经 outbox/Governor/媒体守卫 |
| `can_send_record` | 已支持（恒 true） | 支持 `record` 语音段外发（映射 outbox `voice` / sidecar `--voice`） |

暂不支持：`delete_msg`、`get_image`、`get_record`、`get_file`、好友/群管理动作、点赞、表情等动作；会返回 `retcode=1404` 或 `102`，不会绕过发送治理直发。

### 消息段

外发 `message` 支持：

- 字符串（支持 `[CQ:at,qq=<user_id>]`；`auto_escape=true` 时按纯文本处理）；
- 消息段数组：`text`、`at`、`reply`、`image`、`file`、`record`、`video`（`reply` 当前忽略引用）。

`at` 段会被解析为目标昵称并转换为普通文本 `@昵称 `；它仍以普通文本发送，**不是**微信原生 @ 提醒。

```json
[
  { "type": "text", "data": { "text": "请" } },
  { "type": "at", "data": { "qq": "100000002" } },
  { "type": "text", "data": { "text": "查收" } }
]
```

转换成发送文本：`请@阿明 查收`。

媒体段 `image` / `file` / `record`（voice）/ `video` 的 `data.file` 支持：

- `base64://<base64>`（可另给 `data.name` / `data.filename` 指定原文件名；图片不提供时按文件头自动选择 png/jpg/webp/gif，语音默认为 `.silk`，视频为 `.mp4`，文件为 `.bin` 或按 data URL MIME 推断）；
- `data:<mime>;base64,...`（图片、音频、视频、文件 data URL）；
- 核心主机上、位于 Agent 工作目录或 `WX_BRIDGE_MEDIA_DIR` 内的绝对路径，或指向这些路径的 `file://` URI；
- 公网 `http(s)://` URL：先经 SSRF 防护下载到私有媒体目录再入队。实现会解析 DNS 并把连接固定到校验过的公网地址；拒绝本机/localhost/内网/链路本地/保留/组播地址以及带凭证 URL；重定向最多 3 次且逐跳重复校验；默认 15 秒单跳超时、大小受 `WX_BRIDGE_MEDIA_MAX_BYTES` 限制。相对路径不支持。

**图文混排与多图**：同一条消息可包含多个 `text`/`at` 与多个 `image`/`file`/`record`/`video` 段。按原顺序，连续文字合并为一个文本 outbox 项，每个媒体段各生成一个媒体 outbox 项；入队优先级按段顺序递减（`100-i`）保证发送顺序，`meta.onebot = {action, part, parts}` 记录批次信息。返回的 `message_id` 是**首个** outbox 项的行号；其余分段仍在 outbox 中可查询。单条消息的媒体/文本分段都独立经过静态守卫与 Governor；同图同会话重复仍会被哈希守卫拦截，因此同一条混排消息中的两张相同图片会被拒绝。

`record` 映射到 outbox `kind=voice`（支持 `silk/amr/mp3/wav/m4a/ogg`），`video` 映射到 `kind=video`（仅 `mp4`），`file` 映射到 `kind=file`（拒绝可执行/脚本扩展名及危险内容签名）。媒体会经 `storeUploadedMedia`/outbox 校验魔数、扩展名、大小与文件哈希守卫再进入 Governor。字符串形式也支持 `[CQ:image,file=...]`、`[CQ:record,file=...]`、`[CQ:video,file=...]`、`[CQ:file,file=...]`。远程下载被 SSRF 防护拒绝或下载失败返回 `retcode=102` / `remote_media_failed`；`face`/`json`/`xml` 等其他段返回 `retcode=102`。多段消息任一段被守卫/校验拒绝时，本批次此前入队的 pending 分段会被撤销，避免只发出半条消息。

所有 `send_*` 动作只负责调用 `OutboxService.enqueue(..., source="api")`，随后由 `SendScheduler` / `SendGovernor` 按限额、免打扰、风控状态决定何时真正发送；HTTP/WS 返回成功仅代表已入队。

## 5. 环境变量与 CLI 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `WX_BRIDGE_ONEBOT_ENABLED` | `1` | 是否注册 OneBot HTTP/WS 路由与反向连接 |
| `WX_BRIDGE_ONEBOT_TOKEN` | CLI 自动生成/回退管理员令牌 | OneBot Access Token |
| `WX_BRIDGE_ONEBOT_ACCOUNT_ID` | 唯一账号自动选择 | 多账号时必须指定要暴露给 OneBot 的账号 ID |
| `WX_BRIDGE_ONEBOT_REVERSE_WS` | 空 | 反向 WebSocket 目标，逗号分隔；连接时带 `Authorization`、`X-Self-ID`、`X-Client-Role: Universal` |
| `WX_BRIDGE_ONEBOT_HEARTBEAT_MS` | `30000` | 心跳间隔（毫秒） |

`wx-bridge` CLI 默认在 `~/.config/wx-bridge/secrets/onebot.token` 生成 600 权限的专用 token，并在启动核心时通过环境变量传入。反向 WS 示例：

```bash
WX_BRIDGE_ONEBOT_REVERSE_WS='ws://127.0.0.1:8080/onebot/v11/ws' wx-bridge up
```

## 6. 接入机器人框架

在 NoneBot、Koishi 等框架中选择 OneBot v11 适配器，按以下任一方式配置：

- **正向 WebSocket**：框架作为客户端连接 `ws://127.0.0.1:8789/onebot/v11/ws?access_token=<token>`；
- **反向 WebSocket**：框架监听 WebSocket（例如 `ws://127.0.0.1:8080/onebot/v11/ws`），并设置 `WX_BRIDGE_ONEBOT_REVERSE_WS` 指向它；
- **HTTP API**：动作地址填 `http://127.0.0.1:8789/onebot/v11` 或 `http://127.0.0.1:8789`，附 `Authorization: Bearer <token>`。

注意：

1. 同时启用自动回复规则和外部 OneBot 机器人时，两条链路都会按各自配置回复；避免重复回复时请只保留一侧的规则/插件。
2. OneBot 网关只暴露一个账号；多账号部署请为不同实例设置不同的 `WX_BRIDGE_ONEBOT_ACCOUNT_ID`。
3. 富媒体发送、群管理、原生 @ 提醒不在当前范围内。
