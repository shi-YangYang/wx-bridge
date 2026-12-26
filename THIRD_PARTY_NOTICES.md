# 第三方组件声明

本仓库的原创代码、文档与脚本适用根目录 [`LICENSE`](LICENSE) 中的
**wx-bridge 自有许可协议（Proprietary License）**。以下第三方组件不由
wx-bridge 项目拥有，仍适用各自许可；本项目的许可不改变、也不替代这些许可。

## wx-bridge Native Core（MIT 许可的初始代码）

- 初始代码项目：<https://github.com/thisnick/agent-wechat>，参考提交 `7d761b35da6f47dee052b20f5b4770592264c807`（原项目版本 4.16.0）
- 使用方式：初始源码已纳入本仓库 `native-core/`，由 wx-bridge 重新命名、组织、维护并扩展（包括原生好友拒绝等）；`scripts/build-native-core.sh` 只从仓库内源码构建，不下载外部程序。
- 归属与许可：初始代码及衍生源码适用 MIT 许可；原版权声明保留在 [`native-core/LICENSE`](native-core/LICENSE) 与本文件中。wx-bridge 对自有改造部分主张相应权利；本仓库根 `LICENSE` 不改变第三方原有许可。
```text
MIT License

Copyright (c) 2026 Nick Yu and contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## npm 依赖与其它组件

`server/`、`web/` 与根目录安装的 npm 依赖（如 Fastify、React、Ant Design 等）
保留各自 npm 包内的 `LICENSE` 与版权声明；前端内按来源保留注释的组件
（例如 `.ai/decisions/0004-frontend-stack.md` 中记录的 beUI 组件，以及从 `https://beui.dev/r/morphing-lightbox` 引入的 Image Viewer / morphing-lightbox 源码及其辅助文件）同样适用
其原有许可。升级或再分发依赖时请保留对应许可文件。

本项目是非官方项目，与腾讯 / 微信及上述第三方项目的作者无隶属或背书关系。
