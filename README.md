# wx-bridge

English | [简体中文](README.zh-CN.md)

<p align="center">
  <img src="docs/assets/banner.svg" alt="wx-bridge — a self-hosted personal WeChat automation bridge" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Proprietary-0c6f52.svg" alt="License: wx-bridge Proprietary License"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%E2%89%A524-0c6f52.svg" alt="Node.js >= 24"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/version-0.1.0-0c6f52.svg" alt="Version 0.1.0"></a>
</p>

<p align="center">
  <a href="#features">Features</a> · <a href="#architecture">Architecture</a> · <a href="#quick-start">Quick start</a> · <a href="#model-and-agent-configuration">Agent setup</a> · <a href="#verification-and-limits">Verification</a> · <a href="#documentation">Documentation</a>
</p>

**wx-bridge** is a self-hosted, auditable bridge for a personal WeChat account that runs on your own server. WeChat transport stays inside a small sidecar and an in-repo native protocol kernel, while sync, automatic replies, a server-side Agent, governed outbound sending, Bot API / webhooks and OneBot v11 sit behind one Node.js core.

> Unofficial project, not affiliated with Tencent or WeChat. Use it only for accounts you are authorized to manage and in compliance with applicable laws and platform rules.

## Features

- **One governed outbound path** — rule replies, commands, Agent runs, CLI, API and console sends all pass through `outbox → SendScheduler → SendGovernor → sidecar`. Frequency limits, minimum gaps, quiet hours, risk pausing (1h → 4h → 16h → 24h) and manual pause are decided centrally with auditable delivery reasons. Content length, media paths and file signatures are validated on enqueue; duplicate content and cross-conversation broadcasts are not hard-blocked.
- **Server-side Agent** — built-in OpenAI-compatible and mock providers, per-conversation history, run records and message timelines. Ships 33 tools, 32 enabled by default (`bash` is opt-in): file/web tools, WeChat messages and media, stickers, chat state, group members, profile/memories, plus contacts, friend requests, Moments, groups and native extension protocols. Supports multimodal images and replay of recent historical images.
- **Built-in subscriptions and model selection** — the console's API Key page includes OpenCode Go, Aliyun Token Plan, Aliyun Coding Plan, Zhipu GLM Coding Plan, OpenRouter and a custom endpoint. Test connections, fetch model catalogs and reasoning efforts automatically, and apply a model to the Agent. Model and API settings live only on this page.
- **Social extensions** — end-to-end contacts, labels, friend requests, Moments and groups, with explicit action allowlists, `social_actions` auditing/idempotency, SSE refreshes, a Moments masonry feed and media viewer, and focused group settings dialogs. Remote writes with uncertain outcomes are never blindly retried.
- **Management console** — React 19 + Ant Design SPA with a deep indigo sidebar and full-bleed cool white canvas, separated by fine rules instead of card containers. Includes Overview, Messages, Outbox, Accounts, the four Social pages, and API Key, Agent Settings, Reply Management and Risk Center under Settings. Outbox previews messages in their actual image/sticker/file format; Risk Center keeps only quiet hours and "group replies require @" as configurable protections.
- **Open integrations** — `/api/v1` Bot API (bearer tokens, idempotency keys), `message.inbound` / `risk.triggered` webhooks (HMAC-SHA256, backoff retries), and a built-in OneBot v11 gateway (HTTP API, forward/reverse WebSocket).
- **Self-hosted, local data ownership** — Node.js 24 + TypeScript + Fastify 5 + built-in `node:sqlite` (WAL, foreign keys, schema v17). Messages, rules, queues, Agent sessions, user profiles/memories, webhooks and social audit logs live in your self-hosted SQLite database; the native kernel and login state live in private XDG directories on the server.

## Architecture

```text
CLI / console / Bot API / OneBot v11 / webhooks
                       │
                       ▼
               Fastify core (server/)
    MessageService · RuleService · CommandService · AgentService
                       │
                       ▼
          OutboxService.enqueue ─▶ outbox (SQLite)
                       │
             SendScheduler ─▶ SendGovernor
             rates / gaps / quiet hours / reply TTL / risk pause
                       │
                       ▼
              Adapter (sidecar) ─▶ native protocol kernel ─▶ WeChat
```

| Directory | Responsibility |
| --- | --- |
| `server/` | Fastify core: messaging, outbox, rules, risk governance, Agent, Bot API, OneBot and webhooks |
| `web/` | React management console; production serves `web/dist` from the core |
| `sidecars/native_core/` | Python stdlib sidecar implementing Sidecar Protocol against the native kernel |
| `native-core/` | In-repo Rust protocol kernel (`wx-bridge-native`): protocol, daemon and `wx` CLI |
| `cli/` | Server-oriented `wx-bridge` terminal entry: login, three-service process control, sends, messages, users, rules, Agent and logs |
| `scripts/` | Native kernel build, demo environment and sidecar smoke scripts |

There is only one send path: adapters only transport, routes only validate input and call services, and domain state, pacing decisions and writes belong to their own services, `SendGovernor` and SQLite repositories. See [Architecture](docs/architecture.md) for the full design.

## Quick start

Requires Node.js ≥ 24 and npm. Real WeChat use also needs Python 3 and the locally built Rust native kernel (verified on macOS arm64). Services bind to `127.0.0.1` by default and run on a headless server.

### The only startup command: `npm run dev`

```bash
npm install
bash scripts/build-native-core.sh   # once, if the native kernel is not installed yet
npm run dev
```

`npm run dev` is the single entry point for the real full stack:

1. Automatically rebuilds the latest `web` + `server` artifacts.
2. Runs the CLI login flow: reuses an existing saved WeChat login when valid; otherwise opens the one-time QR login page (`127.0.0.1:18992`) and prints its URL/QR path.
3. Starts the native kernel daemon (`127.0.0.1:18990`), native_core sidecar (`127.0.0.1:18991`), core (`127.0.0.1:8789`) and Vite console (`127.0.0.1:5173`, proxying `/api` and `/api/events` to the same core).
4. On `Ctrl+C` / `SIGTERM`, stops Vite and shuts down all three services in order.

Open **http://127.0.0.1:5173** for the development console. The same core also serves the freshly built console at **http://127.0.0.1:8789**. Login state, SQLite data, configuration and logs live under the CLI XDG directories (`~/.config/wx-bridge`, `~/.local/share/wx-bridge`, `~/.local/state/wx-bridge`). The repository-level `./data` and the former standalone `:8787` development core are no longer used; `npm start` is disabled and exits with a pointer to `npm run dev`.

**Headless QR login:** the one-time login page only listens on `127.0.0.1:18992`. Forward it over SSH from your workstation, or copy the saved QR image from the server:

```bash
ssh -N -L 18992:127.0.0.1:18992 user@server   # run locally, then open http://127.0.0.1:18992
scp user@server:~/.local/state/wx-bridge/login/qr.png ./   # or copy the QR image locally
```

Never expose `18990` (native kernel), `18991` (sidecar) or `18992` (login page) to the public internet. For remote operations, `npm run cli -- status --json`, `doctor`, `send`, `messages`, `users`, `rules`, `agent`, `onebot` remain available as management commands for the same stack; see the [CLI guide](cli/README.md). Prefer this unified entry point on both local machines and servers; do not launch workspace dev servers (`-w server` / `-w web`) or standalone cores alongside it.

### Tests and checks

```bash
npm test             # server tests
npm run test:cli     # CLI tests
npm run typecheck    # server + web type checks
```

## Model and Agent configuration

Configure models from the console:

1. Open **Settings → API Key**, choose a built-in subscription or **Custom**, and enter the API key.
2. Test and save the connection. The model catalog is fetched automatically; OpenCode Go and OpenRouter also expose reasoning-effort levels.
3. Pick a model and effort, then click **Apply to Agent**.
4. In **Settings → Agent Settings**, edit the system prompt, run parameters (temperature, max tool steps, history limit, max output tokens) and enabled tools.

Environment variables are also supported as a fallback:

```bash
WX_BRIDGE_AGENT_ENABLED=1
WX_BRIDGE_AGENT_PROVIDER=openai
WX_BRIDGE_AGENT_BASE_URL=https://api.deepseek.com/v1
WX_BRIDGE_AGENT_MODEL=deepseek-chat
WX_BRIDGE_AGENT_API_KEY="<your model API key>"
```

Other useful variables: `WX_BRIDGE_AGENT_TOOLS` (empty = default 32 tools, `all` enables `bash`, or a comma-separated list), `WX_BRIDGE_AGENT_WORKSPACE`, `WX_BRIDGE_AGENT_HISTORY_LIMIT`, `WX_BRIDGE_MEDIA_MAX_BYTES`. See [.env.example](.env.example), the [Agent guide](docs/agent.md) and [Deployment](docs/deployment.md) for the full set.

Tool descriptions are concise, plain-English purpose statements. Send tools clearly say they only queue messages for automatic paced delivery, so the Agent does not resend after a queued result; internal implementation terms and short-window quota numbers are kept out of model-facing descriptions. A final assistant reply is delivered automatically to the current chat.

## Open interfaces

- **Bot API** — `POST /api/v1/messages` with a Bearer token and `Idempotency-Key`. Successful enqueue returns `202` with an outbox record; paused or disabled accounts return `409`.
- **Webhooks** — `message.inbound` and `risk.triggered`, with `X-WxBridge-Signature: sha256=...`, `X-WxBridge-Timestamp` and `X-WxBridge-Event` headers.
- **OneBot v11** — run `npm run cli -- onebot --show-token` for addresses and tokens. Supports `send_private_msg` / `send_group_msg` / `send_msg` with text, at, reply, image, file, record and video segments; every send action still queues through the governed outbound path. See the [OneBot guide](docs/onebot.md).

## Verification and limits

| Check | Result |
| --- | --- |
| Server tests | **119 / 119** passing (`npm test`) |
| CLI tests | **32 / 32** passing (`npm run test:cli`) |
| Native sidecar tests | **28 / 28** passing (`cd sidecars/native_core && python3 -m unittest test_sidecar.py`) |
| Type check and build | `npm run typecheck` and `npm run build` passing |

Verified on a real WeChat account on macOS arm64: QR login, governed outbound sending, echo ingestion, a real private message triggering an automatic reply, CLI sends and login reuse across restarts, read-only OneBot v11 calls, image/file delivery and multimodal Agent follow-ups. Group @/command triggers, offline/reconnect/circuit-breaker/session-expiry drills, OneBot sends to a real contact and Agent replies triggered by inbound from another account remain covered by automated tests only. Steps and records are in [Real-device testing](docs/real-device-test.md).

Send governance uses heuristic pacing based on frequency, gaps and behaviour. It **cannot guarantee** that an account will not be restricted or banned. Start with a secondary account and tune for your own usage.

## Documentation

| Document | Contents |
| --- | --- |
| [CLI guide](cli/README.md) | Login, process control, sends, messages, profiles, rules, Agent, OneBot |
| [Architecture](docs/architecture.md) | Components, data flows, state machines, tables and HTTP API |
| [Server-side Agent](docs/agent.md) | Providers, sessions, tool descriptions, APIs and limits |
| [Anti-ban and send governance](docs/anti-ban.md) | Pacing, protection rules, delivery hardening and limits |
| [OneBot v11](docs/onebot.md) | HTTP/WS endpoints, events, actions, ID mapping and limits |
| [Sidecar Protocol](docs/sidecar-protocol.md) | Sidecar contract and integration details |
| [Native kernel](docs/native-core-protocol.md) · [sidecar guide](sidecars/native_core/README.md) | Rust kernel, extensions, build and login probes |
| [Deployment](docs/deployment.md) | Unified `npm run dev` entry, systemd, reverse proxy, backup/restore and troubleshooting |
| [Real-device testing](docs/real-device-test.md) | Done/not-done checklist, procedures and acceptance records |
| [Research](docs/research.md) | Background and trade-offs for personal WeChat automation |

## Development and tests

```bash
npm run dev            # single entry: real full stack + core :8789 + Vite console :5173
npm run build          # build web and server
npm run typecheck      # type-check server and web
npm test               # server tests
npm run test:cli       # CLI tests
npm run smoke:sidecar  # sidecar protocol smoke test
```

Issues and pull requests are welcome. Never include real credentials, sidecar API keys, admin tokens, database files or chat logs in issues, logs or commits.

## License

[wx-bridge Proprietary License](LICENSE) © 2026 小洋 / wx-bridge project. All rights reserved.

The initial implementation of `native-core/` is based on MIT-licensed code; original notices are retained in [`native-core/LICENSE`](native-core/LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). npm dependencies and other third-party components remain under their own licenses.
