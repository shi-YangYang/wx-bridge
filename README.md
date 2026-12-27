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

Requires Node.js ≥ 24 and npm. Real WeChat use also needs Python 3 and the locally built Rust native kernel (verified on macOS arm64). Both the core and CLI are designed for **server deployment**: services bind to `127.0.0.1` by default and run on a headless server.

### Standard commands (aligned with AGENTS.md)

| Scenario | Commands |
| --- | --- |
| Local development | `npm install` → `npm run dev` (core :8787 + Vite console :5173) |
| Server / production | `npm install` → `npm run build` → `npm start` (core :8787, serves `web/dist`) |
| Demo | `npm install` → `npm run build` → `npm run demo` (temporary data + mock account, no WeChat) |
| Checks | `npm test`, `npm run typecheck` |

```bash
npm install
npm run build
npm start            # node server/dist/index.js, default http://127.0.0.1:8787
```

The first start generates an admin token at `<dataDir>/admin-token.txt` (mode 0600). The console's default admin password is `1234` (`WX_BRIDGE_ADMIN_PASSWORD`); API and CLI calls use the admin token. Common server variables: `WX_BRIDGE_HOST` (default `127.0.0.1`), `WX_BRIDGE_PORT` (default `8787`), `WX_BRIDGE_DATA_DIR` (default `./data`), `WX_BRIDGE_ADMIN_TOKEN`, `WX_BRIDGE_TZ`. For production use systemd or Docker behind an HTTPS reverse proxy; see [Deployment](docs/deployment.md).

### Docker

```bash
docker compose up -d --build
docker compose exec wx-bridge cat /data/admin-token.txt
```

Docker runs the core and management console only; the native kernel daemon, sidecar and CLI stay on the host. Cross-host sidecar connections must stay on a private network with the sidecar API key/TLS enabled.

### Server CLI stack (real WeChat)

The CLI and core are designed as server-side software: run them on the same server as the native kernel and sidecar, managed over SSH with no desktop browser required. The CLI launches the same `server/dist` core while also orchestrating the native daemon, sidecar and account. Its default core port is `8789` (`WX_BRIDGE_CORE_PORT`), while standalone `npm start` defaults to `8787`. Use one entry point at a time and do not share the same data directory.

```bash
# Run from the repository root on the server
npm install
npm run build
bash scripts/build-native-core.sh     # requires Rust >= 1.93.1 and cmake; builds from in-repo source
npm run cli -- login                  # first QR login; starts native daemon, sidecar and core
npm run cli -- status                 # check all three services and the WeChat account (--json for monitoring)
npm run cli -- doctor                 # preflight: build, native kernel, permissions, ports, core auth
npm run cli -- up                     # restart everything after a reboot; reuses saved login
npm run cli -- down                   # stop CLI-managed services
```

The CLI can also generate a systemd unit (`npm run cli -- systemd --output ./wx-bridge.service`, or `--mode serve` for a supervised auto-restarting unit). If only the core runs on the server, another machine can set `WX_BRIDGE_CORE_URL` and `WX_BRIDGE_ADMIN_TOKEN` to run `status`, `doctor`, `send` (media uploads through `/api/media`), `messages`, `users`, `rules`, `agent` and `onebot` remotely; `login/up/down` and other machine-local commands remain co-located only.

**Headless QR login:** the login page only listens on `127.0.0.1:18992`. Either forward it over SSH from your workstation, or copy the saved QR image from the server:

```bash
ssh -N -L 18992:127.0.0.1:18992 user@server   # run locally, then open http://127.0.0.1:18992
scp user@server:~/.local/state/wx-bridge/login/qr.png ./   # or copy the QR image locally
```

Never expose `18990` (native kernel), `18991` (sidecar) or `18992` (login page) to the public internet. CLI configuration, login state and runtime state live on the server under `~/.config/wx-bridge`, `~/.local/share/wx-bridge` and `~/.local/state/wx-bridge`; for long-running deployments have systemd or another process manager run `npm run cli -- up`. Common commands include `send`, `messages`, `chats`, `users`, `rules`, `logs`, `db`, `agent` and `onebot`; see the [CLI guide](cli/README.md).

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
| CLI tests | **28 / 28** passing (`npm run test:cli`) |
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
| [Deployment](docs/deployment.md) | Docker, systemd, reverse proxy, backup/restore and troubleshooting |
| [Real-device testing](docs/real-device-test.md) | Done/not-done checklist, procedures and acceptance records |
| [Research](docs/research.md) | Background and trade-offs for personal WeChat automation |

## Development and tests

```bash
npm run dev            # core :8787 + console :5173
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
