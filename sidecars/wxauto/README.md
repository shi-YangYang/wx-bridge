# wxauto sidecar — Windows 微信桌面适配器

`wxauto_sidecar.py` 实现 [Sidecar Protocol v1](../../docs/sidecar-protocol.md)，把 Windows 上已登录的微信桌面客户端（wxauto / wxautox）接入 wx-bridge 核心。

- 只使用 Python 标准库提供 HTTP + SSE 服务；`wxauto` 仅在 `--driver wxauto` 时按需导入。
- 所有外发限流、队列、风控熔断都在 wx-bridge 核心完成；sidecar 只负责“收消息、发消息、抛错误”。

## 前置条件

1. Windows 10/11，已登录微信桌面版（wxauto 3.9.x 对应微信 3.9.x；wxautox v4 对应其支持的客户端版本）。
2. 按 [wxauto 文档](https://docs.wxauto.org/) 安装并激活 wxauto（`wxautox`）或已具备可导入的 `wxauto` 模块。
3. Python 3.9+。

> 本项目不对 wxauto 的授权、可用性或账号风控结果作任何保证；请先用自己的小号/测试账号验证。sidecar 通过 UI 自动化操作已登录客户端，不注入进程、不破解协议。

## 快速开始

```powershell
cd sidecars\wxauto
python wxauto_sidecar.py --wxauto-module wxautox --chats "张三,项目群,文件传输助手" --port 8790 --api-key "<随机长密钥>"
```

- `--chats`：需要监听的聊天名称（与微信会话列表显示名称一致）。wxauto 的 `AddListenChat` 只监听显式指定的会话；**新会话出现后需将其加入 `--chats` 并重启 sidecar**。不传时会尝试从 `wx.GetSession()` 读取当前会话列表，可能受 wxauto 版本影响。
- `--wxauto-module`：`wxauto` 或 `wxautox`（默认 `wxauto`）。
- `--host 0.0.0.0`：当 wx-bridge 核心运行在另一台机器（例如 Linux 服务器或 macOS）时使用，并确保用防火墙限制来源。
- `--api-key`：与 wx-bridge「账号 → Sidecar 地址 / API Key」中的值一致；留空表示不鉴权（仅建议本机回环使用）。

启动后核心服务的连接地址填 `http://<这台机器的 IP>:8790`，保存后账号应显示为**在线**。

## 联调与冒烟

在核心服务所在机器（macOS / Linux 也可以）：

```bash
# 1) 健康检查
node scripts/smoke-sidecar.mjs --url http://127.0.0.1:8790 --api-key "<同一密钥>"

# 2) 监听 15 秒 SSE，同时用另一个微信给被监听的会话发一条消息，应打印 event: message
node scripts/smoke-sidecar.mjs --url http://127.0.0.1:8790 --api-key "<同一密钥>" --listen 15

# 3) 主动发送一条消息（会直接调用 wxauto，不经过 wx-bridge 队列；仅用于验证 sidecar 发送能力）
node scripts/smoke-sidecar.mjs --url http://127.0.0.1:8790 --api-key "<同一密钥>" --to "文件传输助手" --text "wx-bridge sidecar smoke test"
```

无 Windows 环境时可用 mock 驱动验证整条 HTTP/SSE 链路：

```bash
python3 sidecars/wxauto/wxauto_sidecar.py --driver mock --port 8790 --api-key test-key --mock-greeting
curl -s http://127.0.0.1:8790/health -H "Authorization: Bearer test-key"
```

然后在 wx-bridge「账号」页以 Sidecar 地址 `http://127.0.0.1:8790`、API Key `test-key` 添加账号，即可看到在线状态、入站消息与自动回复全链路。

## 本地单元测试（无需 Windows / wxauto）

```bash
cd sidecars/wxauto
python3 -m unittest -v test_sidecar.py
```

## 故障与错误分类

| 现象 | sidecar 行为 | 核心侧结果 |
| --- | --- | --- |
| `SendMsg` 抛出含“频繁 / 频率 / 验证 / 限制 / 异常 / 风控”的异常 | 仅返回 `error.code=risk`（不再另发 SSE `risk`，避免双计） | 账号立即风控暂停（1h 起逐级升级），任务保留待恢复且不受普通重试上限约束 |
| 消息含“未找到 / 不存在 / not found” | `error.code=invalid` | 任务直接失败，不重试 |
| 含“未登录 / 登录 / 窗口” | `error.code=offline` | 任务延迟重试 |
| 其它异常或未知错误 | `error.code=transient` | 指数退避重试 |
| `WxResponse.is_success == False` 且文案含风控关键词 | 按文案分类返回 `error.code=risk` | 风控暂停（同首行） |
| `WxResponse.is_success == False` 其它文案 / 返回布尔 `False` | `error.code=transient` + 原始 message | 指数退避重试（最多 3 次尝试） |

`classify_exception()` 是启发式映射，如你的 wxauto 版本错误文案不同，改 `sidecars/wxauto/wxauto_sidecar.py` 中该函数即可。

## 已知限制

- 仅支持文本入站/出站；图片、文件等入站消息会以 `kind=image/file/...` 上报并在控制台展示，但不会被自动回复，也不能经侧车发送。
- 强依赖 wxauto 版本与微信客户端 UI；微信更新后可能需要更新 wxauto 或调整驱动。
- 本参考实现尚未在 Windows 真机上执行验证（开发机为 macOS，且无授权 wxauto）。协议层已通过 `test_sidecar.py` 与 Node 侧 `server/test/sidecar.test.ts`（假 sidecar）验证；真实设备验证步骤见 [docs/real-device-test.md](../../docs/real-device-test.md)。
- 本项目不会绕过验证码、人脸验证或风控；遇到验证请按微信提示人工处理，并在 wx-bridge 中恢复暂停。
