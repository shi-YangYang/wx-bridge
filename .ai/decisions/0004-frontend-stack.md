# Decision 0004 — 管理控制台前端选型

## Context

`.ai/rules/frontend-design.md` 要求 Web 优先 React、必须使用第三方组件库并优先 beui。beUI（beui.dev）是经 shadcn registry 分发的 Motion + Tailwind 动画组件集合（如 `animated-badge`、`number`、`sparkline`），提供状态徽章与数字动画，但不提供表格、表单、抽屉、日期选择等数据密集的管理后台控件。

## Decision

- 使用 **React 19 + Vite + TypeScript**，数据层用 TanStack Query。
- **beUI 作为动效组件来源**：通过 beUI registry（`https://beui.dev/r/{slug}`）引入 `animated-badge` 与 `number` 源码及其辅助文件（`lib/ease.ts`、`lib/utils.ts`、`components/motion/animated-number.tsx`），用于账号状态徽章与概览统计数字。为编译其 Tailwind 类名，引入 Tailwind CSS v4 并定义 shadcn 语义令牌映射到项目主题。
- **Ant Design 6 承担数据密集控件**：表格、表单、Modal、Drawer、Select、InputNumber、日期/时间、Popconfirm、message 反馈。这是「beui 不兼容/不覆盖的部分选用其他兼容组件库」的落地：beUI 没有对应控件，AntD 是 React 生态成熟选择。
- 主题：深松绿侧栏 + 米白内容底 + WeChat 绿强调色（`#07C160` 系），AntD `ConfigProvider` 令牌集中在 `web/src/theme.ts`，全局 CSS 变量与全部自定义样式在 `web/src/styles/index.css`（由 `main.tsx` 引入；Tailwind 仅生成 theme/utilities 支撑 beUI 类名，不引入 preflight）。
- 禁止在正式界面放「模拟消息」「演示数据」面板；模拟能力只存在于服务端 dev 路由与脚本。

## Consequences

- 构建链多一个 Tailwind 插件，但仅用于 beUI 组件类的生成；主界面样式仍由 AntD 主题 + 少量 CSS 控制。
- beUI 源码随仓库保存（MIT 风格开源组件，保留来源注释），不依赖运行时 CDN。
- 若后续升级 AntD/React 出现不兼容，改动集中在 `web/src/theme.ts` 与 `web/src/main.tsx`。
