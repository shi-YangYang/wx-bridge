# Decision 0001 — 核心与微信传输解耦，采用 Sidecar 协议

## Context

2026 年个人微信机器人生态被持续收紧：WeChat Web 协议基本不可用；WeChatFerry 于 2026-07 归档；Gewechat 已停止维护并转为技术归档；WeChatPadPro 演进为需要厂商 Access Token 的 GWPad；wxauto 4.0 需要购买激活码；Wechaty 本体活跃但底层 puppet 依赖第三方付费服务。没有任何单一开源方案能在 macOS 开发机上立即完成真实账号验证，同时又能长期稳定。

## Decision

wx-bridge 核心不直接实现任何微信协议或 UI 自动化，而是定义版本化的 **Sidecar Protocol v1**（HTTP + SSE）：

- sidecar 运行在微信所在环境（Windows 桌面、协议服务所在主机等），负责登录、收消息、发消息，并把风控信号上报给核心。
- 核心只依赖 `Adapter` 接口；内置 `sidecar`（HTTP/SSE）与 `mock`（开发测试）两种适配器。
- 仓库提供 `sidecars/wxauto/` 作为 Windows 参考实现（同时兼容 wxauto / wxautox 的驱动导入），以及协议冒烟脚本 `scripts/smoke-sidecar.mjs`。

备选被否决：
- 直接把 wxauto / WeChatFerry 代码嵌入核心：锁死 Windows、无法跨平台自托管、原生内核停更即失效。
- 直接对接 GWPad 等厂商 API：需要商业凭证且接口随厂商 Swagger 变动，用户条件不可控。
- macOS AppleScript UI 自动化作为内置适配器：本机 CUA 授权超时、自动化实测不可行，且 UI 自动化极度脆弱。

## Consequences

- 核心可跨平台运行与测试；真实微信能力取决于 sidecar 质量。
- 用户接入新传输只需按协议实现 3 个端点 + 1 个 SSE 流，不改核心代码。
- 需维护协议文档与兼容性约束（见 `docs/sidecar-protocol.md`）。
