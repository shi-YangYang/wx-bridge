# Roadmap — wx-bridge

> 本文件记录阶段路线；具体交付与验收以 `specs/` 下各 Spec 为准。

## Phase 0 — 调研与选型（2026-12-24，已完成）

- 盘点 Wechaty、WeChatFerry、wxauto、WeChatPadPro/GWPad、Gewechat、WeChatTweak 的状态与路线。
- 结论：无单一方案同时满足「2026 年可用 + 开源免费 + macOS 可测」；采用核心与传输解耦的 sidecar 架构。详见 `docs/research.md` 与 `.ai/decisions/0001`。

## Phase 1 — MVP：个人微信机器人桥（当前，Spec-001）

- 核心服务：Fastify + node:sqlite；账号、联系人、消息、规则、outbox、风控事件、令牌、Webhook。
- 发送治理：profiles（稳健/均衡/自定义）、回复窗口、免打扰、养号爬坡、重复与群发拦截、指数退避熔断。
- 传输：Sidecar HTTP/SSE 适配器 + Mock 适配器（开发/测试）；Python 版 Windows wxauto sidecar 参考实现。
- Bot 接入：REST Bot API（Bearer 令牌）+ 签名 Webhook 回调。
- 中文管理控制台：登录、概览、消息、自动回复、发送队列、风控中心、账号、接入。
- 质量：服务端自动化测试、管理端构建、独立验收、部署文档与真实设备测试手册。

## Phase 2 — 产品化（后续，未进入当前 Spec）

- 富媒体消息（图片/文件/引用）与对应分类型限额。
- 更多 sidecar 参考实现（Wechaty Puppet Service、GWPad 协议 API）。
- 规则导入导出、模板变量扩展、AI 回复接入示例（通过 Webhook 外部服务）。
- 多账号配额总览与通知渠道（邮件 / Webhook 告警）。

## Phase 3 — 生态扩展（后续）

- OneBot v11 兼容网关、插件 SDK。
- 可选的独立 sidecar 主机心跳与远程运维。

## 待确认事项

- 真实微信账号实测需要一台已登录 Windows 微信的机器（或用户授权 macOS 自动化权限）；当前环境仅完成模拟与协议级验证，记录在 `docs/real-device-test.md`。
