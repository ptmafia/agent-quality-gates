# 贡献指南：把一次踩坑变成一条新的棘轮规则

每次遇到「AI 反复写错、靠 Prompt 叮嘱也没用」的问题，可以按下面 3 步把它固化成机械门禁。

## 1. 选对归属位置

- **TypeScript 规则**：加到 [ts-quality/src/plugin-slop.mjs](./ts-quality/src/plugin-slop.mjs)，并在 [ts-quality/src/eslint-preset.mjs](./ts-quality/src/eslint-preset.mjs) 中启用（如果是特定框架规则，建议顺手加一个默认开关选项）。
- **Python 规则**：加到 [py-quality/src/pt_py_quality/slop_ast.py](./py-quality/src/pt_py_quality/slop_ast.py)。

## 2. 报错消息必须写「三段式」

不要只报错名，要写给 Coding Agent 看：

```text
[<防线分类>] <拦截原因与工程风险>。替代方案：<具体可执行的改法或替代 API>。
```

检验标准：把这段报错贴回给 Claude / Codex / Cursor，不补充任何上下文，它能不能一次改成你想要的代码。

## 3. 补齐正反例单测并跑绿

- TypeScript：在 [ts-quality/tests/slop-rules.test.mjs](./ts-quality/tests/slop-rules.test.mjs) 补至少 1 条反例（确认拦截且包含替代方案）和 1 条正例（确认不误报），运行 `npm test`。
- Python：在 [py-quality/tests/test_py_quality.py](./py-quality/tests/test_py_quality.py) 补正反例，运行 `pytest`。

## 规则准入原则

- **能交给现成工具的不自己写**：普通风格、未用变量、常规类型错误优先用 `tsc` / `ESLint` / `Ruff` / `Pyright` 现成规则，自定义 AST 只做现成工具拦不住的架构、契约、防绕过与 Agent 熔断规则。
- **宁可先窄后宽**：新规则先精准匹配高置信错误模式，避免高误报消耗团队信任。
