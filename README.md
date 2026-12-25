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

wx-bridge is a self-hosted personal WeChat bot bridge. It keeps WeChat transport separate from bot logic so automatic replies, governed outbound sending, a Bot API, webhooks, user profiles/memories and built-in commands can run on a personal account without tying the core to one transport.

- **Core (`server/`)** — Fastify 5 + TypeScript on Node.js 24 with built-in `node:sqlite`; owns accounts, contacts, messages, rules, user profiles/memories, commands, the server-side Agent runtime, outbox, send governance, risk events, Bot tokens and webhooks.
- **Management console (`web/`)** — React 19 + Ant Design console for overview, messages, outbox (including media/file kinds) and Settings (accounts, Agent settings, Reply Management and risk center). The Messages page is a single WeChat-style timeline: real messages, Agent replies (marked `role=agent`) and queued sends appear together with styled quote replies, file cards, forwarded chat-history cards, inline images/video/stickers and a saved-sticker picker in the composer; there are no separate 聊天/Agent tabs. WeChat native emoji codes (for example `[得意]`, `[旺柴]`) render as inline color emoji, and system notices (type 10000/10002, friend-added/recall) or legacy non-text notices display as centered notices instead of `[其他消息]`. The message composer also uploads and sends images/files through `/api/media` → `/api/messages/send` → outbox (preserving the original display filename), while pending items show the Governor decision such as quiet-hours deferral. The sole header action opens the dedicated Agent Settings page (`/agent-settings`, also under Settings), which contains the global-default auto-reply switch and custom system prompt, temperature, max tool steps and history limit; the former Agent runs/tool-catalog area has been removed. A separate Reply Management page (`/reply-settings`, also under Settings) shows a searchable conversation table with per-chat/group `follow global / on / off` controls, effective reply status and one-click enable-all, disable-all and reset-to-global actions. The Overview top cards omit all secondary subtext, and the 24-hour rhythm chart uses 24 local clock-hour buckets with side-by-side received/outbound bars, clear axes, a totals footer and per-hour tooltips. The right-hand workspace reads as a native app shell rather than a template: there is no in-page title or description. The 56px topbar carries a compact route breadcrumb (for example 工作台 / 概览 or 设置 / 回复管理), the account switcher and page-specific actions/context pills (rendered into the topbar via a portal), plus live status and refresh; content begins directly with the workspace at the top edge. The right content area itself is the canvas, with no outer card containers anywhere: Overview and Risk Center start with a hairline-topped metric rail and divide their charts, quotas, recent messages and risk events with internal rules; Agent Settings places sections directly on the canvas beside a sticky info/anchor rail; Reply Management, Outbox and Messages render their controls, tables and chat workspace directly on the canvas; account entries are flat rows separated by rules. Only interactive controls such as inputs, message bubbles and menus keep white fills; color is reserved for status and meaning. Outbox status tabs filter the single loaded account snapshot locally (no request or loading flash on tab changes). In local CLI mode adding an account only asks for a name; each account gets an independent wx alias, port and sidecar. Inbound/outbound videos use a custom WeChat-style player with HTTP Range support.
- **CLI (`cli/`)** — `wx-bridge` terminal entry for saved login, local service start/stop, sending, messages, users, rules and logs; it calls the core admin API.
- **OneBot v11 gateway** — standard OneBot v11 HTTP API plus forward and reverse WebSocket transports, numeric user/group ID mapping, message events and governed send actions including text/at/reply, mixed/multi-image, file, record(voice) and video segments (base64/data URL/allowed local path/SSRF-guarded public http(s) URL); suitable for NoneBot, Koishi or custom bot frameworks.
- **Sidecars (`sidecars/`)** — WeChat transport adapters. `sidecars/agent_wechat/` is a Python standard-library sidecar for the pinned MIT Agent WeChat `wx` v4.15.0 native protocol daemon; the core speaks Sidecar Protocol v1 (HTTP + SSE) to it and contains no WeChat protocol implementation. The adapter covers text/media sends, quote replies and group mentions, quote/file/chat-history conversion with structured metadata, system notice mapping (type 10000/10002, recall replacement-text fallback), sticker list/preview/send, chat state, group members, message recall and on-demand media/avatar downloads.
- **Scripts (`scripts/`)** — demo and Sidecar Protocol smoke scripts.

> **Before you start**: this is v0.1.0. Automated tests cover the core (94 tests), CLI (13) and native sidecar (18). On 2026-12-25 the native Agent WeChat path was verified on macOS arm64 for QR login, account online, governed outbound through outbox → Governor → sidecar → WeChat, echo ingestion, a real private inbound message triggering an auto-reply, CLI send, CLI `down → up` without re-scanning, read-only OneBot v11 HTTP/WebSocket calls against the live core (`get_version_info`, `get_login_info`, `get_status`, list queries, lifecycle/heartbeat), CLI image/file sending to File Transfer, governed media caption delivery as a separate text message, real OpenCode Go multimodal Agent calls (`deepseek-v4.1-flash`) for text, images and multi-turn follow-up (a green image was identified on a text-only follow-up with no new attachment), a real SSRF-guarded public remote media download (PNG), and the live core's `/api/agent/tools` state (18 registered tools at that time; current default 25, 26 with bash). **Not yet verified on a real WeChat account**: group @ mention/command triggers, offline/reconnect/risk circuit-breaker/session-expiry drills, in-chat slash commands (automated tests only), OneBot-triggered outbound sends to a real contact, and Agent replies triggered by real inbound WeChat messages from another account. Real LLM credentials were read from local user configuration for live verification and were never written into the repository. The exact status, steps and recording template are in [docs/real-device-test.md](docs/real-device-test.md). Anti-ban rules are heuristics and **cannot guarantee** that an account will not be restricted; see [docs/anti-ban.md](docs/anti-ban.md).

## Features

- **Agent settings & reply policy**: `GET/PUT /api/agent/settings` persists custom system prompt, temperature, max tool steps, history limit and the global-default auto-reply (`agent.auto_reply`, default on; admin manual Agent chat with `deliver=false` still works). `GET /api/agent/conversation-replies?accountId=` lists conversations with `mode` (`inherit`/`on`/`off`) and effective status; `PUT /api/agent/conversation-replies {accountId, conversationId, mode}` updates one conversation and `PUT /api/agent/conversation-replies/bulk {accountId, mode}` applies to all conversations. Overrides live in `agent_reply_overrides` (migration v14) and take precedence over the global default for Agent replies and legacy rule fallback; commands are unaffected. `agent.system_prompt` customizes the base system prompt (empty falls back to `WX_BRIDGE_AGENT_SYSTEM_PROMPT` or the built-in prompt; context and tool/safety scaffolding are still appended), `agent.temperature` (0–2, default 0.7) is sent to OpenAI-compatible requests, `agent.max_steps` (1–12, default `WX_BRIDGE_AGENT_MAX_STEPS` 6) bounds the tool loop, and `agent.history_limit` (2–200, default `WX_BRIDGE_AGENT_HISTORY_LIMIT` 30) bounds replayed history. `GET/PUT /api/agent/settings` reads or updates any subset; changes apply to the next Agent run.
- **Stickers and richer protocol**: inbound message type 47 maps to `kind=sticker` (`[表情]` placeholder), is downloaded on demand via `/api/messages/:id/media`, and renders inline as JPEG/PNG/GIF/WebP with an MP4 fallback; saved stickers are listed/previewed (`/api/stickers`, `/api/stickers/:id/preview`) and sent through the governed outbox (`kind=sticker`, `POST /api/stickers/send`); Agent tools include `wx_list_stickers` / `wx_send_sticker`. Inbound type 49 quote replies (appMessageType 57) become text with `meta.quote`; files (6) become downloadable file cards; merged forwarded chat history (19) becomes `chat_history` with `meta.chatHistory` previews. Legacy rows misclassified as file are shown as text when appropriate, and unknown attachments fall back to inline sticker/media rendering. Inbound type 10000/10002 system notices become `kind=system`; legacy non-text notices show their text or a centered system notice. WeChat emoji shortcodes render as inline color emoji. Text sends support quoted replies and @mentions; chat info/state, group members and message recall are exposed through `/api/chats/*`, `/api/groups/members`, `/api/messages/recall` and matching Agent tools. Messages also carry `role` (`user`/`agent`/`system`) and structured `meta`; Agent-originated outbound rows are tagged `role=agent`.
- **Auto-reply rules (legacy API/CLI)**: exact, contains, prefix, regex or any-message matching; priority fallback; cooldown, daily cap and once-per-conversation limits; template variables `{{nickname}}`, `{{account}}`, `{{time}}`; the web rules page has been removed, and Agent takes over all chats by default while rules remain as fallback only when Agent is unavailable.
- **Owned SQLite user directory**: the core database keeps a `users` table keyed by `(account_id, wxid)` (nickname is only a mutable display cache), maintained by message triggers.
- **User profiles and memories**: per-user `note`/`tags`/`profile` and `user_memories` stored by `(account_id, wxid)`, isolated per account and user; manageable from CLI/admin API.
- **Built-in command system**: `/help`, `/whoami`, `/profile`, `/bio`, `/remember`, `/memories`, `/forget`; commands run before rules, replies still go through outbox/Governor, group commands require @mention, and private-data commands are private-chat-only.
- **Server-side Agent (bot = agent)**: built-in `AgentService` runs an LLM tool loop per conversation with persisted sessions/runs; supports OpenAI-compatible/DeepSeek Chat Completions and a deterministic mock provider. Tools (25 by default; 26 with `bash`) include DSH-style `read`/`write`/`edit`/`apply_patch`/`glob`/`grep`/`web_fetch` (plus opt-in `bash`) and wx-bridge tools for messaging, stickers, quotes, chat state, group members, recall, media and profiles. The global default auto-reply is on: every inherited chat (private and group, no @ required) is routed to Agent; per-conversation overrides are evaluated first (on always replies, off never replies), otherwise the global default applies to both Agent and legacy rule fallback. The Agent Settings page exposes the global default plus prompt/model parameters; Reply Management provides the table and bulk controls. Inbound Agent accepts text, forwarded chat-history text and image/file/voice/video/sticker attachments; images use sidecar `/media` + `image_url`, other attachments are saved to `inbox/`, and recent images are reattached on follow-up turns. Agent-originated outbound rows are flagged `role=agent` in local SQLite and rendered with an Agent badge in the unified Messages timeline; all sends still go through outbox/Governor. Optional `WX_BRIDGE_AGENT_HEADERS` adds templated LLM request headers.
- **WeChat-friendly text and outbound media**: Agent replies are converted from Markdown to plain WeChat text and split into ordered chunks under `content.maxChars`; media captions are enqueued as separate governed text messages; images/files/voice/video use the same outbox → Governor path with allowed-root, size, extension, image-magic/executable-signature checks, media-specific typing delay and file-hash duplicate/broadcast guards. CLI (`send --image/--file/--voice/--video`), API (`POST /api/media` + `/api/messages/send`) and the console's outbox page can upload/enqueue all four media kinds and preview queued images via `/api/outbox/:id/media` (files via `/api/outbox/:id/file`); inbound images can be previewed via `/api/messages/:id/media` or downloaded with `wx_get_media`, and non-image inbound media are auto-saved to `inbox/` during Agent runs. Static guards also detect same-link cross-conversation spam under rewording/casing; sidecar retries reuse the outbox ID as the wx idempotency key.
- **Send governance**: every outbound message goes through outbox → Governor — rate limits, per-conversation intervals and reply windows, human-like typing delays, quiet hours, warm-up ramp, duplicate/broadcast blocking, a risk circuit breaker (1h → 4h → 16h → 24h) and manual pause.
- **Bot integration**: `/api/v1` Bot API (bearer tokens, idempotency keys) plus `message.inbound` / `risk.triggered` webhooks (HMAC-SHA256, retry with backoff, persistent delivery records).
- **OneBot v11 compatibility**: HTTP API, forward WebSocket and reverse WebSocket; standard `message.private` / `message.group` events, lifecycle/heartbeat, `send_private_msg` / `send_group_msg` / `send_msg` and standard query actions; persistent wxid/group ↔ numeric OneBot ID mapping; outgoing segments text/at/reply/image/file/record/video support mixed and multi-media messages, local/base64/data and SSRF-guarded public remote media URLs, each part enqueued in order through outbox/Governor.
- **Interfaces**: Chinese web management console and terminal CLI.
- **Auditable**: every outbound keeps its state and reason; messages, rules, queue, risk events, webhook deliveries and user data are stored in local SQLite.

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
   sidecars/agent_wechat ─▶ Agent WeChat wx daemon ─▶ WeChat
```

- **Single outbound path**: rule replies, command replies, Agent final replies, Agent `wx_send_message`/`wx_send_image`/`wx_send_file`/`wx_send_voice`/`wx_send_video` tool calls, CLI/API/Bot API/console sends (including images/files/voice/video and separately queued captions) all enter `outbox → SendScheduler → SendGovernor → adapter`; neither adapters nor routes send directly.
- **Boundaries**: adapters only transport. Business state changes, rate decisions and persistence belong to domain services, `SendGovernor` and SQLite repositories; routes validate input and call services.
- **Formal console**: the web UI contains no demo/simulation panel. The mock adapter is a server-gated development option (`WX_BRIDGE_ENABLE_MOCK=1`, on by default in development); `npm run demo` runs a temporary data directory with a mock account and never connects to WeChat.
- **Secrets and evidence**: never commit real `ADMIN_TOKEN`, Bot tokens, webhook secrets, sidecar API keys, database files or chat logs. Tests and docs must distinguish executed checks from unexecuted ones; real-device records are kept in [docs/real-device-test.md](docs/real-device-test.md).

## Quick start

Requires Node.js ≥ 24 and npm (workspaces). The native Agent WeChat path is currently verified on macOS arm64.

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
bash scripts/install-agent-wechat.sh   # first time only: pinned Agent WeChat wx v4.15.0, SHA-256 checked
npm run cli -- login                   # first run: QR login, device trust is saved
npm run cli -- status                  # core + Agent WeChat + sidecar + account online
npm run cli -- down && npm run cli -- up   # subsequent restarts reuse saved login
```

CLI configuration, secrets, Agent WeChat login data and runtime state use the XDG private directories `~/.config/wx-bridge`, `~/.local/share/wx-bridge` and `~/.local/state/wx-bridge`. See [cli/README.md](cli/README.md) for all commands (`login`, `up`, `down`, `status`, `send`, `messages`, `chats`, `users`, `rules`, `logs`, `db`, `onebot`). The optional web console remains available through `npm start` or Docker.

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

Docker runs the core and management console. The native Agent WeChat daemon and CLI run on the host; see [Deployment & operations](docs/deployment.md) for sidecar connectivity (`host.docker.internal`).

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
- [Agent WeChat native protocol sidecar](sidecars/agent_wechat/README.md) — pinned MIT Rust protocol daemon, install/QR login and adapter guide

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
cd sidecars/agent_wechat && python3 -m unittest -v test_sidecar.py  # native sidecar tests (18 tests)
```

Current automated baseline: 91 server tests + 13 CLI tests + 15 sidecar tests, with `npm run typecheck` and `npm run build` passing. Real WeChat checks are tracked separately in [docs/real-device-test.md](docs/real-device-test.md); automated coverage is not a claim of real-device verification.

The default development branch is `dev`; `main` is the main branch and `origin` is the remote. Local commits use `<type>: <中文说明>` and are not pushed without authorization.

The project follows the SDD governance structure in [AGENTS.md](AGENTS.md) (`constitution/`, `specs/`, `.ai/`). The current spec lives at [`specs/spec-001-wx-bridge-core/`](specs/spec-001-wx-bridge-core/spec.md); later additions (CLI, Agent WeChat native sidecar, self-owned SQLite user directory, user profiles/memories and command system, OneBot v11 gateway, server-side Agent) are documented in this README, [cli/README.md](cli/README.md) and [docs/architecture.md](docs/architecture.md).

## Contributing & security

- Issues and PRs that improve the protocol, rule engine or add new sidecar implementations are welcome.
- Never paste real bot tokens, webhook secrets, sidecar API keys, admin tokens, database files or chat logs into issues, logs or commits.
- This is an unofficial project, not affiliated with Tencent/WeChat. Follow applicable laws and platform rules, and only use it with accounts and scenarios you are entitled to manage.

## License

[wx-bridge Proprietary License](LICENSE) © 2026 小洋 / wx-bridge project. All rights reserved.

Third-party components remain under their own licenses: the Agent WeChat daemon downloaded by
[`scripts/install-agent-wechat.sh`](scripts/install-agent-wechat.sh) is MIT-licensed by its authors
(see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)); npm dependencies retain their package licenses.
