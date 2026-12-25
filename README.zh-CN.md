# wx-bridge · 微信桥

[English](README.md) | 简体中文

<p align="center">
  <img src="docs/assets/banner.svg" alt="wx-bridge 微信桥 — 自托管的个人微信机器人桥" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Proprietary-0c6f52.svg" alt="License: wx-bridge 自有许可"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%E2%89%A524-0c6f52.svg" alt="Node.js >= 24"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/version-0.1.0-0c6f52.svg" alt="Version 0.1.0"></a>
</p>

wx-bridge（微信桥）是一个自托管的个人微信机器人桥接服务：把微信账号的自动收发、关键词自动回复、发送队列与风控治理，做成像 QQ 机器人框架一样可编程的东西，并自带一个中文管理控制台。

它不依赖官方 clawbot，也不在核心里实现任何微信协议：微信传输由 **sidecar** 负责。原生适配器使用 MIT 开源的 [Agent WeChat](sidecars/agent_wechat/README.md) Rust 协议 daemon（不需要官方桌面客户端、不走付费协议网关）；旧的 wxauto 适配器继续支持已登录的 Windows 微信桌面客户端。核心通过稳定的 **Sidecar Protocol**（HTTP + SSE）统一管理账号、消息、规则、队列与防封策略。外部机器人可以用 Bot API 主动发送，用带 HMAC 签名的 Webhook 接收入站消息与风控事件。

> **使用前须知**：项目处于 v0.1.0。核心、控制台与协议层已通过自动化测试。2026-12-25 已在 macOS arm64 上完成原生 Agent WeChat 路径的扫码登录、账号上线、经发送队列的真实主动发送、SSE 回声入库，以及另一微信账号私聊入站 `ping` 命中规则后经 Governor 自动回复的真实闭环；已执行与待执行的真实账号检查项以[真实设备测试手册](docs/real-device-test.md)为准。请先在测试账号上验证。防封策略是经验规则，**不保证账号不被限制或封禁**，详见[防封说明](docs/anti-ban.md)。

## 它能做什么

- **自动回复**：完全匹配、包含、前缀、正则、任意消息；按优先级回退；冷却、每日上限、每会话一次；模板变量 `{{nickname}}`、`{{account}}`、`{{time}}`；群聊默认需要 @ 机器人。
- **像 QQ 机器人一样接入**：`/api/v1` Bot API（Bearer 令牌，支持幂等键）+ `message.inbound` / `risk.triggered` Webhook（HMAC-SHA256 签名、自动退避重试、投递记录）。
- **防封发送治理**：所有外发必须经过 outbox → Governor；三级频率限额、会话间隔与回复窗口、拟人打字延迟与随机抖动、免打扰时段、新号养号爬坡、重复内容与跨会话群发拦截、风控熔断（1h → 4h → 16h → 24h）与随时暂停。
- **中文管理控制台**：概览、消息、自动回复、发送队列、风控中心、账号、接入。
- **可审计**：每条外发都有状态与原因；风控事件、Webhook 投递、消息历史保存在本地 SQLite。

## 快速开始

需要 Node.js ≥ 24（Docker 方式只需要 Docker）。

### 方式一：Docker

```bash
docker compose up -d --build
docker compose exec wx-bridge cat /data/admin-token.txt
# 打开 http://127.0.0.1:8787 ，粘贴管理令牌登录
```

### 方式二：从源码

```bash
npm ci
npm run build
npm start          # http://127.0.0.1:8787 ，首次启动生成 data/admin-token.txt
```

### 看一眼效果（演示模式）

```bash
npm run build && npm run demo   # 使用 .demo-data/，创建模拟账号与示例数据并自动模拟入站消息
```

演示模式会打印控制台地址与管理令牌；按 Ctrl+C 结束。它只使用本地模拟适配器，不会连接微信。

### 接入真实微信

1. **原生协议（推荐，macOS/Linux/Windows）**：通过我们这个 sidecar 使用 MIT 开源的 Agent WeChat `wx` daemon，不需要官方客户端、RPA/Hook 或付费协议服务：
   ```bash
   bash scripts/install-agent-wechat.sh
   # 先启动 `wx serve`、创建账号槽位并扫码登录，再启动 sidecar
   python3 sidecars/agent_wechat/agent_wechat_sidecar.py \
     --wx-bin "$HOME/.local/share/wx-bridge/agent-wechat/wx" \
     --token-file "<wx-api.token>" --account wxbridge \
     --port 8791 --api-key "<随机长密钥>"
   ```
   固定版本 v4.15.0 的下载校验、daemon、扫码登录与 sidecar 步骤见 [sidecars/agent_wechat/README.md](sidecars/agent_wechat/README.md)。Windows 桌面客户端旧适配器仍保留在 [sidecars/wxauto/README.md](sidecars/wxauto/README.md)（`python wxauto_sidecar.py --wxauto-module wxautox --chats "文件传输助手,测试群" --port 8790 --api-key "<密钥>"`）。
2. 在控制台「账号 → 添加账号」选择 **Sidecar HTTP**，填写 sidecar 地址与 API Key；账号显示在线即接入成功。
3. 在「自动回复」创建一条规则，用另一个微信给机器人发消息；或在「接入」创建 Bot API 令牌让外部机器人发送。
4. 真机完整验证步骤与记录模板：[docs/real-device-test.md](docs/real-device-test.md)。

## Bot API 示例

```bash
# 在控制台「接入 → Bot API 令牌」创建令牌（明文只显示一次）
curl -X POST http://127.0.0.1:8787/api/v1/messages \
  -H "Authorization: Bearer wxbr_..." \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1001-reply" \
  -d '{"conversationId":"wxid_friend","text":"你的订单已发货"}'
```

消息不会直发，而是进入发送队列（返回 202 + outbox 记录），由 Governor 按额度、间隔与免打扰时段决定投递时间；被重复/群发守卫拦截时返回 429，账号暂停或停用时返回 409。

入站消息与风控事件的 Webhook 请求头带 `X-WxBridge-Signature: sha256=HMAC_SHA256(secret, timestamp + "." + rawBody)`、`X-WxBridge-Timestamp` 与 `X-WxBridge-Event`；详细格式见 [Sidecar Protocol](docs/sidecar-protocol.md) 与[架构说明](docs/architecture.md)。

## 文档

- [方案调研与选型](docs/research.md)：2026 年个人微信机器人生态现状与取舍
- [架构说明](docs/architecture.md)：组件、数据流、状态机、数据表、API 一览
- [防封与发送治理](docs/anti-ban.md)：策略数值、判定顺序、熔断、最佳实践与局限
- [Sidecar Protocol v1](docs/sidecar-protocol.md)：如何实现或接入自己的 sidecar
- [部署与运维](docs/deployment.md)：Docker、systemd、反向代理、备份、排障
- [真实设备测试手册](docs/real-device-test.md)：验证状态、操作步骤与记录模板
- [Agent WeChat 原生协议 sidecar](sidecars/agent_wechat/README.md)：固定版本 MIT Rust 协议 daemon、安装/扫码登录与适配器说明
- [wxauto sidecar](sidecars/wxauto/README.md)：Windows 适配器使用说明

## 开发与测试

```bash
npm run dev          # 服务端 :8787 + Vite :5173
npm test             # 服务端自动化测试（node:test + tsx，46 项）
npm run typecheck    # server + web 类型检查
npm run build        # 构建 web 与 server
cd sidecars/wxauto && python3 -m unittest -v test_sidecar.py   # sidecar 单测（9 项）
cd sidecars/agent_wechat && python3 -m unittest -v test_sidecar.py  # 原生协议 sidecar 单测（13 项）
```

规格驱动的项目结构（`constitution/`、`specs/`、`.ai/`）见仓库根目录 [AGENTS.md](AGENTS.md)；当前 Spec 为 [`specs/spec-001-wx-bridge-core/`](specs/spec-001-wx-bridge-core/spec.md)。

## 贡献与安全

- 欢迎提交 Issue / PR 改进协议、规则引擎与新的 sidecar 参考实现。
- 请勿在 Issue、日志或提交中附带真实的 Bot 令牌、Webhook 密钥、sidecar API Key、数据库文件或聊天记录。
- 这是非官方项目，与腾讯 / 微信无关；请遵守适用法律与平台规则，仅用于你本人有权管理的账号与场景。

## 许可证

[wx-bridge 自有许可协议](LICENSE) © 2026 小洋 / wx-bridge 项目。保留所有权利。

第三方组件仍适用其各自许可：由 [`scripts/install-agent-wechat.sh`](scripts/install-agent-wechat.sh)
下载的 Agent WeChat daemon 归其作者所有并采用 MIT 许可（见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）；
npm 依赖保留各自包内的许可文件。
