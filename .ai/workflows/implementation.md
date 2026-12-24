# 实施流程

1. 读 Spec、Plan、相关 Decision 与 `.ai/rules/`。
2. 确认当前位于 `dev` 分支、工作区状态清楚。
3. 按 Plan 顺序实施；每完成一个可独立验证的部分，运行相称检查并提交（用户已授权本项目每部分 commit）。
4. 提交前审查 `git diff --cached`，仅暂存本次改动；提交信息 `<type>: <中文说明>`。
5. 完成后输出 Implementation Report（Summary / Files Changed / Decisions / Validation / Limitations）。
6. 由独立验收步骤依据 `spec.md` 检查并写入 `acceptance.md`；`FAIL` 则返工后重验。

## 检查规模

- 纯文档：审阅 diff 与链接即可。
- 单模块逻辑：对应测试文件。
- 跨模块（服务 + 路由 + 适配器）：`npm test`、`npm run typecheck`。
- 涉及构建/部署：追加 `npm run build` 与生产启动冒烟。

## 禁止

- 绕过 outbox/Governor 直发消息。
- 为通过检查删除或放宽断言。
- 未运行的验证写成通过。
- 提交真实令牌、Cookie、数据库文件。
