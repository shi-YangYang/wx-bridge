# 实施流程

1. 阅读 `AGENTS.md`、`.ai/rules/backend-design.md`、`.ai/rules/frontend-design.md`、`history.md` 与本次任务相关代码。
2. 确认当前位于 `dev` 分支、工作区状态清楚；存在用户未提交改动时不得覆盖。
3. 明确本次任务范围、验收点与影响模块。复杂任务先在对话中给出简短计划，不再生成独立的 spec / plan / decision 文档。
4. 按依赖顺序实施；每完成一个可独立验证的部分，运行相称检查并提交。提交前审查 `git diff --cached`，仅暂存本次改动；提交信息 `<type>: <中文说明>`。
5. 复杂任务完成后进行独立复核或测试复验，FAIL 则修复并重跑；验收结论直接写在对话回复中，必要时只把阶段摘要写入 `history.md`，不生成 acceptance / implementation / rework 文档。
6. 完成后在回复中输出：变更摘要、关键文件、验证结果、未验证项与已知限制。

## 检查规模

- 纯文档：审阅 diff。
- 单模块逻辑：对应测试文件。
- 跨模块（服务 + 路由 + 适配器）：`npm test`、`npm run test:cli`、`npm run typecheck`。
- 涉及构建/部署：追加 `npm run build` 与生产启动冒烟。
- 涉及原生内核：追加 `cargo check -p wx-native --manifest-path native-core/Cargo.toml` 及相应 Rust 测试。

## 文档与仓库约束

- 不新增 README、方案、决策、实施报告、验收报告等 `.md` / `.docx` 文档；只允许维护 `AGENTS.md`、前后端设计规范、本流程和 `history.md`。
- 只保留根目录 `LICENSE`（MIT，`shi-yangyang`）；不新增其他许可证或第三方许可声明文件。
- 真实凭证、Cookie、数据库文件、密钥不入库。

## 禁止

- 绕过 outbox/Governor 直发消息。
- 为通过检查删除或放宽断言。
- 未运行的验证写成通过。
- 生成未经用户要求的额外文档或许可证文件。
