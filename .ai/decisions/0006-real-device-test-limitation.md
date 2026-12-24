# Decision 0006 — 真实微信链路未在本机实测：范围与交付约定

## Context

用户允许控制本机电脑做真实消息测试。开发机为 macOS 26.4（arm64），`/Applications/WeChat.app` 4.2.1 正在运行，但：

- Computer Use 对该应用的访问审批超时（`APP_ACCESS_TIMED_OUT`，未获授权，按规则未重试）；
- AppleScript 查询微信窗口 60 秒无响应，已终止；不再尝试脚本化 UI 控制；
- 参考 sidecar 依赖 Windows 微信桌面 + wxauto（macOS 不可用、未安装且 v4 需要激活码）；
- 其它协议方案要么停更归档、要么需要厂商 Access Token（见 `docs/research.md`）。

## Decision

1. 不在本机尝试绕过授权或改用非授权手段控制微信；本机不执行真实微信账号的收发测试。
2. 用三类证据替代并如实记录：
   - 服务端自动化测试（首轮 36 项；两轮返工后 46 项，含规则、@ 边界、队列、Governor、Bot API、Webhook 重启恢复、Sidecar 适配器、认证）；
   - Python sidecar 单测（首轮 8 项；返工后 9 项）+ **Node 核心 ⇄ Python sidecar（mock 驱动）跨进程联调**；
   - 无头浏览器对生产构建的完整交互流程验证（各页面 CRUD、发送、风控暂停/恢复、Webhook 投递）。
3. 交付 Windows wxauto 参考 sidecar（代码 + 单测 + 联调脚本 `scripts/smoke-sidecar.mjs`）与可执行的真机测试手册 `docs/real-device-test.md`，由用户在真实环境完成最终验证。
4. 所有面向用户的文档（README、Spec 验收、最终交付）必须明确披露「真实微信链路未在本机验证」，不得暗示已实测。

## Consequences

- 软件层面（协议、队列、UI、部署）可完整验收；真实微信账号的兼容性风险（wxauto 版本差异、Windows UI 行为）留待真机阶段暴露。
- 若未来本机获得 CUA 授权或提供 Windows 环境，按 `docs/real-device-test.md` 的 A–H 步骤补齐证据并更新本文档与验收记录。
