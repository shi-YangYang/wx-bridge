# 上游协议真实探测与原生好友拒绝补丁

记录日期：2026-12-26。目标：不把“上游 CLI 没写”直接当成“协议没有”，先用真实 daemon/二进制/源码/公开协议实现交叉验证，再把缺失能力补到可执行层。

## 1. 运行中 daemon 的真实 HTTP 探测（stock wx 4.15.0）

探测只使用不存在的 request ID / 不存在的路由 / 缺字段请求；没有对真实联系人或好友申请执行写操作。可复现脚本：[scripts/probe-agent-wechat-protocol.py](../scripts/probe-agent-wechat-protocol.py)，用法 `python3 scripts/probe-agent-wechat-protocol.py --wx-bin "$HOME/.local/share/wx-bridge/agent-wechat/wx" --token-file "$HOME/.config/wx-bridge/secrets/agent.token" --account wxbridge`（只输出状态与错误码，不打印 token 或响应正文）。

| 探测 | stock 4.15.0 实际结果 |
| --- | --- |
| `GET /health` | `200 {"status":"ok"}`（无鉴权也能读健康） |
| `GET /openapi.json`、`/docs`、`/api` 等 | 全部 `404`，daemon 不发布 OpenAPI；路由需从二进制/源码取证 |
| `GET /v1/accounts/{a}/contact-requests/{bad}` | `400 invalid_contact_request_id` |
| `POST /v1/accounts/{a}/contact-requests/{bad}/accept`（空 body） | `422 missing field expectedVersion`，证明 accept 是独立 POST 路由 |
| `GET /v1/accounts/{a}/contact-requests/{bad}/accept` | `405 Allow: POST` |
| `POST /v1/accounts/{a}/contact-requests/{bad}/reject` | `404`（stock 没有该路由） |
| `POST /v1/accounts/{a}/contact-requests/{bad}/cancel` / `decline` / `ignore` | 全部 `404` |
| `POST /v1/accounts/{a}/contact-mutations/by-idempotency-key/{key}` | `404`（该路由仅 GET） |
| `POST /v1/accounts/{a}/contact-requests`（空 body） | `422`，该路径同时是发送好友申请入口 |

## 2. 二进制与固定源码取证

- 对运行中的 `~/.local/share/wx-bridge/agent-wechat/wx` 做只读字符串提取，daemon 路由表只包含 `/contact-requests/{id}/accept`，没有 `reject`/`cancel`；`ContactMutation` 只有 `AcceptRequest`、`DeleteRequest` 等变体。
- 通过 GitHub API 锁定上游 `v4.15.0`（`0e4e249...`）并对照最新 `v4.16.0`（`7d761b35...`）：
  - `wechat-protocol/src/contact_requests.rs`：只实现 `send_contact_request_rpc`（verifyuser opcode **2**）与 `accept_contact_request_rpc`（opcode **3**）；`remove_contact_request` 是普通联系人删除（oplog CGI 681），不是拒绝申请。
  - `wechat-core/src/contact_mutation.rs`：只有 `DeleteRequest`/`AcceptRequest`/`SendRequest`；删除仅清除本地 `FMessageTable`，不会向微信服务器发送拒绝。
  - 上游 PR #562 的正式描述写明：“Delete local request history; does not reject or cancel on the server.”
- 结论：**stock 二进制确实不存在可调用的远端拒绝/取消入口**，不是 CLI 帮助漏写。

## 3. 找到真实协议原语：verifyuser opcode 4

- 上游源码的 `verification()` 已具备向 `/cgi-bin/micromsg-bin/verifyuser` 发送 opcode 2/3 的能力：CGI 137，带登录 base request、operation、ticket、scene 与文本。
- 第三方原生微信协议实现（GEWE `好友请求验证` API 文档）明确指出：`opcode = 2 添加好友、3 同意好友、4 拒绝好友`；公开的旧版协议实现同样使用 opcode 4 处理拒绝。
- 因此在不伪造成功的前提下，本仓库新增上游补丁 [0001-contact-request-native-reject.patch](../patches/agent-wechat/0001-contact-request-native-reject.patch)：
  1. 协议层新增 `RejectContactRequest` 与 `reject_contact_request_rpc()`：使用收到的 ticket（字段 2）、空 content、原 scene 构造 opcode **4** 的 verifyuser 请求。
  2. 核心 `ContactMutation` 新增 `RejectRequest`：校验 `expectedVersion`、仅允许当前 `actionable` 的普通联系人申请；WeCom 申请走独立协议，未用此原语盲试。
  3. 只有微信服务端返回 base code 0 才落 `succeeded / remoteOutcome=accepted / profileProjection=complete / scope=remote_rejected`，随后删除本地申请 conversation；微信拒绝时保存 `failed / remoteOutcome=rejected`，不会降级成“本地拒绝成功”。
  4. daemon 新增真实 `POST /v1/accounts/{a}/contact-requests/{id}/reject`（admin + Idempotency-Key）；CLI 新增 `wx contacts requests reject <ID> --expected-version <V> [--idempotency-key K] [--wait N]`。
- 构建与安装：[scripts/build-agent-wechat-patched.sh](../scripts/build-agent-wechat-patched.sh) 会稀疏拉取上游 `v4.16.0`、应用补丁、编译 `wx-native`、校验 reject 子命令并原子安装；安装前会备份 stock 二进制。补丁源码及协议单测随仓库提交，二进制不入库。
- 当前线上已安装补丁构建（上游报告 `version=4.16.0`, `apiVersion=1`，带 reject），原 stock 4.15.0 备份在私有目录 `~/.local/share/wx-bridge/agent-wechat/wx.stock-4.15.0`；真实 agent 数据目录在切换前已备份到 `/tmp/wx-agent-data-backup-20261226-182705`（仅本机，不入库）。

## 4. 端到端行为与边界

- **真实远端 reject 路径**：sidecar 启动后执行一次 `wx contacts requests reject --help` 探测（不联网、不需要 token），缓存 `friendRequestRemoteReject`；`/health` 与核心 `GET /api/social/capabilities` 暴露该能力。探测为真时，`reject` 调补丁 CLI，只有成功结果才返回/持久化 `remoteApplied:true, remoteRejected:true, localOnly:false, remote_applied=1`；失败/超时按 `failed` 或 `unknown` 处理，超时同幂等键不盲目重投。
- **stock 回退路径**：没有补丁的二进制不宣称远端能力；`reject` 回退为本地删除并明确返回 `remoteApplied:false, remoteRejected:false, localOnly:true`，附 `fallbackReason=upstream_reject_unavailable_local_delete`；`friend_request_rejections.remote_applied=0`。
- **取消/忽略**：真实探测与上游协议/公开资料均未发现已证实的“撤回已发出好友申请”协议原语（微信官方产品层面也说明已发送申请不可撤回）；`cancel`/`ignore` 仍只做本地清理，明确 `remoteCanceled:false`，不向微信发送未知 opcode，避免封号/协议不兼容风险。
- **验证边界**：本机真实账号当前没有可安全操作的待处理申请，因此未对真实微信服务器成功完成一次 reject；已验证的是：补丁构建与协议 opcode 4 单测通过；线上补丁 daemon 的 `/reject` 路由存在（无效 ID 探测 stock 为 404、补丁为 400 `invalid_contact_request_id`；格式合法但不存在 ID 返回 404），只读社交域全部仍正常、账号在线、schema 16、11 个会话回复覆盖仍为 `off`；真实账号未被写入任何拒绝/接受记录。要完成实机成功路径验收，需要第二个可控微信账号发出一笔待处理申请，然后调用 `POST /api/friend-requests/{id}/reject` 或 `wx contacts requests reject`，观察微信客户端申请消失且操作结果 `remoteRejected:true`。
