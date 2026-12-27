# wx-bridge 原生协议 sidecar

本目录把 wx-bridge 自有原生协议内核 [`native-core/`](../../native-core/) 的 `wx` CLI/daemon 翻译成 Sidecar Protocol v1.1（兼容 v1），是 `wx-bridge` 的默认本机适配器。协议的 Rust 源码、构建脚本与扩展均在仓库内维护；初始代码的 MIT 许可见 [`native-core/LICENSE`](../../native-core/LICENSE) 与 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)。

> 日常使用在仓库根目录运行唯一启动入口 `npm run dev`：它会自动构建、复用或完成扫码登录，并拉起原生内核、sidecar、核心（`127.0.0.1:8789`）与 Vite 控制台（`127.0.0.1:5173`）；持久登录态保存在 XDG 目录。下文保留手动启动与排障步骤，不要与 `npm run dev` 同时运行。

## 文件与版本

| 项目 | 值 |
| --- | --- |
| 原生内核源码 | [`native-core/`](../../native-core/)（Rust workspace，产品 `wx-bridge-native`） |
| 内核版本 | `1.0.0`（`native-core/Cargo.toml`） |
| 构建 | `bash scripts/build-native-core.sh`（只使用仓库源码，不下载外部二进制） |
| 安装路径 | `~/.local/share/wx-bridge/native-core/wx`（默认；可用 `WX_BRIDGE_NATIVE_DEST` 覆盖） |
| 适配器 | `sidecars/native_core/native_core_sidecar.py` + `social.py`（Python 3.9+，仅标准库） |
| 构建依赖 | Rust ≥ 1.93.1、cmake（`opusic-sys`）；macOS arm64 已验证 |

### 构建自有内核

```bash
bash scripts/build-native-core.sh                    # 从 native-core/ 构建并安装，自动备份已有二进制为 wx.previous
WX_BRIDGE_NATIVE_BUILD_ONLY=1 bash scripts/build-native-core.sh   # 只构建，不替换安装
bash scripts/build-native-core.sh                    # 之后：wx-bridge down && wx-bridge up 让新内核生效
```

构建脚本会验证产物带原生好友拒绝能力（`wx contacts requests reject --help`），并将 `wx version --json` 的产品标识确认为 `wx-bridge-native`。

## 整体链路

```text
wx-bridge 核心
  └─ Sidecar Protocol v1.1 (HTTP + SSE)
       └─ sidecars/native_core/native_core_sidecar.py
            ├─ wx --json messages watch        → message.committed / recalled / social 事件
            ├─ wx --json messages send         → 原生发送（idempotency key）
            ├─ wx --json contacts/groups/moments/me/... → social.py / native_protocol.py 显式 action 白名单
            └─ wx --json auth status / me get / chats list / ...
                 └─ wx-bridge-native 原生 daemon（本机默认 127.0.0.1:18990）
                      └─ 原生 Rust 协议 → 微信
```

所有外发消息仍必须经过 wx-bridge 的 **outbox → SendGovernor → SidecarAdapter → 本适配器**；适配器不自行重试外发、不做风控/限流，只返回 Sidecar 错误分类。`/messages` 与 `/health` 等由核心管理；社交/扩展写操作保留原生内核原始错误码和 `uncertain/unknown` 语义。

## 手动启动与登录（排障用）

```bash
WX="${WX:-$HOME/.local/share/wx-bridge/native-core/wx}"
DATA="${WX_BRIDGE_NATIVE_DATA_DIR:-$HOME/.local/share/wx-bridge/native-core/data}"
mkdir -p "$DATA" && chmod 700 "$DATA"

# 1) 前台启动原生 daemon 并登录（首次会打印二维码；token 保存在私有文件，不要输出到日志）
"$WX" auth login --account wxbridge --server-config "$DATA/server.toml" --data-dir "$DATA"
"$WX" serve --data-dir "$DATA" --listen 127.0.0.1:18990 --token-file "$HOME/.config/wx-bridge/secrets/agent.token" &

# 2) 启动 sidecar（核心管理时自动传入这些参数）
export WX_BRIDGE_NATIVE_BIN="$WX"
export WX_BRIDGE_NATIVE_TOKEN_FILE="$HOME/.config/wx-bridge/secrets/agent.token"
export WX_BRIDGE_NATIVE_ACCOUNT=wxbridge
export WX_BRIDGE_NATIVE_CURSOR_FILE="$DATA/sidecar-cursor"
python3 sidecars/native_core/native_core_sidecar.py \
  --wx-bin "$WX" --server-url http://127.0.0.1:18990 \
  --token-file "$WX_BRIDGE_NATIVE_TOKEN_FILE" --account wxbridge \
  --cursor-file "$WX_BRIDGE_NATIVE_CURSOR_FILE" --port 18991
```

在另一终端检查：`curl -H "Authorization: Bearer $WX_BRIDGE_SIDECAR_KEY" http://127.0.0.1:18991/health`，期望 `ok=true`、`driver=wx-bridge-native`、`account.wxid` 非空。

### sidecar 参数与环境变量

| 参数 | 环境变量 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--wx-bin` | `WX_BRIDGE_NATIVE_BIN` | `wx`（CLI 管理时显式路径） | 原生内核可执行文件 |
| `--server-url` | `WX_BRIDGE_NATIVE_URL` | `http://127.0.0.1:18990` | 原生 daemon 地址 |
| `--token-file` | `WX_BRIDGE_NATIVE_TOKEN_FILE` | 空（也支持继承 `WX_BRIDGE_NATIVE_TOKEN`） | daemon owner token 文件 |
| `--account` | `WX_BRIDGE_NATIVE_ACCOUNT` | `wxbridge` | 账号 ID / alias |
| `--cursor-file` | `WX_BRIDGE_NATIVE_CURSOR_FILE` | `~/.cache/wx-bridge-native/cursor` | `wx messages watch` 游标，重连续读 |
| `--port` | `WX_BRIDGE_SIDECAR_PORT`（CLI 管理） | `18991` | HTTP/SSE 监听端口 |
| `--api-key-file` | `WX_BRIDGE_SIDECAR_KEY_FILE` | 空 | 启用 Bearer 鉴权的 key 文件 |

## 协议端点与扩展

完整 Sidecar Protocol 见 [docs/sidecar-protocol.md](../../docs/sidecar-protocol.md)，自有内核与协议能力见 [docs/native-core-protocol.md](../../docs/native-core-protocol.md)。

- `GET /health`：账号在线状态、`driver=wx-bridge-native`、协议版本 `1.1`、社交能力与 `friendRequestRemoteReject` / `friendRequestRemoteCancel:false`。
- `GET /events`：SSE；`message`、`status`、`social` 事件。
- `POST /messages`、`/media`、`/avatar`、`/stickers/preview`、`/chats`、`/group-members`、`/messages/recall`：消息与基础能力。
- `POST /contacts`、`/contact-labels`、`/friend-requests`、`/moments`、`/groups`：社交显式 action 白名单（见 `social.py`）。
- `POST /native/{me,favorites,transfers,miniprogram,messages,account-operations}`：自有内核扩展协议域（见 `native_protocol.py`；收藏支持附件读取及文字/聊天消息添加，消息域支持转写、翻译、公众号文章与提醒；默认不开放转账支付/小程序解包/任意命令）。

## 关键语义

- **备注名优先**：`_display_name()` 优先使用联系人/群 `remark`，无备注才回退 `displayName`/`nickname`；实时消息、入站者名称都会使用该解析。核心在账号上线和 `contact.updated`/`contacts.labels.updated` 事件后同步联系人目录，将备注回写到会话名与发送者名，并在朋友圈/群成员/好友申请/消息会话读取中优先展示备注。
- **消息方向**：`convert_message()` 与 `_publish_message()` 同时检查 `direction` 与 `senderId`；`senderId == 当前账号 wxid` 即 `isSelf=true`，即使原生内核对手机端发出的记录方向滞后也不会误判为别人；核心再做一次身份归一化并落 `direction=out`。
- **媒体**：发送/上传的本地路径由核心 `resolveSendableMedia` 校验根目录、大小与文件头；朋友圈媒体按魔数返回真实 Content-Type，原图不可缓存时前端自动回退缩略图。
- **好友拒绝**：`supports_friend_reject()` 实测当前二进制是否带 `contacts requests reject`；带补丁的内核走真实 verifyuser opcode 4，返回 `remoteRejected:true, localOnly:false`；旧版内核明确回退本地删除并带 `fallbackReason`。`cancel`/`ignore` 只本地清理。
- **幂等与未知状态**：朋友圈发帖/评论、好友同意/拒绝、建群/群变更等写动作带幂等键；原生内核返回 `*_uncertain`/`*_unknown` 或超时，核心写 `social_actions.status=unknown` 并阻止同幂等键盲重试。
- **结果保真**：保留原生内核原始错误码；只读/写分离，写操作不在 sidecar 层自动重试。

## 测试与限制

```bash
cd sidecars/native_core && python3 -m unittest -v test_sidecar.py   # 25 项：假 wx CLI 契约、HTTP/SSE、社交/扩展 action、reject 真实/回退
python3 scripts/probe-native-protocol.py --wx-bin "$HOME/.local/share/wx-bridge/native-core/wx" \
  --token-file "$HOME/.config/wx-bridge/secrets/agent.token" --account wxbridge
```

- 仅在 macOS arm64 做了真实账号验证；Linux/Windows 需按 `docs/real-device-test.md` 复验。
- 原生内核协议受微信客户端版本影响；升级内核时请跑协议单测、sidecar 测试与真机只读冒烟。
- `wx_get_media` 等 Agent 媒体读取受工作区与大小限制；扩展协议域中涉及金钱/转账的动作不会由 Agent 默认自动执行，需显式调用并审阅。
