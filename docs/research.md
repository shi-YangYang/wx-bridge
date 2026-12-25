# 调研：2026 年个人微信机器人方案盘点与 wx-bridge 的选型

> 说明（2026-12-25 更新）：本文是 2026-12-24 的初版调研记录，保留当时的备选方案对比。当前已实现并验证的传输路线为 **Agent WeChat 原生协议（MIT，Rust）+ `sidecars/agent_wechat` + wx-bridge CLI**；早期 Windows/wxauto 适配器已移除。实际接入与验证状态以 [cli/README.md](../cli/README.md) 和 [real-device-test.md](real-device-test.md) 为准。

> 调研日期：2026-12-24。以下仓库数据来自 GitHub 页面 / API 与官方文档的实时抓取，生态变化快，接入前请再次核对。

## 结论先行

1. **没有任何单一开源项目同时满足**：2026 年仍活跃、开源免费、可在 macOS 开发机直接跑通真实个人微信号。
2. 生态被持续收紧：Web 协议基本不可用，Hook 项目归档或随微信更新失效，协议 API 走向商业授权，桌面 UI 自动化库转向付费激活。
3. 因此 wx-bridge **不重写协议**，而是做一个稳定的桥接与治理核心：统一账号状态、消息模型、自动回复、发送队列、防封 Governor、Bot API 与 Webhook，再通过 **Sidecar Protocol** 对接任意仍可用的微信传输。
4. 对个人自用、低风险优先的场景，推荐路线是：**Windows 微信桌面客户端（已登录本人账号）+ UI 自动化 sidecar（wxauto 系）**；对愿意承担更高账号风险、具备协议 API 凭证的用户，可用协议 sidecar 接入 GWPad 等服务。

## 候选项目对比

| 项目 | 类型 | 2026-12 状态（核实） | 优点 | 主要问题 | wx-bridge 取舍 |
| --- | --- | --- | --- | --- | --- |
| [Wechaty](https://github.com/wechaty/wechaty) | SDK + Puppet 抽象 | 活跃（约 23.7k★，Apache-2.0，调研当日仍有提交） | 生态成熟、API 抽象好、多语言社区 | 本体不含协议，能力取决于 puppet；Web 协议不可用，多数 puppet 依赖付费服务或 Windows Hook | 借鉴其「统一接口 + 可插拔驱动」思想；不直接依赖 Wechaty 运行时 |
| [WeChatFerry](https://github.com/lich0821/WeChatFerry) | Windows Hook（DLL 注入） | 仓库已于 2026-07-10 归档（约 6.8k★） | 曾是最流行的免费 Hook 方案、能力全 | 已停更；依赖特定微信 3.9.x 版本；注入易被客户端更新破坏；账号风险高 | 不内置；用户可自写 sidecar 封装 |
| [wxauto](https://github.com/cluic/wxauto)（[文档](https://docs.wxauto.org/)） | Windows UI Automation | 活跃；文档明确 v4.0 需在官网购买激活码；旧版 v3.9 文档仍在 | 不注入不破协议，只操作已登录客户端界面；对协议层检测相对友好 | 依赖窗口布局与版本，脆弱、速度慢；v4 为商业授权 | 作为参考 sidecar 的主要驱动（同时兼容 `wxauto`/`wxautox` 导入） |
| [WeChatPadPro](https://github.com/WeChatPadPro/WeChatPadPro) → [GWPad](https://gwpad.com/) | Pad 协议 API | 活跃（约 2.7k★）；新版需厂商客户端密钥 + 账号 Access Token；本地版 Docker 仅 Linux x86-64 | HTTP API + WebSocket 推送，功能全，语言无关 | 需商业凭证；协议侧风控严（官方 README 自述掉线/封禁等级与新号限制）；第三方服务停服即不可用 | 不直接集成；可通过 sidecar 接入其 HTTP API |
| [Gewechat](https://github.com/Devo919/Gewechat) | Pad 协议 REST API | 已停止维护，仓库仅作技术归档（README 明确声明） | 曾提供最简单的开源协议 API | 镜像、部署、支持均已下线 | 排除 |
| [WeChatTweak-macOS](https://github.com/sunnyyoung/WeChatTweak-macOS) | macOS 客户端补丁 | 活跃（约 13.8k★，AGPL-3.0） | 防撤回、防升级、多开 | 不提供消息收发 API，不是机器人方案 | 不使用 |
| wechaty 生态 / 托管 HTTP API（如各类商业平台） | SaaS / Puppet Service | 视厂商而定 | 接入成本低 | 按量计费、数据经第三方、账号风险由平台策略决定 | 可通过 HTTP sidecar 对接，非默认 |

其他信息：

- 微信官方 2026-12 仍在更新桌面客户端（官网日志列出 4.2.2 for Windows/Mac）；非官方方案需持续跟进版本。
- 多篇 2026 年行业文章（如 BeiDou WeChat 的方案盘点）将路线归纳为 Hook / 协议模拟 / Wechaty / UI 自动化 / 托管 API，并指出行为检测（消息频率、操作序列、设备与 IP 一致性）是当前主要封控维度。这与 wx-bridge 把「频率与行为治理」放在核心层的判断一致。

## 为什么不是「clone 一个现有项目改改」

- `wxauto`、`WeChatFerry` 是**传输库**，没有队列、限流、风控熔断、规则、Bot API 或管理台；把它们作为 sidecar 复用比 fork 更合理。
- Wechaty 是**同层框架**，自带 Puppet 协议与插件生态；fork 成本高且绑定其运行时。wx-bridge 用 Sidecar 协议保持语言无关。
- 现有项目普遍缺少「发送前预算 + 发送时判定 + 失败熔断 + 可审计决策」的完整闭环。wx-bridge 的差异化就在这里。

## 防封策略的调研要点（转化为 Governor 设计）

来源：GWPad 官方文档的风控章节、BeiDou 2026 盘点、wxauto 文档与通用账号安全经验。均为经验阈值，**不保证避免封号**。

- 新登录/新设备账号有 24–72 小时「非安全期」，高风险操作受限 → **养号爬坡**：新账号默认 5 天额度系数 20%→100%，期间上限逐步放开。
- 高频操作（短时间大量消息、批量加人、拉群）是首要行为特征 → **全局分钟/小时/日三级限额 + 单会话限额 + 最小间隔 + 随机抖动 + 串行发送**。
- 主动骚扰（对无交互对象群发）风险最高，正常回复风险较低 → **回复窗口**：仅近期主动联系过机器人的会话才享有更短间隔与豁免；主动消息有独立日限额与免打扰时段。
- 相同文案发往多个对象易被判营销 → **重复内容拦截 + 跨会话群发模式拦截**。
- 拟人节奏：即时秒回、机械等间隔也是特征 → **拟人打字延迟**（随文本长度 1.2–5 秒）+ 发送间抖动。
- 风控触发后继续硬发会升级处罚 → **熔断**：识别 `rate_limited/verification_required/environment_abnormal` 信号即暂停账号，冷却 1h→4h→16h→24h，任务保留但不发送。
- 行为审计与人工兜底：所有决策可解释，控制台可随时暂停发送；7 天无风控重置等级。

## 本机真实验证的环境事实

- 开发机为 macOS 26.4（arm64），已安装并运行微信 4.2.1（`/Applications/WeChat.app`），Node v24.24.0，Docker 29.7.2。
- 尝试通过 Computer Use 读取微信窗口时，APP 访问审批超时（`APP_ACCESS_TIMED_OUT`），未获得控制授权；AppleScript 探测同样无响应。按规则未重试。
- 因此本机未执行真实微信账号的收发测试；改用 Sidecar 协议级测试（假 sidecar 服务）+ mock 端到端测试验证核心，真实设备步骤见 `docs/real-device-test.md`。

## 参考链接

- Wechaty: https://github.com/wechaty/wechaty
- WeChatFerry: https://github.com/lich0821/WeChatFerry
- wxauto: https://github.com/cluic/wxauto · https://docs.wxauto.org/
- WeChatPadPro / GWPad: https://github.com/WeChatPadPro/WeChatPadPro · https://gwpad.com/
- Gewechat（归档）: https://github.com/Devo919/Gewechat
- WeChatTweak-macOS: https://github.com/sunnyyoung/WeChatTweak-macOS
- beUI: https://beui.dev/ · Agent 指南: https://beui.dev/docs/ai-agents.md
