# 部署与运维指南

wx-bridge 的真实微信全栈由同一台主机上的三层服务组成：wx-bridge 原生内核 daemon（`127.0.0.1:18990`）、native_core sidecar（`127.0.0.1:18991`）与 wx-bridge 核心（`127.0.0.1:8789`，Fastify + SQLite + outbox/Governor/调度器）。核心主动通过 HTTP + SSE 连接 sidecar。

**本项目只有一个受支持的启动入口：`npm run dev`。** 本地与服务器都使用它；旧的独立 `:8787` 核心、仓库 `./data` 数据目录与 `npm start` 启动方式已废弃（`npm start` 会直接报错并提示改用 `npm run dev`）。

## 1. 唯一启动入口 `npm run dev`

前置条件：Node.js ≥ 24、npm、Python 3.9+，以及按 [scripts/build-native-core.sh](../scripts/build-native-core.sh) 构建好的原生 `wx` 内核（已安装可跳过）。

```bash
# 在仓库根目录执行
npm install
bash scripts/build-native-core.sh   # 首次且尚未安装原生内核时
npm run dev
```

`npm run dev`（[scripts/dev.mjs](../scripts/dev.mjs)）按顺序完成：

1. 构建最新 `web/dist` 与 `server/dist`；构建失败则不启动任何服务。
2. 调用 CLI 登录流程：复用已保存的微信设备登录态；首次或失效时启动一次性扫码登录页 `127.0.0.1:18992` 并打印 URL/二维码路径。
3. 启动原生内核 daemon（`127.0.0.1:18990`）、sidecar（`127.0.0.1:18991`）与核心（`127.0.0.1:8789`）；核心继续使用原有 SQLite 数据与账号。
4. 启动 Vite 控制台（`http://127.0.0.1:5173`），`/api`、`/api/events` 代理到同一个核心 `http://127.0.0.1:8789`。
5. 前台等待；收到 `Ctrl+C` / `SIGTERM` 时先停止 Vite，再按 `sidecar → 核心 → 原生 daemon` 顺序停止全部服务并清理 pid 文件。

打开 **http://127.0.0.1:5173** 使用带热更新的控制台；核心也直接托管刚构建好的控制台 **http://127.0.0.1:8789**。不要同时运行 `npm run dev -w server`、`npm run dev -w web`、`npm run cli -- login/up/serve`、`node server/dist/index.js` 或旧的 `npm start` 作为另一套入口。

**首次/服务器扫码登录**：一次性登录页只监听 `127.0.0.1:18992`，可这样访问：

```bash
ssh -N -L 18992:127.0.0.1:18992 user@server   # 本地执行，然后打开 http://127.0.0.1:18992
scp user@server:~/.local/state/wx-bridge/login/qr.png ./   # 或复制服务器保存的二维码图片
```

后续通常只需重新运行 `npm run dev` 即可复用登录态；需要强制重新扫码时执行 `npm run dev -- --force-qr`。不要把 `18990`、`18991`、`18992` 或 `5173` 暴露到公网。

## 2. 数据、登录态与端口

登录态、数据库、配置与日志全部保存在 XDG 目录（不再使用仓库 `./data`）：

| 用途 | 默认路径（权限） |
| --- | --- |
| CLI 配置与密钥 | `~/.config/wx-bridge/config.json`、`secrets/{agent.token,admin.token,sidecar.key,onebot.token}`（600） |
| 原生内核设备信任/账号 | `~/.local/share/wx-bridge/native-core/data`（700） |
| 核心 SQLite（消息、规则、队列） | `~/.local/share/wx-bridge/core/wx-bridge.sqlite`（目录 700） |
| pid / 命令锁 | `~/.local/state/wx-bridge/run`（700） |
| 日志 | `~/.local/state/wx-bridge/logs/{native-core.log,sidecar.log,core.log}`（启动前与运行巡检按 10 MiB × 3 份轮转） |
| 登录二维码 | `~/.local/state/wx-bridge/login/qr*.png`（仅登录期间） |

默认端口：核心 `8789`、Vite `5173`、原生 daemon `18990`、sidecar `18991`、一次性登录页 `18992`。服务端健康检查：存活 `GET /healthz`（兼容 `/api/healthz`），就绪 `GET /readyz`（数据库可查且发送调度器运行中返回 200，否则 503，匿名只读）。核心需对外访问时，仅通过 HTTPS 反向代理暴露 `8789` 并限制来源。

## 3. 测试与开发

```bash
npm run dev           # 统一入口，自动构建后启动真实全栈与 Vite 控制台
npm run build         # 手动重建 web/dist 与 server/dist（日常不必单独执行）
npm test              # 服务端 node:test（119 项）
npm run test:cli      # CLI 单元与 fake-core 集成测试（32 项）
npm run typecheck     # server + web 类型检查
cd sidecars/native_core && python3 -m unittest -v test_sidecar.py   # sidecar（28 项）
```

`npm run dev` 不再启用 mock 适配器（核心固定 `WX_BRIDGE_ENABLE_MOCK=0`）；控制台连接的是真实 sidecar 账号与原有登录态。

## 4. 远程访问与反向代理

wx-bridge 没有多租户隔离；对外暴露时务必使用 HTTPS 并限制来源。核心 `8789` 同时托管构建后的静态控制台；Vite `5173` 仅用于本机开发热更新。

**Caddy（自动 HTTPS）**

```caddyfile
bridge.example.com {
    reverse_proxy 127.0.0.1:8789
}
```

**Nginx**

```nginx
server {
    listen 443 ssl http2;
    server_name bridge.example.com;
    # ssl_certificate ...; ssl_certificate_key ...;

    location / {
        proxy_pass http://127.0.0.1:8789;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
    }

    location = /api/events {
        proxy_pass http://127.0.0.1:8789;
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

`/api/events` 是 SSE 长连接，代理不得缓冲。Cookie 默认未加 `Secure`（兼容本机 HTTP）；公网使用务必只走 HTTPS。管理密码默认 `1234`，对非本机环境请用 `WX_BRIDGE_ADMIN_PASSWORD` 修改；API/CLI 使用管理令牌 `~/.config/wx-bridge/secrets/admin.token`（或 `WX_BRIDGE_ADMIN_TOKEN`）。

## 5. 服务器长期运行

仍以 `npm run dev` 作为唯一启动命令，可由 systemd 托管该前台进程（示例按实际 npm/路径、用户调整；未在真实 Linux 宿主上实际安装验证）：

```ini
[Unit]
Description=wx-bridge unified dev stack
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=wxbridge
Group=wxbridge
WorkingDirectory=/opt/wx-bridge
Environment=HOME=/home/wxbridge
Environment=NODE_ENV=production
Environment=WX_BRIDGE_TZ=Asia/Shanghai
EnvironmentFile=-/etc/wx-bridge/wx-bridge.env
ExecStart=/usr/bin/npm run dev
Restart=on-failure
RestartSec=5
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
```

- 环境文件保存 `WX_BRIDGE_AGENT_API_KEY`、`WX_BRIDGE_ADMIN_PASSWORD`、可选 `WX_BRIDGE_AGENT_*` 等敏感变量，权限 600，不提交仓库。
- 首次启用前先以服务用户在前台运行一次 `npm run dev` 完成扫码（或准备好 SSH 端口转发访问 18992）；之后由 systemd 启动会复用已保存设备信任。
- `npm run dev` 的包装器负责构建、登录、三层服务与 Vite 的完整生命周期；不能在 unit 中改用 `npm start`、裸核心或另起一套 CLI up。
- CLI 管理/排障命令仍操作同一全栈：

```bash
npm run cli -- status --json    # 三层服务、账号与 /readyz 状态
npm run cli -- doctor           # 运行时/内核/权限/端口/鉴权/就绪自检
npm run cli -- logs sidecar --follow
npm run cli -- send <会话ID> <文本...>
```

`status --json` 的 `mode` 为 `local`/`remote`，`core.ready` 与 `core.checks` 来自 `/readyz`；核心存活但数据库/调度器未就绪时返回 1。

**远程 CLI 管理（仅管理，不是启动方式）**：核心可通过 HTTPS 反向代理对外后，在另一台机器设置 `WX_BRIDGE_CORE_URL=https://bridge.example.com` 与 `WX_BRIDGE_ADMIN_TOKEN` 使用 `status`、`doctor`、`send`（媒体经 `/api/media` 上传）、`messages`、`users`、`rules`、`agent`、`onebot`。远程模式强制环境令牌、不读取本地 `admin.token`，HTTP 客户端拒绝重定向；`login/up/down/serve/db/chats/logs/systemd` 等本机命令在远程模式被拒绝。

## 6. 备份、恢复与升级

- **备份内容**：`~/.local/share/wx-bridge`（原生内核设备信任与数据、核心 SQLite 及可能的 `-wal`/`-shm`）与 `~/.config/wx-bridge`（配置与令牌，注意保护），必要时包含 `~/.local/state/wx-bridge` 日志。不要提交到 Git。
- **停止写入后备份**：停止 `npm run dev`（Ctrl+C / systemd stop）后打包上述目录；运行中备份可用 `sqlite3 ~/.local/share/wx-bridge/core/wx-bridge.sqlite ".backup '/backup/wx-bridge-$(date +%F).sqlite'"`。
- **恢复**：停止服务 → 替换数据目录 → 运行 `npm run dev`；数据库迁移只会向前执行，旧代码不能打开更新版本的 schema。
- **升级**：备份 → 更新代码 → `npm install` → `npm run dev`（自动重建 web+server 并复用登录态）；查看 `/healthz`、`/readyz` 与控制台账号/队列状态。
- **重置管理员令牌/密码**：修改 `WX_BRIDGE_ADMIN_TOKEN` 或调整 `~/.config/wx-bridge/secrets/admin.token` 后重启；Web 密码用 `WX_BRIDGE_ADMIN_PASSWORD`。
- **不要**把旧的仓库 `./data` 或 `:8787` 核心数据当成当前全栈数据；当前登录态与 SQLite 位于上述 XDG 路径。

## 7. 常用环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WX_BRIDGE_CORE_PORT` | `8789` | 统一核心端口（CLI 专用覆盖项，优先级高于 `WX_BRIDGE_PORT`） |
| `WX_BRIDGE_PORT` | `8789`（回退） | 兼容标准端口覆盖；`npm run dev` 下映射到同一核心 |
| `WX_BRIDGE_HOST` | `127.0.0.1` | 核心监听地址；对外只经 HTTPS 反向代理暴露 |
| `WX_BRIDGE_DATA_DIR` | XDG 核心目录 | 仅在本次进程覆盖核心 SQLite 目录（相对路径相对仓库根，不写回配置） |
| `WX_BRIDGE_ADMIN_TOKEN` | 自动生成/令牌文件 | 核心管理令牌，至少 16 字符，不写入配置 |
| `WX_BRIDGE_ADMIN_PASSWORD` | `1234` | Web 控制台登录密码，对外使用前请修改 |
| `WX_BRIDGE_TZ` | `Asia/Shanghai` | 免打扰、模板与额度窗口时区 |
| `WX_BRIDGE_AGENT_ENABLED` / `WX_BRIDGE_AGENT_*` | — | 传给核心的 Agent Provider 配置（如启用） |
| `WX_BRIDGE_DEV_API_TARGET` | `http://127.0.0.1:8789` | Vite `/api` 代理目标，由 `npm run dev` 按当前核心地址自动设置 |
| `WX_BRIDGE_AGENT_PORT` / `WX_BRIDGE_SIDECAR_PORT` / `WX_BRIDGE_LOGIN_PORT` | `18990` / `18991` / `18992` | 原生 daemon / sidecar / 登录页端口 |

## 8. 排障

| 现象 | 检查 |
| --- | --- |
| 账号列表为空/登录态没了 | 确认运行的是统一 `npm run dev`（核心 `8789`、XDG 数据目录）；旧仓库 `./data` 与 `:8787` 核心已废弃，不再包含真实登录态。 |
| 首次启动停在登录 | 查看终端打印的登录页 URL/二维码路径；服务器按第 1 节做 SSH 端口转发；登录失效可 `npm run dev -- --force-qr`。 |
| 控制台能开但接口 401/未登录 | 使用 `http://127.0.0.1:5173` 或 `http://127.0.0.1:8789`；重新用 Web 管理密码登录；检查反向代理是否改写 Cookie 或缓存 `/api/*`。 |
| 核心存活但 status 返回 1 | 查看 `GET /readyz` 与 `npm run cli -- status --json`；检查核心日志与 SQLite 是否可读、调度器是否运行。 |
| 账号离线 | `npm run cli -- status`；查看 sidecar/native-core 日志；确认只有一套 `npm run dev` 在运行。 |
| 自动回复不入队 | 检查规则启用/优先级/范围、@ 要求、冷却/日上限、账号在线与暂停状态；使用控制台规则试跑。 |
| 队列一直排队 | 查看发送队列原因：`quiet_hours`、额度、账号离线/暂停、风控暂停、主动消息额度等。 |
| 回复过期 | 回复有效期默认 300 秒；被免打扰或额度延迟超期会过期而非补发。 |
| Webhook 没收到 | 查看投递记录的状态码/错误/尝试次数，检查地址与签名密钥；`risk.triggered` 仅在风控触发时发送。 |
| SQLite 锁定/损坏 | 确认没有同时运行 `npm run dev` 之外的第二套核心；停止后恢复备份。 |

## 9. 上线安全检查清单

- [ ] 仅通过 `npm run dev` 启动；没有旧的 `npm start`、独立 `:8787` 核心或第二份 `./data` 进程。
- [ ] `curl -s http://127.0.0.1:8789/healthz` 返回 `{"ok":true,...}`；`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8789/readyz` 返回 200；匿名访问 `/api/accounts`、`/api/auth/session` 返回 401。
- [ ] 管理令牌为高强度随机值，仅通过安全渠道分发；Web 管理密码未沿用默认 `1234`。
- [ ] 核心/Vite/登录页/sidecar/原生内核只监听 `127.0.0.1` 或私有网络；公网经 HTTPS 反向代理并限制来源。
- [ ] sidecar API Key 权限为 600；不暴露 `18990/18991/18992/5173` 到公网。
- [ ] 已备份 XDG 配置、登录数据与 SQLite，并记录恢复步骤。
- [ ] 已配置 Bot 令牌/Webhook 密钥并定期轮换；已阅读 [反封治理说明](anti-ban.md) 与 [真实设备测试手册](real-device-test.md)。
