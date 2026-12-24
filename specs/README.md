# Specs 管理说明

本目录管理 wx-bridge 的功能规格与验收记录，遵循团队 SDD 规范。

## 目录约定

- `specs/_template/`：模板，不直接修改为具体需求。
- `specs/spec-XXX-short-name/`：一个独立需求一个目录。
  - `spec.md`：实现什么、为什么、边界与验收清单（需求与验收依据）。
  - `plan.md`：如何实现（模块、顺序、数据流、接口、测试计划、风险）。
  - `acceptance.md`：独立验收结果（`PASS` / `FAIL`）、覆盖情况、验证证据、遗留问题。
  - `rework.md` / `implementation.md`（可选）：返工记录与实施报告。

## 命名与生命周期

1. 编号三位递增：`spec-001-wx-bridge-core`、`spec-002-...`。
2. 生命周期：`Draft → Ready（关键决策确认）→ Implementing → Accepting → PASS / FAIL →（返工）→ PASS`。
3. 验收必须由独立于实施的 Agent 或独立审查步骤执行；验收者不修改业务代码。
4. 未通过（`FAIL`）时由新的实施步骤修复后重新验收，直到 `PASS` 或用户明确接受遗留问题。

## 验收结果

- `PASS`：spec.md 的验收清单逐项满足，验证证据与风险相称。
- `FAIL`：存在未满足项、回归风险或未记录的验证缺口；须列出具体问题与返工要求。
- 未执行的验证（例如缺少 Windows 真机）必须如实写入 `acceptance.md`，不得写成通过。
