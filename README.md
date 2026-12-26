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
> - Automated tests: 99 core, 13 CLI, 21 native sidecar; `npm run typecheck` and `npm run build` pass.
> - Verified on a real WeChat account on macOS arm64: QR login, governed outbound through `outbox → Governor → sidecar`, echo ingestion, a real private inbound message triggering an auto-reply, CLI sends and login reuse across restarts, read-only OneBot v11 calls, image/file delivery and multimodal Agent follow-ups. Full checklist and steps: [docs/real-device-test.md](docs/real-device-test.md).
> - Not yet verified on a real account: group @ mention/command triggers, offline/reconnect/circuit-breaker/session-expiry drills, in-chat slash commands, OneBot-triggered outbound to a real contact, and Agent replies triggered by a real inbound message from another account. These are covered by automated tests only.
> - Anti-ban rules are heuristics based on rate and behaviour pacing and **cannot guarantee** an account will not be restricted; see [docs/anti-ban.md](docs/anti-ban.md).

## What it does

- **One governed outbound path** — rule replies, commands, Agent replies/tool calls and CLI/API/console sends all pass through `outbox → SendScheduler → SendGovernor → sidecar`. Rate limits, reply windows and minimum gaps, quiet hours, warm-up ramp, duplicate/broadcast guards, a risk circuit breaker (1h → 4h → 16h → 24h) and manual pause are decided before delivery and leave an auditable reason.
- **Server-side Agent** — built-in `AgentService` with OpenAI-compatible / DeepSeek Chat Completions and a deterministic mock provider. Per-conversation sessions and run history are persisted; 31 tools by default (32 with `bash`) cover DSH-style file/web tools and `wx_*` tools, including `wx_social_capabilities`, `wx_contacts`, `wx_contact_labels`, `wx_friend_requests`, `wx_moments` and `wx_groups` for contacts, friend requests, Moments and groups. Inbound text, images, files, voice, video, stickers and forwarded chat history are accepted; images are sent as `image_url` and recent images are replayed on text-only follow-ups.
- **Social extensions** — Sidecar Protocol v1.1 and the core add complete contacts/labels, friend requests, Moments and group workflows: explicit action allowlists at `/contacts`, `/contact-labels`, `/friend-requests`, `/moments`, `/groups`; corresponding `/api/contacts*`, `/api/friend-requests*`, `/api/moments*`, `/api/groups*` routes; Agent tools (`wx_social_capabilities`, `wx_contacts`, `wx_contact_labels`, `wx_friend_requests`, `wx_moments`, `wx_groups`); and a four-tab Social console. Writes are audited in `social_actions` with idempotency keys and `unknown` outcome handling, and social SSE events refresh the UI. Friend rejection is now real: the repository ships an upstream patch ([0001-contact-request-native-reject.patch](patches/agent-wechat/0001-contact-request-native-reject.patch)) and [patch build script](scripts/build-agent-wechat-patched.sh) that add native verifyuser **opcode 4** reject; the sidecar probes the binary, calls the patched CLI when available and reports true `remoteApplied`/`remoteRejected`, while stock binaries fall back to local delete with explicit `localOnly:true, remoteRejected:false, fallbackReason`. `cancel`/`ignore` remain local-only (`remoteCanceled:false`) because no verified withdraw primitive exists; evidence and probe methodology are in [docs/upstream-protocol-probe.md](docs/upstream-protocol-probe.md).
- **Reply management** — Agent Settings uses one flat canvas with a compact scope/status/model summary and two sections: an immediately saved Auto Reply switch and an explicitly saved Prompt & Model form. Unsaved changes surface only in the topbar as `未保存 / 放弃 / 保存修改`, discard asks for confirmation, and leaving with unsaved edits is guarded. Reply Management lists the effective state for every conversation with per-chat `follow global / on / off` controls, search and bulk actions. Overrides live in SQLite `agent_reply_overrides`; since v15 the first message of a new private chat or group seeds an explicit `off` override (closed by default), while existing chats and explicit choices stay untouched. Legacy rule fallback follows the same precedence.
- **WeChat message fidelity** — the Python standard-library sidecar talks to an MIT-licensed Agent WeChat `wx` native daemon (stock install pinned to v4.15.0; the native-reject patched build is based on v4.16.0 via `scripts/build-agent-wechat-patched.sh`). Quote replies, @ mentions, images/files/voice/video/stickers, merged chat history, Official Account/web link share cards (`kind=link`: source, title, description and external URL), recall and group-member lookup are supported. Inbound media is copied immediately into the project data directory under `media/inbound/` by `MediaArchiveService`, and media downloaded while viewing is cached too, so a later WeChat recall or expiry no longer removes the original message or attachment. Recall events only merge `meta.recall` onto the original row and show a “已撤回” marker while preserving its body, kind and archived attachment; legacy `[Link]` text rows from older sidecars are also upgraded to share cards by the frontend. Type 10000/10002 notices render as centered system messages, and WeChat emoji shortcodes such as `[旺柴]` and `[得意]` render as inline color emoji.
- **Management console** — React 19 + Ant Design SPA with beUI motion components vendored from the public registry. A compact topbar carries route context and page actions; the right-hand canvas fills the whole area beside the sidebar and below the topbar edge to edge with consistent inner padding. It includes Overview, a unified Messages timeline, Outbox, Accounts, Agent Settings, Reply Management and Risk Center. Accounts support editing the display name and built-in sending strategy. Agent Settings is a single-column canvas instead of an inner two-column sidebar. Clicking message images, stickers or Outbox image thumbnails opens beUI `ImageViewer` (`morphing-lightbox`) as a dimmed lightbox with zoom, mask and Esc close — never a new browser tab. Reply Management stays a single full-width table; Outbox accepts image/file/voice/video uploads with previews and a custom HTTP Range video player. The Social page exposes friend requests, contacts/labels, Moments (feed, pinned filter, masked media preview, publish text/link/article/images/video with visibility and mentions, like/comment/delete comment/delete/pin/download/notices/articles) and groups (list/find/lookup via API and tools, create, members, admins, announcements, pins, approval, QR, leave, remarks, sync).
- **Open integrations** — `/api/v1` Bot API (bearer tokens, idempotency keys), `message.inbound` / `risk.triggered` webhooks (HMAC-SHA256, backoff retries, persistent delivery records), and a built-in OneBot v11 gateway (HTTP API, forward/reverse WebSocket, numeric ID mapping and governed send actions).
- **Local-first storage** — Node.js 24 + TypeScript + Fastify 5 with built-in `node:sqlite` (WAL, foreign keys, schema version 16). Messages, rules, queue, risk events, user profiles/memories, Agent sessions, webhook deliveries and social action audit/local friend-request rejection records stay in local SQLite, with inbound attachments archived under `dataDir/media/inbound/`; no external database is required.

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
bash scripts/build-agent-wechat-patched.sh  # optional: v4.16.0 + native reject patch (Rust/cmake; backs up stock)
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
cd sidecars/agent_wechat && python3 -m unittest -v test_sidecar.py  # native sidecar tests (21 tests)
```

Current automated baseline: 99 server tests + 13 CLI tests + 21 sidecar tests, with `npm run typecheck` and `npm run build` passing. Real WeChat checks are tracked separately in [docs/real-device-test.md](docs/real-device-test.md); automated coverage is not a claim of real-device verification.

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
