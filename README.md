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
  <a href="#quick-start">Quick start</a> · <a href="#what-it-does">What it does</a> · <a href="#architecture">Architecture</a> · <a href="#documentation">Documentation</a> · <a href="docs/real-device-test.md">Verification</a>
</p>

**wx-bridge** is a self-hosted automation bridge for a personal WeChat account. WeChat transport stays in a small sidecar; automatic replies, governed outbound sending, a server-side Agent, Bot API / webhooks and OneBot v11 sit behind one auditable Node.js core.

> **Status · v0.1.0**
>
> - Automated tests: 116 core, 13 CLI, 28 native sidecar; `npm run typecheck` and `npm run build` pass.
> - Verified on a real WeChat account on macOS arm64: QR login, governed outbound through `outbox → Governor → sidecar`, echo ingestion, a real private inbound message triggering an auto-reply, CLI sends and login reuse across restarts, read-only OneBot v11 calls, image/file delivery and multimodal Agent follow-ups. Full checklist and steps: [docs/real-device-test.md](docs/real-device-test.md).
> - Not yet verified on a real account: group @ mention/command triggers, offline/reconnect/circuit-breaker/session-expiry drills, in-chat slash commands, OneBot-triggered outbound to a real contact, and Agent replies triggered by a real inbound message from another account. These are covered by automated tests only.
> - Anti-ban rules are heuristics based on rate and behaviour pacing and **cannot guarantee** an account will not be restricted; see [docs/anti-ban.md](docs/anti-ban.md).

## What it does

- **One governed outbound path** — rule replies, commands, Agent replies/tool calls and CLI/API/console sends all pass through `outbox → SendScheduler → SendGovernor → sidecar`. Rate limits, reply windows and minimum gaps, quiet hours, internal default pacing, duplicate/broadcast guards, a risk circuit breaker (1h → 4h → 16h → 24h) and manual pause are decided before delivery and leave an auditable reason. The console no longer exposes send strategy, quota, or warm-up/adaptation UI. Delivery hardening: transient/offline failures stop the current batch and use exponential backoff with positive jitter plus a global cooldown; after a risk pause the account enters a 15–60s gentle-start window, sends at a 1.5–4× slower pace until 7 risk-free days, and recovers interrupted `sending` jobs after a 2–5s settle delay with the same request/idempotency key.
- **Server-side Agent** — built-in `AgentService` with OpenAI-compatible / DeepSeek Chat Completions and a deterministic mock provider. Per-conversation sessions and run history are persisted; 32 tools by default (33 with `bash`) cover DSH-style file/web tools and `wx_*` tools, including `wx_social_capabilities`, `wx_contacts`, `wx_contact_labels`, `wx_friend_requests`, `wx_moments`, `wx_groups` and `wx_native_protocol` for contacts, friend requests, Moments, groups, profile, favorites, transfers, mini programs, message tools (transcribe/translate/article/reminders) and account operations. Inbound text, images, files, voice, video, stickers and forwarded chat history are accepted; images are sent as `image_url` and recent images are replayed on text-only follow-ups.
- **Social extensions** — Sidecar Protocol v1.1 plus the core ship complete contacts/labels, friend requests, Moments and groups workflows, alongside six owned native extension domains (`me`, `favorites`, `transfers`, `miniprogram`, `messages`, `account-operations`; 26 allowlisted actions) with explicit action allowlists, admin APIs, Agent tools and the four-page Social console nested under a collapsible Social submenu. Writes are audited in `social_actions` with idempotency keys and `unknown` handling; uncertain remote submissions are never blindly retried, and SSE `social` events refresh the UI. Moment share buttons open the original http(s) URL directly in a new tab (`noopener noreferrer nofollow`) instead of calling the official-account article API for non-article links; media metadata `full:false` goes straight to thumbnails and the thumbnail retry state machine mounts one real retry before hiding a failed image. The Moments feed is lazily loaded 12 items per page from the `next` cursor (IntersectionObserver + manual fallback, in-flight lock and ID dedupe); contact remarks take precedence over real nicknames across Moments authors/likes/comments/notices, group members, friend requests, message previews/senders and risk rankings, falling back to the display name only when no remark exists. The Social console now relies on the single top-bar refresh entry (no per-tab refresh icons) and a single “mark all read” action. Friend rejection is executed by our native core with `verifyuser opcode 4`: only a confirmed accepted reply becomes `remoteRejected:true` / `remote_applied=1`; a legacy binary without the capability falls back explicitly to local deletion. Cancel/ignore stay local-only.
- **Reply management** — Agent Settings is a single flat canvas with a compact scope/status/model summary and one Prompt & Model form; the duplicate Auto Reply switch was removed from this page. Reply Management owns the single global Auto Reply switch at the top (affecting `inherit` conversations) and lists the effective state for every conversation with per-chat `follow global / on / off` controls, search and bulk actions. Unsaved Agent form changes surface only in the topbar as `未保存 / 放弃 / 保存修改`, discard asks for confirmation, and leaving with unsaved edits is guarded. Overrides live in SQLite `agent_reply_overrides`; since v15 the first message of a new private chat or group seeds an explicit `off` override (closed by default), while existing chats and explicit choices stay untouched. Legacy rule fallback follows the same precedence.
- **WeChat message fidelity & owned native core** — the Python standard-library sidecar talks to our in-repo native protocol kernel `native-core` (Rust product `wx-bridge-native`, built from source by `scripts/build-native-core.sh`; protocol, CLI and daemon are maintained in this repository, with required MIT attribution in `native-core/LICENSE`). Message direction follows sender identity: messages whose `senderId` equals the account `wxid` — including phone-sent messages — are canonical `direction=out`; schema v17 repairs historical rows. Quote replies, @ mentions, media, stickers, merged chat history, share links, recall and archiving remain supported.
- **Management console** — React 19 + Ant Design SPA with beUI motion components and a full-width, line-separated canvas, using a deep ink-indigo sidebar, cool white surfaces and #4f46e5 primary accent with unified route/submenu/button/card motion. It includes Overview, unified Messages, Outbox, Accounts, Agent Settings, Reply Management, Risk Center and four standalone pages under the collapsible Social submenu (new friends `/social/requests`, contacts `/social/contacts`, Moments `/social/moments`, groups `/social/groups`; `/social` redirects to new friends). Outgoing direction follows sender identity; conversation previews and overview rows show only message content with no sender or direction text prefix, while bubbles align right. Moments use a multi-column masonry flow where every card grows naturally with its content; images sit on transparent backgrounds, fall back from full images to thumbnails, and still open in the beUI lightbox. Moments videos reuse the Messages page custom player instead of native browser controls. The Social pages no longer render an in-page tab bar. All four are simplified: the New Friends inbox moves Add Friend into a focused modal and normalizes request status to applying / added / rejected; Contacts uses a scrollable master-detail workspace with a profile panel, tag manager and a Moments button that opens that friend's feed only; Moments keeps a layered visibility composer but removes the album dropdown, All/Pinned filter, pin actions and new-activity tag; Groups consolidates actions into a Group Settings modal with focused member/pin sections and hides raw wxid/group IDs. Outbox and the message timeline expose only Sending / Sent / Failed, with internal blocked/expired/cancelled states grouped under Failed; account creation/editing and Accounts, Overview and Risk Center no longer expose strategy, quota, skip-warm-up or new-account adaptation UI (internal defaults stay server-side). Risk Center keeps four compact summary metrics, a real 24-hour send-rhythm chart, eight concise protection rows and one top-bar "保护设置" drawer. Four protection rules are editable with defaults (quiet hours 23:00–07:30, duplicate guard 10 min, broadcast/link guard 5 conversations / 10 min, group reply requires @); the other four are marked built-in. All explanatory paragraphs were removed from the page, with details moved into field tooltips.
- **Reliable errors & tool hygiene** — Sidecar CLI failures are parsed from stdout/stderr JSON with nested envelopes and daemon prefixes normalized, preserving stable codes such as `article_link_required` (HTTP 409 + readable Chinese message). The web API client strips nested JSON/daemon text and maps common codes to friendly Chinese; binary fetch failures use the same normalizer. The console SSE subscription now includes `social` events so friend-request/contact/group/Moments updates refresh queries automatically; directory sync is idempotent and emits no event when nothing changed, preventing refresh loops. Agent tool schemas were audited against sidecar support (removed the invalid standalone `wx_groups` `search` action; group search is `list` with `search` or `find`), and `wx_moments`/`wx_native_protocol` descriptions explain that article reading only applies to mp.weixin.qq.com links.
- **Open integrations** — `/api/v1` Bot API (bearer tokens, idempotency keys), `message.inbound` / `risk.triggered` webhooks (HMAC-SHA256, backoff retries, persistent delivery records), and a built-in OneBot v11 gateway (HTTP API, forward/reverse WebSocket, numeric ID mapping and governed send actions).
- **Local-first storage** — Node.js 24 + TypeScript + Fastify 5 with built-in `node:sqlite` (WAL, foreign keys, schema version 17). Core data stays in local SQLite; the native kernel and login data live under `~/.local/share/wx-bridge/native-core/`, runtime state under `~/.local/state/wx-bridge/`, with no external database.

## Architecture and constraints

```text
CLI (cli/) / console (web/) / Bot API / OneBot v11 / Agent API
                     │
                     ▼
            Fastify core (server/)
                     │
   MessageService ──▶ RuleService / CommandService / AgentService
                     │        OneBot v11 gateway (HTTP / WS)   AgentService ─▶ LLM provider + tools
                     │
                     ▼
             OutboxService.enqueue
                     │
       SendScheduler ─▶ SendGovernor (policy)
                     │
                     ▼
          Adapter.send ─▶ Sidecar Protocol v1
                     │
   sidecars/native_core ─▶ wx-bridge Native Core daemon ─▶ WeChat
```

- **Single outbound path**: rule replies, command replies, Agent final replies, Agent `wx_send_message`/`wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video` tool calls, CLI/API/Bot API/console sends (including images/files/voice/video and separately queued captions) all enter `outbox → SendScheduler → SendGovernor → adapter`; neither adapters nor routes send directly.
- **Boundaries**: adapters only transport. Business state changes, rate decisions and persistence belong to domain services, `SendGovernor` and SQLite repositories; routes validate input and call services.
- **Formal console**: the web UI contains no demo/simulation panel. The mock adapter is a server-gated development option (`WX_BRIDGE_ENABLE_MOCK=1`, on by default in development); `npm run demo` runs a temporary data directory with a mock account and never connects to WeChat.
- **Secrets and evidence**: never commit real `ADMIN_TOKEN`, Bot tokens, webhook secrets, sidecar API keys, database files or chat logs. Tests and docs must distinguish executed checks from unexecuted ones; real-device records are kept in [docs/real-device-test.md](docs/real-device-test.md).

## Quick start

Requires Node.js ≥ 24 and npm (workspaces). The wx-bridge Native Core path is currently verified on macOS arm64.

### Core + management console

```bash
npm install
npm run dev          # core :8787 + Vite console :5173
```

Production mode:

```bash
npm install
npm run build
npm start            # http://127.0.0.1:8787 ; serves web/dist; web password default 1234 (API token in data/admin-token.txt)
```

### Demo environment

```bash
npm install
npm run build
npm run demo         # temporary data directory (default .demo-data/) with a mock account and simulated inbound messages
```

The demo prints the console URL and admin token; press Ctrl+C to stop. It uses only the local mock adapter.

### CLI + real WeChat

```bash
npm install
npm run build
bash scripts/build-native-core.sh   # first build/upgrade: compile and install our in-repo native-core kernel (Rust ≥1.93.1 + cmake)
npm run cli -- login                   # first run: QR login, device trust is saved
npm run cli -- status                  # core + native kernel + sidecar + account online
npm run cli -- down && npm run cli -- up   # subsequent restarts reuse saved login
```

CLI configuration, secrets, native-core login data and runtime state use the XDG private directories `~/.config/wx-bridge`, `~/.local/share/wx-bridge` and `~/.local/state/wx-bridge`. See [cli/README.md](cli/README.md) for all commands (`login`, `up`, `down`, `status`, `send`, `messages`, `chats`, `users`, `rules`, `logs`, `db`, `onebot`). The optional web console remains available through `npm start` or Docker.

### OneBot v11

The core exposes a OneBot v11-compatible gateway:

```bash
npm run cli -- onebot --show-token   # print HTTP/WS endpoints and the dedicated access token
```

- HTTP API: `POST http://127.0.0.1:8789/onebot/v11/<action>` (root aliases such as `POST /send_private_msg` are also supported)
- Forward WebSocket: `ws://127.0.0.1:8789/onebot/v11/ws?access_token=<token>`
- Reverse WebSocket: set `WX_BRIDGE_ONEBOT_REVERSE_WS=ws://<framework-host>/onebot/v11/ws`
- Access token: `Authorization: Bearer <token>` / `Authorization: Token <token>` / `X-Access-Token` / `?access_token=`

Send actions (`send_private_msg`, `send_group_msg`, `send_msg`) only enqueue through the governed outbox; text/at/reply/image/file/record/video segments, mixed text+media and multi-media messages are supported (base64/data URL/local path inside allowed media roots/public http(s) URL with per-hop SSRF validation; each part is ordered through outbox/Governor), while group-management actions and OneBot inbound attachment download remain unsupported. See [OneBot v11 guide](docs/onebot.md) for events, ID ranges, supported actions and limitations.

### Agent server (bot = agent)

The Fastify core can run the bot itself as a server-side agent with tools:

```bash
export WX_BRIDGE_AGENT_API_KEY='<model-api-key>'   # setting a key auto-enables the Agent; default provider: DeepSeek API
npm run build
npm start                                           # or: npm run cli -- up (inherits environment variables)
```

- Admin API: `GET /api/agent/tools`, `GET/PUT /api/agent/settings` (`{autoReply?, systemPrompt?, temperature?, maxSteps?, historyLimit?}`), `GET /api/agent/conversation-replies`, `PUT /api/agent/conversation-replies`, `PUT /api/agent/conversation-replies/bulk`, `POST /api/agent/chat`, `GET /api/agent/sessions`, `GET /api/agent/sessions/:id/messages`, `POST /api/agent/sessions/:id/reset`, `GET /api/agent/runs`, `GET /api/agent/runs/:id`
- Sticker/protocol API: `GET /api/stickers`, `GET /api/stickers/:id/preview`, `POST /api/stickers/send`, `GET /api/chats/info`, `POST /api/chats/action`, `GET /api/groups/members`, `POST /api/messages/recall`; `POST /api/messages/send` accepts optional `replyToMessageId`, `mentions`, `mentionAll`
- Local onboarding API: `GET /api/onboarding`; `POST /api/onboarding/login` (`{accountId}`); `GET /api/onboarding/login?accountId=`; `GET /api/onboarding/login/qr.png?accountId=`; `DELETE /api/onboarding/login?accountId=`
- Tools: DSH-style `read`/`write`/`edit`/`apply_patch`/`glob`/`grep`/`web_fetch` plus opt-in `bash`, and wx-bridge tools `wx_send_message`/`wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video`/`wx_list_conversations`/`wx_get_messages`/`wx_get_media`/`wx_get_user_profile`/`wx_remember`/`wx_update_profile`
- Environment: `WX_BRIDGE_AGENT_PROVIDER` (`openai` default / `mock`), `WX_BRIDGE_AGENT_MODEL`, `WX_BRIDGE_AGENT_BASE_URL`, `WX_BRIDGE_AGENT_TOOLS` (`all` adds `bash`), `WX_BRIDGE_AGENT_ALLOWED_WXIDS`, `WX_BRIDGE_AGENT_WORKSPACE`
- Precedence: built-in commands → Agent (when global auto-reply is on and Agent is available; default all chats) → legacy rules (only when Agent is unavailable and auto-reply is on); final Agent answers and tool sends are enqueued through outbox/Governor

See [Agent guide](docs/agent.md) for configuration, API shapes, sessions, tools and limitations.

### Docker

```bash
docker compose up -d --build
docker compose exec wx-bridge cat /data/admin-token.txt
# open http://127.0.0.1:8787 and sign in with the web password (default 1234); use the token for API/CLI
```

Docker runs the core and management console. The wx-bridge Native Core daemon and CLI run on the host; see [Deployment & operations](docs/deployment.md) for sidecar connectivity (`host.docker.internal`).

### Real-device verification

Full executed/unexecuted status, runbook and recording template: [docs/real-device-test.md](docs/real-device-test.md).

## Bot API example

```bash
# Create a token in the console (Integrations → Bot API tokens); plaintext is shown once
curl -X POST http://127.0.0.1:8787/api/v1/messages \
  -H "Authorization: Bearer wxbr_<token>" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1001-reply" \
  -d '{"conversationId":"wxid_friend","text":"Your order has shipped"}'
```

Messages are never sent synchronously: they enter the outbound queue (HTTP 202 + outbox record) and the Governor decides when to deliver them based on quotas, intervals and quiet hours. Requests blocked by duplicate/broadcast guards return 429; paused or disabled accounts return 409.

Webhook requests carry `X-WxBridge-Signature: sha256=HMAC_SHA256(secret, timestamp + "." + rawBody)`, `X-WxBridge-Timestamp` and `X-WxBridge-Event`. See [Architecture](docs/architecture.md) and [Sidecar Protocol](docs/sidecar-protocol.md).

## Documentation

- [Research & technology choices](docs/research.md) — the 2026 personal-WeChat bot landscape and why wx-bridge is adapter-based
- [wx-bridge CLI](cli/README.md) — terminal workflow: saved login, up/down, send, messages, users, rules, logs
- [Architecture](docs/architecture.md) — components, data flow, state machines, schema, API reference
- [OneBot v11 guide](docs/onebot.md) — HTTP/WebSocket endpoints, events, actions, ID mapping and framework integration
- [Server-side Agent guide](docs/agent.md) — LLM providers, sessions/runs, DSH-style and wx-bridge tools, Agent API and limits
- [Anti-ban & send governance](docs/anti-ban.md) — policy values, decision order, circuit breaker, best practices and limits
- [Sidecar Protocol v1](docs/sidecar-protocol.md) — build or attach your own sidecar
- [Deployment & operations](docs/deployment.md) — Docker, systemd, reverse proxy, backups, troubleshooting
- [Real-device test runbook](docs/real-device-test.md) — executed/unexecuted checks, steps and recording template
- [Owned native protocol kernel](docs/native-core-protocol.md) and [sidecar adapter guide](sidecars/native_core/README.md) — native-core Rust source, extensions, build/probe workflow and QR login

## Common commands, development and tests

Canonical project commands:

```bash
npm install            # install server / web dependencies (npm workspaces)
npm run dev            # start core (:8787) and console (:5173)
npm run build          # build web and server
npm start              # production start; serves web/dist as well
npm test               # server tests (node:test + tsx)
npm run typecheck      # server and web type checks
npm run demo           # demo with a temporary data directory and mock account
```

Additional checks and entry points:

```bash
npm run cli -- help    # CLI entry; see cli/README.md
npm run test:cli       # CLI tests (13 tests)
npm run smoke:sidecar  # Sidecar Protocol smoke script
cd sidecars/native_core && python3 -m unittest -v test_sidecar.py  # native sidecar tests (28 tests)
```

Current automated baseline: 116 server tests + 13 CLI tests + 28 sidecar tests, with `npm run typecheck` and `npm run build` passing. Real WeChat checks are tracked separately in [docs/real-device-test.md](docs/real-device-test.md); automated coverage is not a claim of real-device verification.

The default development branch is `dev`; `main` is the main branch and `origin` is the remote. Local commits use `<type>: <中文说明>` and are not pushed without authorization.

The project follows the SDD governance structure in [AGENTS.md](AGENTS.md) (`constitution/`, `specs/`, `.ai/`). The current spec lives at [`specs/spec-001-wx-bridge-core/`](specs/spec-001-wx-bridge-core/spec.md); later additions (CLI, wx-bridge Native Core native sidecar, self-owned SQLite user directory, user profiles/memories and command system, OneBot v11 gateway, server-side Agent) are documented in this README, [cli/README.md](cli/README.md) and [docs/architecture.md](docs/architecture.md).

## Contributing & security

- Issues and PRs that improve the protocol, rule engine or add new sidecar implementations are welcome.
- Never paste real bot tokens, webhook secrets, sidecar API keys, admin tokens, database files or chat logs into issues, logs or commits.
- This is an unofficial project, not affiliated with Tencent/WeChat. Follow applicable laws and platform rules, and only use it with accounts and scenarios you are entitled to manage.

## License

[wx-bridge Proprietary License](LICENSE) © 2026 小洋 / wx-bridge project. All rights reserved.

The initial code in `native-core/` was based on MIT-licensed code; original copyright and permission notices are retained in [`native-core/LICENSE`](native-core/LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). npm dependencies retain their package licenses.
