# 真实微信设备测试记录与操作手册

本文档记录 wx-bridge 在真实微信账号上的验证状态、当前环境无法完成的部分，以及在具备 Windows + 微信环境时的完整测试步骤。

## 1. 当前状态（2026-12-24）

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| 真实微信账号收发消息 | **未执行** | 开发机为 macOS，缺少已授权的 Windows + wxauto 环境；且本机桌面控制授权未获得（见下） |
| 桌面控制授权（Computer Use） | 未获得 | 对微信的 CUA 访问审批超时：首次 `APP_ACCESS_TIMED_OUT`；在用户要求真实测试后由主控于 2026-12-24 晚再次申请，审批请求仍超时无响应（`APP_ACCESS_TIMED_OUT`），按规则不再重试 |
| AppleScript 探测 | 无响应 | `osascript` 询问微信窗口的进程在 60 秒内没有返回，已终止；不再尝试系统级 UI 脚本 |
| 协议层端到端（Node 核心 ⇄ Python sidecar，mock 驱动） | **已通过** | 见第 2 节 |
| 协议层端到端（Node 核心 ⇄ 测试用假 sidecar，HTTP+SSE） | **已通过** | `server/test/sidecar.test.ts` 4 项 + `rework.test.ts` 风控双通道组合用例 |
| 核心业务端到端（mock 适配器 + 假时钟） | **已通过** | 46 项服务端测试（含返工后新增的 10 项回归测试） |
| 管理控制台交互（无头 Chrome + Playwright） | **已通过** | 登录、发消息、建规则/试跑/删除、队列筛选、账号弹窗、暂停/恢复、模拟风控与恢复、限额抽屉、创建令牌、添加 Webhook 并验证投递抽屉；控制台 0 报错 |
| Windows wxauto sidecar 真机 | **未执行** | 代码与单测已就绪（9 项 Python 单测），需在 Windows 上按第 4 节验证 |

> 返工说明：首轮独立验收（见 `specs/spec-001-wx-bridge-core/acceptance-round1.md`）发现的协议/状态机缺陷已修复并通过新增回归测试，汇总见 `specs/spec-001-wx-bridge-core/rework.md`；真机未执行的结论不变。

### 探测到的事实

- 开发机：macOS 26.4（arm64），Node v24.24.0，npm 11.x，Docker 29.7.2，Python 3.9.6。
- `/Applications/WeChat.app` 已安装且进程在运行：版本 **4.2.1**（`CFBundleShortVersionString`）。
- 未安装 wxauto / wxautox；wxauto v4 需要官网激活码，wxauto 3.9.x 需要对应版本 Windows 微信客户端，macOS 无法运行。

### 为什么没有「换个工具继续控制本机微信」

- Computer Use 的微信访问审批超时意味着未获授权；按工具规则不能在未授权应用上重试或改用脚本绕过。子 Agent 曾尝试对微信调用 CUA 时得到 `APP_APPROVAL_UNAVAILABLE`（需主控在会话内获批）；主控随后亲自发起 `cua.getApp('com.tencent.xinWeChat')` 审批请求，仍超时未获响应。若需在本机做真实测试，请在下一次 CUA 弹出「微信」访问审批时点击允许（该审批只能由用户完成），再按第 4 节在测试会话/账号上验证；本项目不会用 AppleScript/osascript 等脚本绕过未获批的桌面控制。
- 参考 sidecar 基于 wxauto，只能在 Windows 上工作；wxauto 公开文档明确不提供协议破解、Hook 或验证码绕过。
- WeChatPadPro/GWPad 等协议 API 需要厂商 Access Token，Gewechat 已停止维护，WeChatFerry 仓库已归档（见 [research.md](research.md)）。没有可在本机直接接入的真实协议路径。

## 2. 已执行的跨进程协议联调（mock sidecar）

命令（在开发机 macOS 上实际执行）：

```bash
# 核心（:8788，写入 /tmp/wxbridge-cross）
WX_BRIDGE_PORT=8788 WX_BRIDGE_DATA_DIR=/tmp/wxbridge-cross \
WX_BRIDGE_ADMIN_TOKEN=cross-test-admin-token-123456 \
WX_BRIDGE_LOG_LEVEL=warn NODE_ENV=production node server/dist/index.js

# Python sidecar（mock 驱动，:8790，带鉴权）
python3 sidecars/wxauto/wxauto_sidecar.py --driver mock --port 8790 --api-key cross-key
```

通过管理 API 创建账号（`adapter=sidecar`，`baseUrl=http://127.0.0.1:8790`，`apiKey=cross-key`）并添加任意消息规则后，重启 sidecar 并附带 `--mock-greeting`：

- 账号自动上线，读到 `wxid=wxid_sidecar_mock`、`nickname=mock-sidecar`；
- Python sidecar 通过 SSE 推送的入站消息 `sidecar mock 已启动` 被 Node 核心接收并入库；
- 自动回复规则命中，回复 `pong from bridge` 入队（带拟人延迟），约 1.2 秒后经调度器调用 Python sidecar 的 `POST /messages` 发送成功；
- 结果：`messages = [('in','sidecar mock 已启动'), ('out','pong from bridge')]`；`outbox counts: sent=1`，记录 `source=rule, reason=reply, attempts=1`。

这说明「核心 → sidecar 健康检查/SSE → 入站入库 → 规则 → 队列 → 发送 → 结果落库」的跨语言链路工作正常。它没有验证 wxauto 与真实微信窗口的交互。

## 3. 真机测试前置条件

- [ ] 一台 Windows 10/11 x64 机器，已正常登录**测试用**微信桌面客户端（建议先不用主号）。
- [ ] 按 <https://docs.wxauto.org/> 安装并激活 wxauto（`wxautox`）或备好可导入的 `wxauto` 模块；记录 wxauto 与微信版本号。
- [ ] Python 3.9+；`python --version` 正常。
- [ ] 把仓库放到 Windows 机器上（或只拷贝 `sidecars/wxauto/` 与 `scripts/smoke-sidecar.mjs`）。
- [ ] 准备第二个微信账号（手机或另一台电脑）用于给机器人发测试消息。
- [ ] 核心服务（wx-bridge）已启动，管理令牌可用；核心与 Windows 机器网络互通（见 [deployment.md](deployment.md) 第 5 节）。

## 4. 真机测试步骤

每步记录「结果 / 证据（截图或日志）/ 备注」。

### A. 启动并连通 sidecar

```powershell
cd sidecars\wxauto
python wxauto_sidecar.py --wxauto-module wxautox --chats "文件传输助手,测试小号" --host 0.0.0.0 --port 8790 --api-key "<强随机密钥>"
```

在核心主机：

```bash
node scripts/smoke-sidecar.mjs --url http://<Windows-IP>:8790 --api-key "<同一密钥>"
# 期望：GET /health OK，输出 driver=wxauto 与 account.nickname
```

- [ ] 健康检查通过，返回微信昵称。
- [ ] `--listen 15` 期间用测试小号给机器人发一条消息，SSE 打印 `event: message` 且内容正确。
- [ ] 账号监听的会话名与 `--chats` 一致（微信会话显示名，不是备注名时以实际会话名为准）。

### B. 接入账号并确认状态

控制台「账号 → 添加账号」：适配器 Sidecar HTTP，地址 `http://<Windows-IP>:8790`，API Key 同上；或使用 API：

```bash
curl -X POST http://127.0.0.1:8787/api/accounts \
  -H "Authorization: Bearer <ADMIN_TOKEN>" -H "Content-Type: application/json" \
  -d '{"name":"测试小号","adapter":"sidecar","adapterConfig":{"baseUrl":"http://<Windows-IP>:8790","apiKey":"<KEY>"},"profile":"cautious"}'
```

- [ ] 账号 5 秒内变为「在线」，显示正确 wxid/昵称（若 wxauto 未提供 wxid 可为空）。

### C. 自动回复（私聊）

1. 控制台「自动回复 → 新建规则」：名称「ping」，匹配方式「完全匹配」，关键词 `ping`，回复 `pong from wx-bridge {{nickname}} {{time}}`，冷却 0、每日上限 0、优先级 10。
2. 用测试小号给机器人账号发 `ping`。

- [ ] 约 1.2–2 秒内回复 `pong from wx-bridge <你的昵称> <HH:mm>`；控制台消息页出现入站/出站气泡；发送队列显示 `已发送 · 自动回复`。
- [ ] 立即再发 `ping`：进入队列但受会话回复间隔限制（`conversation_min_interval`），约 3 秒后发送；内容含时间变化不会被重复守卫拦截。若模板完全相同，会在 10 分钟内被 `duplicate_content` 拦截（符合预期）。

### D. 群聊 @ 提及

1. 把机器人账号拉入测试群，确认 sidecar 的 `--chats` 包含该群名称并已重启。
2. 新建规则：完全匹配 `欢迎`，范围「仅群聊」，回复 `欢迎 {{nickname}}`，勾选「每个会话仅回复一次」。
3. 群内成员发送 `欢迎`（不 @ 机器人）→ 应**不回复**。
4. 群内成员发送 `@<机器人昵称> 欢迎` → 应回复 `欢迎 <发送者昵称>`；同一群再次 @ 不再回复；换一个测试群 @ 可再次回复。

- [ ] 未 @ 不回复。
- [ ] @ 后回复，@ 两人或 @ 文案不同不误触发。

### E. 主动消息与守卫

1. 控制台「消息」选择「文件传输助手」会话，发送一条普通文本（例如 `wx-bridge 主动消息测试 <时间>`）。
2. 观察微信客户端是否收到（发送到自己的文件传输助手，不打扰他人）。

- [ ] 微信收到消息；发送队列状态为 `已发送 · 主动消息`。
- [ ] 短时间内再次发送**完全相同**内容 → 控制台提示被拦截、队列出现 `已拦截 · duplicate_content`，微信未收到第二条。
- [ ] 夜间（23:00–07:30）发送主动消息 → 队列显示 `免打扰时段，延迟发送`，次日 07:30 后实际收到（可选，或临时把免打扰窗口改到最近几分钟验证）。

### F. 离线、重连与重启恢复

1. 在 sidecar 窗口按 Ctrl+C；控制台账号应变「离线」。从控制台发一条消息 → 队列显示 `适配器离线，等待重连`。
2. 重新启动 sidecar → 账号恢复「在线」，等待中的消息在节奏允许后发出。

- [ ] 离线/上线状态切换正确。
- [ ] 重启 sidecar 后待发消息自动发送（不是重复发送）。
- [ ] 重启 wx-bridge 核心服务：队列无卡在 `发送中` 的记录；已发送的不重发；未发送的继续排队。

### G. 风控信号与熔断（谨慎）

真实设备上不要主动触发微信风控。可做以下安全替代验证：

- 在测试环境（`npm run demo` 或 `WX_BRIDGE_ENABLE_DEV_ROUTES=1` + mock 账号）调用 `POST /api/dev/accounts/:id/risk {"type":"verification_required"}`，确认控制台账号变「风控暂停」、事件记录、恢复流程正常（自动化测试已覆盖）。
- 真机上如微信弹出验证/限制提示：sidecar 的 `classify_exception` 应返回 `risk`，账号在控制台应自动变为「风控暂停」并停止发送；人工完成验证后在控制台点「恢复发送」。

- [ ] 如真机出现验证提示，已按预期熔断并人工处理（没有则记录“未触发”）。

### H. 登录失效（`session_expired`）

- 在测试小号上退出桌面微信或让会话失效：sidecar 应上报 `session_expired`（或在 `/messages` 中返回 `offline`），账号变「离线」并显示原因；重新扫码登录后恢复在线。

- [ ] 行为符合预期（若 wxauto 版本没有可检测的会话失效信号，记录为已知限制）。

## 5. 记录模板

```markdown
### 真机测试记录（YYYY-MM-DD）

- 测试人 / 测试账号：____
- Windows 版本：____ ｜ 微信客户端版本：____ ｜ wxauto/wxautox 版本：____ ｜ Python：____
- wx-bridge 版本 / 提交：____

| 步骤 | 结果（通过/失败/未触发） | 证据 | 备注 |
| --- | --- | --- | --- |
| A health + SSE 收消息 |  |  |  |
| B 账号上线 |  |  |  |
| C 私聊自动回复 |  |  |  |
| D 群聊 @ 提及 |  |  |  |
| E 主动消息 + 重复拦截 |  |  |  |
| F 离线/重连/重启恢复 |  |  |  |
| G 风控熔断 |  |  |  |
| H 会话失效 |  |  |  |

发现的问题与复现步骤：
```

## 6. 判定标准

- A–F 全部通过才建议在重要账号使用；G/H 若受 wxauto 能力限制未能验证，应在验收记录中列为已知限制，不影响软件层面验收，但上线风险由使用者承担。
- 任一失败请在仓库 Issue 或验收记录中附日志、wxauto/微信版本与复现步骤。
- 清理：测试结束后在控制台停用测试账号，停止 sidecar；测试用的规则与测试消息仅存在于本地数据目录，不随仓库提交。
