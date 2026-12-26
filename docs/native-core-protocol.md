# wx-bridge 原生协议内核（native-core）

`native-core/` 是 wx-bridge 自有维护的 Rust 原生协议内核：包含协议编解码、账号运行时、消息/联系人/群组/朋友圈/收藏/小程序等能力、HTTP/SSE daemon 与 `wx` CLI。源码直接随仓库提交与构建，不依赖外部下载、外部安装脚本或第三方二进制；产品标识为 `wx-bridge-native`，版本 `1.0.0`。

初始代码基于 MIT 许可实现，原版权声明与许可文本保留在 [`native-core/LICENSE`](../native-core/LICENSE) 和 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)；之后的品牌、模块结构、接口与功能扩展均由 wx-bridge 维护。分发时请保留上述 MIT 声明。

## 1. 目录与组件

| 路径 | 职责 |
| --- | --- |
| `native-core/crates/wechat-protocol` | 微信 wire 编解码、MMTLS、同步消息、原生 RPC（含 verifyuser opcode 2/3/4、朋友圈、群组、收藏、小程序等） |
| `native-core/crates/wechat-core` | 账户 actor、消息同步/发送、联系人/好友申请 mutation、群管理、朋友圈、收藏、通话等 |
| `native-core/crates/wechat-profile` | 加密 profile 读写与关系/请求投影 |
| `native-core/crates/wechat-store` | wx-bridge 自有控制面、幂等、操作日志、恢复与媒体任务状态 |
| `native-core/crates/wechat-api` / `wechat-hub` | daemon HTTP API、SSE 事件、路由与生命周期 |
| `native-core/crates/wx` | `wx` CLI，供 `sidecars/native_core/native_core_sidecar.py` 调用 |
| `native-core/crates/wechat-calls` / `wechat-call-client` / `wechat-audio` | 原生通话信令与媒体（保留在自有内核中，供后续协议扩展） |
| `native-core/crates/wechat-miniprogram` / `wechat-media` / `wechat-platform` | 小程序包读取、媒体解析、平台适配 |

## 2. 自有协议扩展

### 2.1 好友申请真实拒绝（verifyuser opcode 4）

- 发送申请：`cgi=137`、`/cgi-bin/micromsg-bin/verifyuser`、operation **2**、ticket 字段 3、scene 来自发现结果。
- 同意申请：operation **3**、ticket 字段 2、隐私 flags 经 `ContactPrivacySettings` 编码。
- **真实拒绝**：`RejectContactRequest` / `reject_contact_request_rpc()` 使用收到的 ticket（字段 2）、空 content、原 scene 构造 operation **4** 的 verifyuser 请求；对应核心 `ContactMutation::RejectRequest`、daemon `POST /v1/accounts/{a}/contact-requests/{id}/reject`、CLI `wx contacts requests reject <ID> --expected-version <V> --wait 30 --idempotency-key <KEY>`。
- 仅当微信返回 base code 0 时写 `succeeded / remoteOutcome=accepted / profileProjection=complete / scope=remote_rejected` 并移除本地申请；微信返回非 0 时保留 `failed / remoteOutcome=rejected`，不降级成本地成功。
- 只允许 `expectedVersion` 匹配且 `actionable=true` 的普通联系人申请；WeCom 申请走独立协议，该 opcode 不用于 WeCom。
- 协议层单测 `send_and_accept_use_different_ticket_fields_and_only_one_scene` 断言 reject 的 CGI、路径、opcode=4、ticket 字段与空正文。

### 2.2 回退、取消与结果未知

- 兼容旧版二进制时，sidecar 通过 `contacts requests reject --help` 真实探测能力：缺失时明确回退本地删除，返回 `remoteApplied:false, remoteRejected:false, localOnly:true, fallbackReason=native_core_reject_capability_missing_local_delete`，不伪称远端拒绝。
- 已发出好友申请没有已证实的撤回协议原语；`cancel`/`ignore` 只做本地清理并明确 `remoteCanceled:false`，不会向微信发送未经验证的 opcode。
- 真实 reject 的请求超时/结果未知会进入 `social_actions.status=unknown`，同一幂等键不再重复投递。

### 2.3 自有协议能力清单

- Sidecar Protocol v1.1：联系人/标签、好友申请（真实 reject + 本地回退）、朋友圈、群组、扩展原生域（`me`、`favorites`、`transfers`、`miniprogram`、`messages`、`account-operations` 共 6 域 26 个白名单动作，见 `docs/sidecar-protocol.md` 与 `sidecars/native_core/`）。
- 本轮扩展：`favorites media`（收藏附件读取）、`favorites add-text`/`add-message`（收藏文字或聊天消息）、`messages transcribe`（语音转文字）、`translate`（消息翻译/清除）、`article`（公众号文章 Markdown）与 `reminders`/`reminder-add`/`reminder-remove`（消息提醒）；写动作仍经过核心审计/幂等/unknown 保护，不开放转账收款、自动支付、小程序解包或任意 argv 透传。
- 消息方向归一化：发送者 ID（`senderId`）等于当前账号 `wxid` 即视为本账号发出，手机/其他设备发出的消息与 sidecar 回声一致归类为 `direction=out`；数据库 schema v17 修复历史 `is_self=1, direction=in` 记录。
- 朋友圈媒体：原图不可缓存时回退缩略图，失败时透明紧凑占位；Web 使用多列瀑布流、卡片高度随内容自适应。

### 2.4 存量数据兼容

- 迁移到自有路径后，内核以自有 AES-GCM AAD 域写入新记录；旧登录态加密记录保留**只读 AAD 域回退**（不降低认证强度），确保迁移不丢失登录与历史媒体。
- 账号 registry/control 数据库中固化的旧绝对路径已事务迁移为 `~/.local/share/wx-bridge/native-core/data`；旧数据目录不再保留软链。

## 3. 构建、探测与验证

```bash
# 仅用仓库内 native-core 源码编译并安装（需要 Rust ≥1.93.1、cmake）
bash scripts/build-native-core.sh
# 只构建不安装并对已有服务生效：安装后执行 wx-bridge down && wx-bridge up
WX_BRIDGE_NATIVE_BUILD_ONLY=1 bash scripts/build-native-core.sh

# 协议单测（验证 opcode 4 编码）
RUSTUP_TOOLCHAIN=1.99.0 cargo test --manifest-path native-core/Cargo.toml -p wechat-protocol \
  send_and_accept_use_different_ticket_fields_and_only_one_scene

# 安全只读探测（只使用无效 request ID，不打印 token/响应正文）
python3 scripts/probe-native-protocol.py \
  --wx-bin "$HOME/.local/share/wx-bridge/native-core/wx" \
  --token-file "$HOME/.config/wx-bridge/secrets/agent.token" --account wxbridge
```

线上验证：自有内核 `wx-bridge-native 1.0.0` 已构建安装并重启，账号在线，Sidecar Protocol v1.1 与 `/api/social/capabilities` 返回 `friendRequestRemoteReject:true`；无效 request ID 的 `/reject` 返回 400 `invalid_contact_request_id`，`/cancel` 仍为 404；只读社交域与消息同步正常，核心 schema 17。

**验证边界**：没有对真实微信服务器完成一次“真实待处理申请被成功拒绝”的实机验收（需要第二个可控微信账号发一笔申请）；已覆盖的是协议编码单测、内核编译、daemon 路由/准入探测、bridge 真实/回退/未知状态自动化测试。取消仍仅本地；真实 reject 成功路径可在有第二测试账号后通过 `POST /api/friend-requests/{id}/reject` 复验。

## 4. 回滚

升级前备份保留在 `/tmp/`（仅本机，不入库）：旧控制面数据库备份、旧二进制备份与旧 profile 数据备份；内核源码、补丁历史与构建脚本可随时从 git 历史恢复。生产目录为 `~/.local/share/wx-bridge/native-core/`，核心状态为 `~/.local/state/wx-bridge/` 与 `~/.local/share/wx-bridge/core/`。
