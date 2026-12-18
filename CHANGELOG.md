# Changelog

## 0.1.0 - 2026-12-18

- 初始发布 `agent-quality-gates`（双根单仓，支持 TypeScript 与 Python 直接通过 Git 安装）。
- TypeScript（`@ptmind/ts-quality`）：提供严格 `tsconfig.base.json`、ESLint 9 预设（支持目录分层与框架规则按项目覆盖）、8 条三段式「报错即指令」AST 规则、Zod 契约与 Agent 熔断器原语，以及支持 `--changed-only` 与 `--diff-base` 的 `pt-ts-verify`。
- Python（`pt-py-quality`）：提供 `ruff.base.toml`、`pyrightconfig.base.json`、7 条 AST 规则、Pydantic v2 契约与 Agent 熔断器原语，以及支持 `--changed-only` 与 `--diff-base` 的 `pt-py-verify`。
- 配套 `examples/` 红/绿灯演示样例、`agent-rules/CODING_GATES.md` 与 `CONTRIBUTING.md`。
