# 部署与运维指南

wx-bridge 由两部分组成：

- **核心服务**：Node.js 24 单进程（HTTP API + 管理控制台静态文件 + SQLite + 调度器），可运行在 macOS / Linux / Windows。
- **sidecar**：`sidecars/native_core`（Python 标准库）连接 wx-bridge 原生内核协议 daemon；核心主动通过 HTTP + SSE 连接它。日常推荐使用 `wx-bridge` CLI 一键管理（见 [cli/README.md](../cli/README.md)）。

## 1. Docker Compose（推荐用于长期运行）

前置：Docker Engine 24+ 与 Compose v2。

```bash
# 在仓库根目录
docker compose up -d --build
docker compose logs -f wx-bridge        # 查看启动日志
docker compose exec wx-bridge cat /data/admin-token.txt   # API/CLI 的管理令牌
```

打开 `http://127.0.0.1:8787`，用 **Web 管理密码**登录（默认 `1234`）；API/CLI 仍使用管理令牌 `admin-token.txt`。数据保存在命名卷 `wxbridge-data`（容器内 `/data`：`wx-bridge.sqlite`、`admin-token.txt`）。

- 默认只把端口映射到宿主机 `127.0.0.1:8787`；需要局域网访问时改为 `"8787:8787"`，并放在反向代理 + HTTPS 之后（见第 4 节）。
- 自定义管理令牌：在项目根目录新建 `.env` 写入 `WX_BRIDGE_ADMIN_TOKEN=<至少 16 个字符>`（Compose 已通过 `WX_BRIDGE_ADMIN_TOKEN: ${WX_BRIDGE_ADMIN_TOKEN:-}` 传入容器；未设置或留空时首次启动自动生成到 `/data/admin-token.txt`），也可直接修改 `docker-compose.yml` 的 `environment`。
- 自定义 Web 管理密码：设置 `WX_BRIDGE_ADMIN_PASSWORD`（默认 `1234`，Compose 已传入）；对非本机暴露时建议修改默认密码。
- 容器内访问宿主机上的 sidecar：`adapterConfig.baseUrl` 使用 `http://host.docker.internal:8790`（compose 已配置 `extra_hosts`，Linux 上会解析到宿主机网关）；同时 sidecar 需监听 `0.0.0.0` 并允许该来源。
- 备份：`docker run --rm -v wxbridge-data:/data -v "$PWD":/backup alpine tar czf /backup/wxbridge-backup-$(date +%F).tgz -C /data .`
- 升级：`git pull`（或更新代码后）执行 `docker compose up -d --build`；SQLite 迁移在启动时按 `user_version` 自动执行，只追加不回滚，升级前请备份卷。

## 2. 从源码运行

要求 Node.js ≥ 24（使用内置 `node:sqlite`）。

```bash
npm ci
npm run build        # web → web/dist，server → server/dist
cp .env.example .env # 按需修改；环境变量不会被自动加载，请 export 或使用进程管理器
export WX_BRIDGE_DATA_DIR=./data
npm start            # node server/dist/index.js，托管 web/dist 与 /api
```

首次启动会生成 `data/admin-token.txt`（权限 0600），日志会打印该文件路径。Web 控制台默认管理密码为 `1234`（`WX_BRIDGE_ADMIN_PASSWORD` 可覆盖）；API/CLI 使用管理令牌。存活检查为 `GET /healthz`（兼容别名 `GET /api/healthz`），匿名可用；就绪检查为 `GET /readyz`（匿名只读，数据库可查且发送调度器运行中返回 200，否则 503，仅含数据库/调度器布尔状态、版本与运行秒数，不含账号或令牌）。`POST /api/auth/login` 是唯一匿名的 `/api/auth/*` 端点，接受 `{password}` 或 `{token}`。镜像的 `HEALTHCHECK` 使用 `/readyz`，调度器未启动或数据库异常时容器会标记为不健康。

### systemd 单元示例（Linux）

```ini
[Unit]
Description=wx-bridge
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/wx-bridge
Environment=NODE_ENV=production
Environment=WX_BRIDGE_DATA_DIR=/var/lib/wx-bridge
Environment=WX_BRIDGE_HOST=127.0.0.1
Environment=WX_BRIDGE_PORT=8787
Environment=WX_BRIDGE_TZ=Asia/Shanghai
ExecStart=/usr/bin/node /opt/wx-bridge/server/dist/index.js
Restart=on-failure
RestartSec=3
User=wxbridge
Group=wxbridge
ReadWritePaths=/var/lib/wx-bridge
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

## 3. 本地开发

```bash
npm install
npm run dev           # 服务端 tsx watch :8787 + Vite :5173（代理 /api 到 8787）
```

- 开发环境默认允许 `mock` 适配器与 `WX_BRIDGE_ENABLE_DEV_ROUTES=1` 时注册的开发路由（需显式开启开发路由；`npm run demo` 会自动开启）。
- 演示环境：`npm run build && npm run demo`（默认使用 `.demo-data/`，会清空并重建，仅本地演示）。
- 测试：
  ```bash
  npm test                            # 服务端 node:test（119 项）
  npm run typecheck                   # server + web
  npm run test:cli                                               # CLI 单元与 fake-core 集成测试
  cd sidecars/native_core && python3 -m unittest -v test_sidecar.py   # 原生协议 sidecar 单元测试
  ```

## 4. 远程访问与反向代理

wx-bridge 没有多租户隔离；对外暴露时务必使用 HTTPS 并限制来源。

**Caddy（自动 HTTPS）**

```caddyfile
bridge.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Caddy 默认支持 SSE 流式转发；`GET /api/events` 需要长连接，不应被缓冲。

**Nginx**

```nginx
server {
    listen 443 ssl http2;
    server_name bridge.example.com;
    # ssl_certificate ...; ssl_certificate_key ...;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
    }

    location = /api/events {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        chunked_transfer_encoding off;
        proxy_read_timeout 1h;
    }
}
```

> Cookie 在生产环境中默认不加 `Secure` 属性（为兼容本机 HTTP 使用）；对外暴露时请确保仅通过 HTTPS 访问，或在反向代理上补上 `Secure`（可在代理层重写 Set-Cookie）。管理端请求使用同源 Cookie，`trustProxy` 已开启。

## 5. sidecar 网络与 CLI 管理（服务器部署）

CLI 与核心按服务端部署开发：在运行原生内核与 sidecar 的同一台服务器上通过 SSH 使用，不依赖桌面 GUI。CLI 自动拉起三层服务：wx-bridge 原生内核 daemon（`127.0.0.1:18990`）、native_core sidecar（`127.0.0.1:18991`，Bearer API Key）与 wx-bridge 核心（`127.0.0.1:8789`）。

独立启动核心 + 控制台时使用 AGENTS.md 的标准命令 `npm install`、`npm run build`、`npm start`（默认 `:8787`、数据目录 `./data`）；CLI 全栈使用 `npm run cli -- login/up`（默认 `:8789`、XDG 数据目录）。两种入口选择其一，不要同时运行两套核心或共用同一数据目录。

```bash
# 以下命令在服务器仓库根目录执行
npm run cli -- login            # 首次扫码并拉起三层服务；之后复用保存的设备信任
npm run cli -- doctor           # 上线前/排障自检：构建、内核、目录权限、端口、鉴权
npm run cli -- up               # 服务器重启后启动全部服务
npm run cli -- status --json    # 监控友好的 JSON 状态
npm run cli -- down             # 停止 CLI 管理的服务
```

`doctor` 会检查 Node 版本、`server/dist` / `web/dist`、原生 `wx`、sidecar 脚本与 Python、配置/数据/日志目录与 600 密钥权限、绑定地址、端口可用性、核心管理鉴权及 `/readyz` 就绪状态（数据库/调度器）；失败项返回非零退出码，警告不阻断。CLI 的 core / sidecar / native-core 日志在每次启动前按 10 MiB 轮转，保留 3 份备份。

**标准服务端环境变量**：CLI 启动核心时兼容 `WX_BRIDGE_HOST`、`WX_BRIDGE_PORT`、`WX_BRIDGE_DATA_DIR` 与 `WX_BRIDGE_ADMIN_TOKEN`；`WX_BRIDGE_CORE_PORT` 是 CLI 专用覆盖项，优先级高于 `WX_BRIDGE_PORT`。这些覆盖仅在进程内存生效，不写回 CLI 配置文件，环境令牌不落盘。若把 `WX_BRIDGE_HOST` 设为 `0.0.0.0`，CLI 自身仍以 `127.0.0.1` 访问核心；对外必须加 HTTPS 反向代理和防火墙限制。

**systemd（CLI 全栈，服务器重启自动恢复）**：先用 `npm run cli -- login` 完成一次扫码，再启用服务。示例（按实际路径、用户和 Node 路径修改）：

```ini
[Unit]
Description=wx-bridge server CLI stack
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
User=wxbridge
Group=wxbridge
WorkingDirectory=/opt/wx-bridge
Environment=WX_BRIDGE_TZ=Asia/Shanghai
Environment=WX_BRIDGE_ADMIN_PASSWORD=change-me
ExecStart=/usr/bin/node /opt/wx-bridge/cli/bin/wx-bridge.mjs up
ExecStop=/usr/bin/node /opt/wx-bridge/cli/bin/wx-bridge.mjs down
TimeoutStartSec=90

[Install]
WantedBy=multi-user.target
```

CLI 的 `up` 会启动并写 PID；`down` 会按 `sidecar → 核心 → 原生 daemon` 顺序停止。`login/up/down` 通过 `<stateDir>/run/cli.lock` 互斥，失败时回滚本次新拉起的服务；配置/令牌原子写入，核心使用 `<dataDir>/wx-bridge.lock` 防止双实例共用数据目录。

也可直接用 CLI 生成 systemd 单元：

```bash
npm run cli -- systemd --name wx-bridge --user wxbridge --env-file /etc/wx-bridge/wx-bridge.env --output ./wx-bridge.service
sudo install -m 644 ./wx-bridge.service /etc/systemd/system/wx-bridge.service
sudo systemctl daemon-reload && sudo systemctl enable --now wx-bridge
```

环境文件应保存 `WX_BRIDGE_AGENT_API_KEY`、`WX_BRIDGE_ADMIN_PASSWORD` 等敏感变量并保持 600 权限，不提交到仓库。

`status --json` 的 `core.ready`/`core.checks` 读取 `/readyz`（旧版核心无该端点时为 `null`，不误判失败）；核心存活但就绪失败时 status 返回 1 并提示数据库/调度器问题。

**自愈模式（可选）**：`npm run cli -- systemd --mode serve --output ./wx-bridge.service` 生成 `Type=simple` + `ExecStart=… serve` + `Restart=on-failure` 的单元。`serve` 在前台持锁运行，每 5s（`--interval` / `WX_BRIDGE_SUPERVISE_INTERVAL_MS`，200–600000ms）探测三层服务，仅清理并重启失活的一层，单次失败下一轮重试；系统停止服务时收到 SIGTERM 会按 `sidecar → 核心 → 原生 daemon` 优雅停止。首次启用前必须先 `wx-bridge login` 保存登录态；如果尚未登录，`serve` 会启动失败并回滚本次新拉起的进程。若更希望由 systemd 直接守护单个核心进程，也可使用上文第 2 节的独立 `npm start` 单元（只运行核心与控制台，默认 `:8787`），但需要另行管理 sidecar 与原生 daemon；不要和 CLI 全栈同时启动。

**服务器上的扫码登录**：一次性登录页只监听 `127.0.0.1:18992`。在本地终端执行 `ssh -N -L 18992:127.0.0.1:18992 user@server` 后打开 `http://127.0.0.1:18992`；或直接复制服务器上的 `~/.local/state/wx-bridge/login/qr.png` 到本地。不要把登录页、sidecar 或原生内核端口暴露到公网。

- **同机（推荐）**：CLI 与 sidecar、原生 daemon 部署在同一台服务器并保持 `127.0.0.1` 绑定；CLI 自动生成并保存 600 权限 token，sidecar 通过 `--api-key-file` 读取密钥。对外只经 HTTPS 反向代理暴露核心（独立 `npm start` 默认 `:8787`；CLI 全栈默认 `:8789`）。
- **跨机 / 远程**：核心经过 HTTP + SSE 连接 sidecar；若必须跨机，只通过 Tailscale/WireGuard 等私有网络并启用 sidecar API Key / TLS 反向代理，不要暴露到公网。
- **远程 CLI 管理**：核心经 HTTPS 反向代理对外后，可在另一台机器设置 `WX_BRIDGE_CORE_URL=https://bridge.example.com` 与 `WX_BRIDGE_ADMIN_TOKEN` 使用 `status`、`doctor`、`send`（媒体经 `/api/media` 上传）、`messages`、`users`、`rules`、`agent`、`onebot`；`login/up/down/db/chats/logs/systemd` 仅同机可用。远程模式强制环境令牌、不读取本地 `admin.token`，HTTP 客户端拒绝重定向。
- sidecar 参数与手动启动方式见 [`sidecars/native_core/README.md`](../sidecars/native_core/README.md)；登录态与数据路径见 [cli/README.md](../cli/README.md)。

## 6. 备份、恢复与升级

- **需要备份的内容**：整个数据目录（`wx-bridge.sqlite`，以及运行中可能存在的 `-wal`、`-shm` 文件）与 `admin-token.txt`。不要提交到 Git。
- **停止写入后备份**：
  ```bash
  # 以源码运行为例
  systemctl stop wx-bridge
  tar czf wxbridge-$(date +%F).tgz -C /var/lib wx-bridge
  systemctl start wx-bridge
  ```
  运行中备份可使用 `sqlite3 /var/lib/wx-bridge/wx-bridge.sqlite ".backup '/backup/wx-bridge-$(date +%F).sqlite'"`（需要本机安装 sqlite3 CLI）。
- **恢复**：停止服务 → 用备份替换数据目录 → 启动；迁移版本只会向前执行，旧代码不能打开更新的数据库（启动会报 schema version 错误）。
- **升级**：备份 → 更新代码/镜像 → `npm ci && npm run build` 或 `docker compose up -d --build` → 查看启动日志与 `/healthz`（存活）、`/readyz`（就绪，200 表示数据库可查且调度器运行）→ 登录控制台确认账号在线与队列正常。
- **重置管理员令牌/密码**：修改 `WX_BRIDGE_ADMIN_TOKEN` 或删除 `data/admin-token.txt` 后重启，旧 Cookie 全部失效；Web 密码用 `WX_BRIDGE_ADMIN_PASSWORD` 修改。
- **导出/迁移账号**：账号与历史都在 SQLite 中，整体复制数据目录即可；sidecar 的 `apiKey` 以加密前明文形式存于 `adapter_config`（本地数据库），迁移时注意保护。

## 7. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WX_BRIDGE_PORT` | `8787` | HTTP 端口 |
| `WX_BRIDGE_HOST` | `127.0.0.1` | 监听地址；容器内用 `0.0.0.0` |
| `WX_BRIDGE_DATA_DIR` | 仓库根 `data/` | 数据目录（绝对路径或相对仓库根） |
| `WX_BRIDGE_ADMIN_TOKEN` | 自动生成 | 管理令牌，至少 16 字符；未设置时生成并写入 `admin-token.txt` |
| `WX_BRIDGE_ADMIN_PASSWORD` | `1234` | Web 控制台登录密码（登录后下发 HttpOnly Cookie） |
| `WX_BRIDGE_TZ` | `Asia/Shanghai` | 免打扰时段、模板 `{{time}}` 与额度窗口展示使用的 IANA 时区 |
| `WX_BRIDGE_ENABLE_MOCK` | 非生产 `1` / 生产 `0` | 是否允许创建 mock 适配器账号 |
| `WX_BRIDGE_ENABLE_DEV_ROUTES` | `0` | 是否注册 `/api/dev/*`（仅演示与本地调试，生产禁用） |
| `WX_BRIDGE_LOG_LEVEL` | `info` | Fastify 日志级别；测试/演示用 `silent`/`warn` |
| `WX_BRIDGE_WEBHOOK_TIMEOUT_MS` | `8000` | 单次 Webhook 投递超时 |
| `WX_BRIDGE_TICK_MS` | `300` | 调度器轮询间隔（毫秒） |

## 8. 排障

| 现象 | 检查 |
| --- | --- |
| 登录提示密码或令牌不正确 | Web 控制台默认密码 `1234`，或使用 `WX_BRIDGE_ADMIN_PASSWORD`；API/CLI 使用数据目录下 `admin-token.txt`（或 `WX_BRIDGE_ADMIN_TOKEN`） |
| 登出后刷新又显示已登录 | 正常流程下 `POST /api/auth/logout` 会清除 HttpOnly Cookie；若反向代理缓存了 `/api/auth/session`，请关闭对 `/api/*` 的缓存 |
| 页面能开但接口 401 | Cookie 是否被清除/过期；反向代理是否改写了 Cookie；跨域访问时浏览器不会发送 Cookie，请通过同源域名访问 |
| 添加 Sidecar 账号后一直离线 | 在核心主机执行 `node scripts/smoke-sidecar.mjs --url <baseUrl> --api-key <KEY>`；检查 sidecar 是否监听可达地址、防火墙、API Key 是否一致、sidecar 日志中的失败原因 |
| 自动回复不入队 | 检查规则是否启用、优先级与范围、群聊是否 @ 机器人（@昵称需与账号昵称一致）、是否处于冷却或日上限、账号是否在线且未暂停；用「规则试跑」验证匹配 |
| 队列消息一直排队 | 查看「发送队列」的状态原因：`quiet_hours`（免打扰）、`global_*_limit` / `conversation_*_limit`（额度）、`adapter_offline` / `account_paused` / `risk_paused`（账号状态）、`proactive_day_limit`（主动消息额度）等 |
| 回复没有发出，状态为已过期 | 回复有效期默认 300 秒；被免打扰或额度延迟到超过有效期会过期而不是补发 |
| 发送返回 429 | 被重复内容或群发守卫拦截，`details.outboxId` 可在队列中查看被拦截记录 |
| Webhook 没收到 | 查看 Webhook 的「投递记录」：状态码、错误、尝试次数；检查地址可达性与签名密钥；`risk.triggered` 只在风控触发时发送 |
| 风控暂停后如何继续 | 等待自动恢复，或在控制台「提前恢复」（保留连续风控次数）；同时完成微信要求的安全验证/重新登录 sidecar |
| SQLite 报锁定/损坏 | 确认只有一个 wx-bridge 进程使用该数据目录；恢复备份 |

## 9. 上线安全检查清单

- [ ] `curl -s http://127.0.0.1:8787/healthz` 返回 `{"ok":true,...}`；`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/readyz` 返回 200；匿名访问 `/api/accounts`、`/api/auth/session` 返回 401。
- [ ] API/CLI 管理令牌为高强度随机值（未使用示例/默认值），仅通过安全渠道分发；Web 管理密码未在非本机环境沿用默认 `1234`。
- [ ] 核心服务默认只监听 `127.0.0.1` 或私有网络；公网访问经 HTTPS 反向代理并限制来源 IP。
- [ ] sidecar 设置 `--api-key`，仅在可信网络可达；不用时关闭 sidecar。
- [ ] `WX_BRIDGE_ENABLE_DEV_ROUTES` 未启用；生产环境 `mock` 未启用（`/api/overview` 的 `features` 可核对）。
- [ ] 已配置数据目录备份；已记录恢复步骤。
- [ ] 已使用 Bot 令牌 / Webhook 签名密钥管理外部接入，并定期轮换。
- [ ] 已阅读 [反封治理说明](anti-ban.md) 与 [真实设备测试手册](real-device-test.md)，在测试账号上完成验证后再切到重要账号。
