# wx-bridge

English | [简体中文](README.zh-CN.md)

<p align="center">
  <img src="docs/assets/banner.svg" alt="wx-bridge — a self-hosted personal WeChat bot bridge" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Proprietary-0c6f52.svg" alt="License: wx-bridge Proprietary License"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%E2%89%A524-0c6f52.svg" alt="Node.js >= 24"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/version-0.1.0-0c6f52.svg" alt="Version 0.1.0"></a>
</p>

wx-bridge is a self-hosted bridge for personal WeChat accounts: it makes automated send/receive, keyword auto-replies, a governed outbound queue and anti-restriction controls as programmable as a QQ bot framework, with a bundled management console (Simplified Chinese UI).

It does not rely on the official clawbot and implements no WeChat protocol in the core. WeChat transport lives in a **sidecar**: the native adapter uses the MIT open-source [Agent WeChat](sidecars/agent_wechat/README.md) Rust protocol daemon (no official desktop client, no paid gateway), while the legacy wxauto adapter drives a logged-in Windows WeChat desktop client. The core talks to either over the stable **Sidecar Protocol** (HTTP + SSE) and owns accounts, messages, rules, the outbound queue and send governance. External bots can send with the Bot API and receive inbound messages or risk events through HMAC-signed webhooks.

> **Before you start**: this is v0.1.0. The core, console and protocol layer are covered by automated tests. On 2026-12-25 the native Agent WeChat path was verified on macOS arm64 for QR sign-in, account online, governed outbound send through the queue, echo ingestion over SSE, and a real private message from a peer WeChat account that triggered an auto-reply delivered through the Governor; the exact executed and still-pending real-account checks are recorded in the [real-device test runbook](docs/real-device-test.md). Validate on a test account first. Anti-restriction rules are heuristics — they **cannot guarantee** that an account will not be limited or banned. See [anti-ban](docs/anti-ban.md).

## What it does

- **Auto-reply rules**: exact, contains, prefix, regex or any-message matching; priority fallback; cooldown, daily cap and once-per-conversation limits; template variables `{{nickname}}`, `{{account}}`, `{{time}}`; group chats require an @mention by default.
- **QQ-bot-style integration**: `/api/v1` Bot API (bearer tokens, idempotency keys) plus `message.inbound` / `risk.triggered` webhooks (HMAC-SHA256 signatures, retry with backoff, persistent delivery records).
- **Send governance**: every outbound message goes through outbox → Governor — multi-level rate limits, per-conversation intervals and reply windows, human-like typing delays with jitter, quiet hours, warm-up ramp for new accounts, duplicate/broadcast blocking, a risk circuit breaker (1h → 4h → 16h → 24h) and manual pause at any time.
- **Management console**: overview, messages, rules, outbound queue, risk center, accounts and integrations.
- **Auditable**: every outbound message keeps its state and reason; risk events, webhook deliveries and message history are stored in local SQLite.

## Quick start

Requires Node.js ≥ 24 (or only Docker).

### Docker

```bash
docker compose up -d --build
docker compose exec wx-bridge cat /data/admin-token.txt
# open http://127.0.0.1:8787 and sign in with the admin token
```

### From source

```bash
npm ci
npm run build
npm start          # http://127.0.0.1:8787 ; admin token is generated at data/admin-token.txt on first start
```

### Tour with demo data

```bash
npm run build && npm run demo   # uses .demo-data/, seeds a mock account + sample data and simulates inbound messages
```

The demo prints the console URL and admin token; press Ctrl+C to stop. It only uses the local mock adapter and never connects to WeChat.

### Connect a real WeChat account

1. **Native protocol (recommended; macOS/Linux/Windows)**: use the MIT Agent WeChat `wx` daemon through our sidecar — no official client, RPA/hook or paid protocol service:
   ```bash
   bash scripts/install-agent-wechat.sh
   # start `wx serve`, create an account slot and scan the QR code (details below)
   python3 sidecars/agent_wechat/agent_wechat_sidecar.py \
     --wx-bin "$HOME/.local/share/wx-bridge/agent-wechat/wx" \
     --token-file "<wx-api.token>" --account wxbridge \
     --port 8791 --api-key "<long-random-key>"
   ```
   The pinned v4.15.0 install/checksum, daemon, QR login and sidecar steps are in [sidecars/agent_wechat/README.md](sidecars/agent_wechat/README.md). The legacy Windows client adapter remains available at [sidecars/wxauto/README.md](sidecars/wxauto/README.md) (`python wxauto_sidecar.py --wxauto-module wxautox --chats "File Transfer,Test Group" --port 8790 --api-key "<key>"`).
2. In the console, open **Accounts → Add account**, choose **Sidecar HTTP** and fill in the sidecar URL and API key. The account turns online when connected.
3. Create a rule under **Auto-reply** and message the bot from another WeChat account, or create a Bot API token under **Integrations** and let an external bot send.
4. Full real-device steps and a recording template: [docs/real-device-test.md](docs/real-device-test.md).

## Bot API example

```bash
# Create a token in the console: Integrations → Bot API tokens (plaintext is shown once)
curl -X POST http://127.0.0.1:8787/api/v1/messages \
  -H "Authorization: Bearer wxbr_..." \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1001-reply" \
  -d '{"conversationId":"wxid_friend","text":"Your order has shipped"}'
```

Messages are never sent synchronously: they enter the outbound queue (HTTP 202 + outbox record) and the Governor decides when to deliver them based on quotas, intervals and quiet hours. Requests blocked by duplicate/broadcast guards return 429; paused or disabled accounts return 409.

Webhook requests carry `X-WxBridge-Signature: sha256=HMAC_SHA256(secret, timestamp + "." + rawBody)`, `X-WxBridge-Timestamp` and `X-WxBridge-Event`. See [architecture](docs/architecture.md) and [Sidecar Protocol](docs/sidecar-protocol.md) for formats.

## Documentation

- [Research & technology choices](docs/research.md) — the 2026 personal-WeChat bot landscape and why wx-bridge is adapter-based
- [Architecture](docs/architecture.md) — components, data flow, state machines, schema, API reference
- [Anti-ban & send governance](docs/anti-ban.md) — policy values, decision order, circuit breaker, best practices and limits
- [Sidecar Protocol v1](docs/sidecar-protocol.md) — build or attach your own sidecar
- [Deployment & operations](docs/deployment.md) — Docker, systemd, reverse proxy, backups, troubleshooting
- [Real-device test runbook](docs/real-device-test.md) — current verification status, steps and recording template
- [Agent WeChat native protocol sidecar](sidecars/agent_wechat/README.md) — pinned MIT Rust protocol daemon, install/QR login and adapter guide
- [wxauto sidecar](sidecars/wxauto/README.md) — Windows adapter guide

## Development & tests

```bash
npm run dev          # server :8787 + Vite :5173
npm test             # server test suite (node:test + tsx, 46 tests)
npm run typecheck    # server + web
npm run build        # build web and server
cd sidecars/wxauto && python3 -m unittest -v test_sidecar.py   # sidecar tests (9 tests)
cd sidecars/agent_wechat && python3 -m unittest -v test_sidecar.py  # native protocol sidecar tests (13 tests)
```

The spec-driven structure (`constitution/`, `specs/`, `.ai/`) is described in [AGENTS.md](AGENTS.md); the current spec lives at [`specs/spec-001-wx-bridge-core/`](specs/spec-001-wx-bridge-core/spec.md).

## Contributing & security

- Issues and PRs that improve the protocol, rule engine or add new sidecar reference implementations are welcome.
- Never paste real bot tokens, webhook secrets, sidecar API keys, database files or chat logs into issues, logs or commits.
- This is an unofficial project, not affiliated with Tencent/WeChat. Follow applicable laws and platform rules, and only use it with accounts and scenarios you are entitled to manage.

## License

[wx-bridge Proprietary License](LICENSE) © 2026 小洋 / wx-bridge project. All rights reserved.

Third-party components remain under their own licenses: the Agent WeChat daemon downloaded by
[`scripts/install-agent-wechat.sh`](scripts/install-agent-wechat.sh) is MIT-licensed by its authors
(see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)); npm dependencies retain their package licenses.
