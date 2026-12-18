# agent-quality-gates

面向 Agentic Coding 的 **TypeScript + Python 机械质量门禁工具库**。

把高频踩坑从「靠 Prompt 口头叮嘱」改成「确定性脚本拦截 + 报错里直接写改法」，让 Claude Code、Codex、Cursor、Antigravity 在提交前自己读报错、修到全绿。

---

## 为什么要做这套东西

用 AI 写代码最头疼的不是它写不出来，而是它反复写出「跑得通但埋雷」的 Slop 代码：组件里乱塞 `useEffect`、UI 层直接 import 数据库、对 `req.json()` 裸写 `as Type`、Agent 循环忘设步数上限和超时、`catch {}` 静默吞异常、遇到类型报错顺手贴一个 `// @ts-ignore` 或 `# type: ignore` 绕过去。

这些毛病写进 `CLAUDE.md` / `AGENTS.md` 往往拦不住——上下文一长，模型照样忘。相比加长 Prompt，把硬底线做成**机械检查**更稳：

- **确定性拦截**：交给编译器（`tsc` / `Pyright`）、Linter（`ESLint 9` / `Ruff`）和自定义 AST 规则，不靠模型自觉。
- **报错即指令**：每条自定义规则的报错消息固定写三段——`拦截原因 → 工程风险 → 具体替代改法`。Agent 看到非 0 退出码后，不用人类反复解释，读日志就能一次改对。
- **存量项目渐进式棘轮**：支持 `--changed-only`（只扫本地未提交改动）与 `--diff-base origin/main`（只扫相对主分支的 PR 增量），老代码不背历史债，新写一行守一行。
- **把概率循环关进确定性笼子**：配套轻量 Runtime 原语（Zod / Pydantic 边界契约 + 有界 Agent 步数/超时熔断器），把容易失控的边界固化成标准函数。

---

## 30 秒本地体验（先看体感）

Clone 仓库后，不需要改任何业务项目，直接跑自带的红/绿灯 Demo：

```bash
git clone git@github.com:ptmafia/agent-quality-gates.git
cd agent-quality-gates

# TypeScript：装依赖 -> 看红灯报错指令 -> 看绿灯通过
npm install
npm run demo:ts:bad    # 预期 FAIL：观察每条报错里的「替代方案」
npm run demo:ts:good   # 预期 PASS

# Python（无需装第三方包即可体验 AST 防 Slop；装完整环境可同时跑 Ruff + Pyright）
python3 py-quality/bin/py-verify.py --cwd examples/py-slop-demo --skip-ruff --skip-pyright src/ui/bad_dashboard.py
python3 py-quality/bin/py-verify.py --cwd examples/py-slop-demo --skip-ruff --skip-pyright src/api/good_client.py
```

---

## 目前内置了哪些规则

### TypeScript（`@ptmind/ts-quality`）

底座为严格 `tsconfig.base.json`（含 `noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`）+ ESLint 9 strict（单文件上限 400 行、单函数 100 行警告）+ 密钥防漏扫描，再叠加 8 条自定义 AST 规则（[plugin-slop.mjs](./ts-quality/src/plugin-slop.mjs)）：

| 规则名 | 拦什么 | 可配置/豁免 |
| --- | --- | --- |
| `pt/no-raw-use-effect` | 组件内滥用 React `useEffect` | 默认放行 `hooks/useExternal*.ts`；支持 `allowUseEffect: true` 关闭 |
| `pt/enforce-layer-boundaries` | UI 层直接导入 DB / Infra / 原始 AI SDK | 支持自定义 `uiPathPattern` 与 `forbiddenUiImportPatterns` |
| `pt/require-zod-boundary` | 对 `JSON.parse` / `req.json()` / `req.body` 裸用 `as` 断言 | 强制走 Zod 校验 |
| `pt/agent-require-guardrails` | `generateText` / `streamText` / `runAgent` 缺 `maxSteps` 或超时熔断 | 推荐配合 `runBoundedAgent` |
| `pt/no-ai-sdk-legacy-api` | Vercel AI SDK v6 旧版 API 幻觉（`tool({ parameters })`、`toDataStreamResponse()`） | 支持 `enableAiSdkV6Rules: false` 关闭 |
| `pt/no-empty-catch` | 空 `catch {}` 静默吞异常 | — |
| `pt/no-unexplained-suppression` | `@ts-ignore` / `@ts-nocheck`、无说明 `@ts-expect-error` 与无 `-- 理由` 的 `eslint-disable` | 合理例外须在 `--` 后写明理由 |
| `pt/no-bare-any-cast` | `as any` 绕过类型系统 | — |

配套 Runtime 原语：
- [zod-contract.ts](./ts-quality/src/runtime/zod-contract.ts)：`defineContract` / `parseBoundary`
- [agent-guard.ts](./ts-quality/src/runtime/agent-guard.ts)：`runBoundedAgent`（步数上限 + `AbortController` 超时熔断 + Zod 输出校验）

### Python（`pt-py-quality`）

底座为 [ruff.base.toml](./py-quality/src/pt_py_quality/configs/ruff.base.toml)（含 Bandit 安全与 Async 规则）+ [pyrightconfig.base.json](./py-quality/src/pt_py_quality/configs/pyrightconfig.base.json)（`strict` 模式）+ 密钥防漏扫描，再叠加 7 条自定义 AST 规则（[slop_ast.py](./py-quality/src/pt_py_quality/slop_ast.py)）：

| 规则名 | 拦什么 | 可配置/豁免 |
| --- | --- | --- |
| `py/no-unexplained-suppression` | 无理由说明的 `# type: ignore` / `# noqa` / `# pyright: ignore` | 例外须附 `-- <原因>` |
| `py/max-file-lines` | 单文件有效代码超过 450 行 | 测试文件豁免；支持 `--max-lines` 调整 |
| `py/no-bare-or-empty-except` | 裸 `except:` 与空 `except ...: pass` | — |
| `py/enforce-layer-boundaries` | 视图层直连 DB / Infra / OpenAI / Anthropic SDK | 支持 `--ui-path-pattern` 覆盖 |
| `py/no-eval-exec-shell-true` | `eval()`、`exec()`、`subprocess.*(..., shell=True)` | — |
| `py/require-timeout-on-http` | `requests` / `httpx` / `urllib` 缺少显式 `timeout=` | — |
| `py/agent-require-guardrails` | `run_agent` / `agent_loop` / `generate_text` 缺 `max_steps` 或 `timeout_s` | 推荐配合 `run_bounded_agent` |

配套 Runtime 原语：
- [contracts.py](./py-quality/src/pt_py_quality/contracts.py)：Pydantic v2 `parse_boundary`
- [agent_guard.py](./py-quality/src/pt_py_quality/agent_guard.py)：`run_bounded_agent`（步数上限 + 总超时熔断 + Pydantic 输出校验）

---

## 如何在业务项目里试用（零额外设施）

本仓库采用**双根设计**（根目录同时提供 `package.json` 与 `pyproject.toml`），不需要配置私有 npm 或私有 PyPI，复用 `ptmafia` 的 Git SSH 权限即可直接安装。

### TypeScript 项目接入

```bash
npm install -D "git+ssh://git@github.com/ptmafia/agent-quality-gates.git#v0.1.0"
```

在项目根目录创建极薄 `eslint.config.mjs`（可按项目目录结构覆盖选项）：

```js
import { createPtEslintConfig } from "@ptmind/ts-quality/eslint";

export default createPtEslintConfig({
  // 如项目暂未迁到 Vercel AI SDK v6，可关闭该条棘轮规则
  enableAiSdkV6Rules: false,
  // 可按需自定义视图层路径，例如：uiPathPattern: "^web/pages/"
});
```

运行增量检查：

```bash
npx pt-ts-verify --changed-only                 # 仅检查本地未提交改动
npx pt-ts-verify --diff-base origin/main        # 检查相对主分支的全部 PR 改动
```

### Python 项目接入

```bash
# 使用 pip 或 uv 安装（建议装在项目 venv 或 uv tool 中）
pip install "git+ssh://git@github.com/ptmafia/agent-quality-gates.git@v0.1.0"
# 或：uv tool install "git+ssh://git@github.com/ptmafia/agent-quality-gates.git@v0.1.0"
```

运行增量检查：

```bash
pt-py-verify --changed-only
pt-py-verify --diff-base origin/main
```

### 配合 Coding Agent 使用

把 [agent-rules/CODING_GATES.md](./agent-rules/CODING_GATES.md) 里的 15 行规则贴进项目的 `CLAUDE.md`、`AGENTS.md` 或 `.cursorrules`，让 Agent 在完工前自动跑门禁并按报错自修。

---

## 运行本仓库测试

```bash
# TypeScript 单测（10 个用例）
npm test

# Python 单测（需 Python 3.10+ 且安装 pydantic、pytest）
pytest
```

---

## 一起讨论与共建

当前版本只是从个人实践里提炼出的初版，重点想和大家一起验证这套思路在团队真实项目里好不好用。欢迎直接提 Issue / PR 讨论：

- **误报与宽严度**：哪些默认规则（比如禁 `useEffect`、单文件 400 行、目录分层正则）在我们的业务仓库里太严或容易误报？
- **缺了什么坑**：大家平时用 AI 写 TS / Python 时，还有哪些「说了十遍还是会犯」的坑值得做成下一条棘轮规则（例如 Next.js App Router、FastAPI、SQL 拼装、React Query、日志规范等）？
- **接入方式**：如果大家觉得顺手，后续要不要再补一套通用的 GitHub Actions PR 增量检查模板？

新增规则的 3 步写法见 [CONTRIBUTING.md](./CONTRIBUTING.md)。
