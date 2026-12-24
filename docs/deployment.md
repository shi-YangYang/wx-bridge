# 部署与运维指南

wx-bridge 由两部分组成：

- **核心服务**：Node.js 24 单进程（HTTP API + 管理控制台静态文件 + SQLite + 调度器），可运行在 macOS / Linux / Windows。
- **sidecar**：运行在登录了微信的环境里（参考实现为 Windows + wxauto），核心主动连接它。

## 1. Docker Compose（推荐用于长期运行）

前置：Docker Engine 24+ 与 Compose v2。

```bash
# 在仓库根目录
docker compose up -d --build
docker compose logs -f wx-bridge        # 查看启动日志
docker compose exec wx-bridge cat /data/admin-token.txt   # 获取管理令牌
```

打开 `http://127.0.0.1:8787`，用管理令牌登录。数据保存在命名卷 `wxbridge-data`（容器内 `/data`：`wx-bridge.sqlite`、`admin-token.txt`）。

- 默认只把端口映射到宿主机 `127.0.0.1:8787`；需要局域网访问时改为 `"8787:8787"`，并放在反向代理 + HTTPS 之后（见第 4 节）。
- 自定义管理令牌：在项目根目录新建 `.env` 写入 `WX_BRIDGE_ADMIN_TOKEN=<至少 16 个字符>`（Compose 已通过 `WX_BRIDGE_ADMIN_TOKEN: ${WX_BRIDGE_ADMIN_TOKEN:-}` 传入容器；未设置或留空时首次启动自动生成到 `/data/admin-token.txt`），也可直接修改 `docker-compose.yml` 的 `environment`。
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

首次启动会生成 `data/admin-token.txt`（权限 0600），日志会打印该文件路径。健康检查为 `GET /healthz`（兼容别名 `GET /api/healthz`），匿名可用；`POST /api/auth/login` 是唯一匿名的 `/api/auth/*` 端点。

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
  npm test                            # 服务端 node:test（46 项）
  npm run typecheck                   # server + web
  cd sidecars/wxauto && python3 -m unittest -v test_sidecar.py   # sidecar 单元测试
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

## 5. 连接 Windows sidecar 的三种网络方式

| 方式 | 适用 | 做法 |
| --- | --- | --- |
| 同机（推荐本机部署） | 核心与 sidecar 都在同一台 Windows 机器 | sidecar 监听 `127.0.0.1:8790`，账号地址填 `http://127.0.0.1:8790` |
| 局域网 | 核心在 NAS/Linux，微信在另一台 Windows | sidecar `--host 0.0.0.0 --port 8790 --api-key <KEY>`，Windows 防火墙仅放行核心机器；账号地址填 `http://<Windows IP>:8790`。强烈建议走 Tailscale/WireGuard 等私有网络而不是公网 |
| SSH 隧道 | 不方便开放端口 | 在核心机器执行 `ssh -N -L 8790:127.0.0.1:8790 user@windows-pc`（Windows 需启用 OpenSSH Server），账号地址填 `http://127.0.0.1:8790` |

sidecar 的详细启动参数见 [`sidecars/wxauto/README.md`](../sidecars/wxauto/README.md)。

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
- **升级**：备份 → 更新代码/镜像 → `npm ci && npm run build` 或 `docker compose up -d --build` → 查看启动日志与 `/api/healthz` → 登录控制台确认账号在线与队列正常。
- **重置管理员令牌**：修改 `WX_BRIDGE_ADMIN_TOKEN` 或删除 `data/admin-token.txt` 后重启，旧 Cookie 全部失效。
- **导出/迁移账号**：账号与历史都在 SQLite 中，整体复制数据目录即可；sidecar 的 `apiKey` 以加密前明文形式存于 `adapter_config`（本地数据库），迁移时注意保护。

## 7. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WX_BRIDGE_PORT` | `8787` | HTTP 端口 |
| `WX_BRIDGE_HOST` | `127.0.0.1` | 监听地址；容器内用 `0.0.0.0` |
| `WX_BRIDGE_DATA_DIR` | 仓库根 `data/` | 数据目录（绝对路径或相对仓库根） |
| `WX_BRIDGE_ADMIN_TOKEN` | 自动生成 | 管理令牌，至少 16 字符；未设置时生成并写入 `admin-token.txt` |
| `WX_BRIDGE_TZ` | `Asia/Shanghai` | 免打扰时段、模板 `{{time}}` 与额度窗口展示使用的 IANA 时区 |
| `WX_BRIDGE_ENABLE_MOCK` | 非生产 `1` / 生产 `0` | 是否允许创建 mock 适配器账号 |
| `WX_BRIDGE_ENABLE_DEV_ROUTES` | `0` | 是否注册 `/api/dev/*`（仅演示与本地调试，生产禁用） |
| `WX_BRIDGE_LOG_LEVEL` | `info` | Fastify 日志级别；测试/演示用 `silent`/`warn` |
| `WX_BRIDGE_WEBHOOK_TIMEOUT_MS` | `8000` | 单次 Webhook 投递超时 |
| `WX_BRIDGE_TICK_MS` | `300` | 调度器轮询间隔（毫秒） |

## 8. 排障

| 现象 | 检查 |
| --- | --- |
| 登录提示令牌不正确 | 确认使用的是数据目录下 `admin-token.txt` 的内容（或环境变量值）；查看启动日志中的数据目录路径 |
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

- [ ] `curl -s http://127.0.0.1:8787/healthz` 返回 `{"ok":true,...}`；匿名访问 `/api/accounts`、`/api/auth/session` 返回 401。
- [ ] 管理令牌为高强度随机值（未使用示例/默认值），仅通过安全渠道分发。
- [ ] 核心服务默认只监听 `127.0.0.1` 或私有网络；公网访问经 HTTPS 反向代理并限制来源 IP。
- [ ] sidecar 设置 `--api-key`，仅在可信网络可达；不用时关闭 sidecar。
- [ ] `WX_BRIDGE_ENABLE_DEV_ROUTES` 未启用；生产环境 `mock` 未启用（`/api/overview` 的 `features` 可核对）。
- [ ] 已配置数据目录备份；已记录恢复步骤。
- [ ] 已使用 Bot 令牌 / Webhook 签名密钥管理外部接入，并定期轮换。
- [ ] 已阅读 [反封治理说明](anti-ban.md) 与 [真实设备测试手册](real-device-test.md)，在测试账号上完成验证后再切到重要账号。
