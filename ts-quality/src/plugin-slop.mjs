/**
 * @ptmind/ts-quality 自定义 ESLint AST 防 Slop 插件（报错即指令）
 *
 * 每条规则报错消息固定采用三段式：
 *   [拦截原因] -> [工程风险] -> [具体替代改法]
 * 让 Claude Code / Codex / Cursor / Antigravity 在收到退出码 1 后，直接读日志就能一次改对。
 */

import path from "node:path";

const DEFAULT_UI_PATH_PATTERN = "(?:^|/)(?:src/)?(?:ui|components|pages|app|views)/";
const DEFAULT_FORBIDDEN_UI_IMPORT_PATTERNS = [
  "(?:^|/)(?:infra|db|database|repositories|dal|prisma)(?:/|$)",
  "^(?:prisma|@prisma/client|drizzle-orm|pg|mysql2|better-sqlite3|sqlite3|mongoose|ioredis|redis)(?:/|$)",
  "^(?:openai|@anthropic-ai/sdk|@google/genai|ai)(?:/|$)",
];
const DEFAULT_ALLOW_EFFECT_PATTERN = "(?:^|/)hooks/useExternal[^/]*\\.[jt]sx?$";

const AGENT_CALL_NAMES = new Set([
  "generateText",
  "streamText",
  "generateObject",
  "streamObject",
  "runAgent",
]);

function getPropNames(objExpr) {
  if (!objExpr || objExpr.type !== "ObjectExpression") return new Set();
  const names = new Set();
  for (const prop of objExpr.properties) {
    if (prop.type === "Property" && !prop.computed) {
      if (prop.key.type === "Identifier") names.add(prop.key.name);
      else if (prop.key.type === "Literal") names.add(String(prop.key.value));
    }
  }
  return names;
}

function getCalleeName(callee) {
  if (!callee) return "";
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
    return callee.property.name;
  }
  return "";
}

export const slopPlugin = {
  meta: {
    name: "@ptmind/eslint-plugin-slop",
    version: "0.1.0",
  },
  rules: {
    /**
     * 1. 前端防线：禁止滥用 React useEffect
     */
    "no-raw-use-effect": {
      meta: {
        type: "problem",
        docs: {
          description: "禁止在组件里随意使用 useEffect，防止 AI 制造级联重渲染与竞态 Slop",
        },
        schema: [
          {
            type: "object",
            properties: {
              allowPathPattern: { type: "string" },
            },
            additionalProperties: false,
          },
        ],
      },
      create(context) {
        const opts = context.options[0] || {};
        const allowRe = new RegExp(opts.allowPathPattern || DEFAULT_ALLOW_EFFECT_PATTERN);
        const filename = (context.filename || "").replace(/\\/g, "/");
        const relPath = path.relative(context.cwd || process.cwd(), context.filename || "").replace(/\\/g, "/");
        if (allowRe.test(relPath) || allowRe.test(filename)) {
          return {};
        }
        return {
          CallExpression(node) {
            const name = getCalleeName(node.callee);
            if (name === "useEffect") {
              context.report({
                node,
                message:
                  "[前端防线] 禁止直接使用 React useEffect（AI 滥用 useEffect 极易导致死循环、竞态和状态不同步）。" +
                  "替代方案：① 派生状态请在渲染期直接计算（不要用 useEffect + setState）；" +
                  "② 数据拉取请改用框架 loader / Server Component / TanStack Query；" +
                  "③ 用户交互副作用请放进事件处理函数（onClick/onSubmit）；" +
                  "④ 若确需订阅外部浏览器/WebSocket 系统，请单独抽到 hooks/useExternal<Name>.ts 中封装。",
              });
            }
          },
        };
      },
    },

    /**
     * 2. 架构防线：强制 UI 层与底层 DB/Infra/AI SDK 隔离
     */
    "enforce-layer-boundaries": {
      meta: {
        type: "problem",
        docs: {
          description: "禁止 UI 层直接 import 数据库、基础设施或原始 AI SDK，只能调用暴露的窄 API",
        },
        schema: [
          {
            type: "object",
            properties: {
              uiPathPattern: { type: "string" },
              forbiddenImportPatterns: {
                type: "array",
                items: { type: "string" },
              },
            },
            additionalProperties: false,
          },
        ],
      },
      create(context) {
        const opts = context.options[0] || {};
        const uiRe = new RegExp(opts.uiPathPattern || DEFAULT_UI_PATH_PATTERN, "i");
        const forbiddenRes = (opts.forbiddenImportPatterns || DEFAULT_FORBIDDEN_UI_IMPORT_PATTERNS).map(
          (p) => new RegExp(p, "i")
        );
        const filename = (context.filename || "").replace(/\\/g, "/");
        const relPath = path.relative(context.cwd || process.cwd(), context.filename || "").replace(/\\/g, "/");
        if (!uiRe.test(relPath) && !uiRe.test(filename)) {
          return {};
        }
        return {
          ImportDeclaration(node) {
            const src = String(node.source.value || "");
            if (forbiddenRes.some((re) => re.test(src))) {
              context.report({
                node: node.source,
                message:
                  `[架构分层防线] UI 层（${relPath || filename}）禁止直接导入底层模块 "${src}"。` +
                  "替代方案：请先在 src/api/ 或 src/domain/ 中封装带 Zod 契约校验的窄接口（只暴露 UI 需要的结构化数据），再由 UI 层导入该窄接口。",
              });
            }
          },
        };
      },
    },

    /**
     * 3. 后端防线：禁止未经 Zod 校验直接对 JSON.parse / req.json() / req.body 做裸类型断言
     */
    "require-zod-boundary": {
      meta: {
        type: "problem",
        docs: {
          description: "禁止绕过 Zod 对外部 JSON/请求体做裸 as 类型断言",
        },
        schema: [],
      },
      create(context) {
        function isUntrustedJsonSource(expr) {
          if (!expr) return false;
          if (expr.type === "AwaitExpression") return isUntrustedJsonSource(expr.argument);
          if (expr.type === "CallExpression") {
            const cname = getCalleeName(expr.callee);
            if (cname === "parse" && expr.callee.type === "MemberExpression" && expr.callee.object?.name === "JSON") {
              return true;
            }
            if (cname === "json") return true;
          }
          if (expr.type === "MemberExpression" && !expr.computed && expr.property?.name === "body") {
            const objName = expr.object?.name || "";
            if (/^(?:req|request|ctx)$/i.test(objName)) return true;
          }
          return false;
        }

        return {
          TSAsExpression(node) {
            if (isUntrustedJsonSource(node.expression)) {
              context.report({
                node,
                message:
                  "[后端契约防线] 禁止对 JSON.parse / req.json() / req.body 使用裸 `as` 类型断言（运行时零校验，外部脏数据会直接打穿系统）。" +
                  "替代方案：先定义 Zod Schema（`const PayloadSchema = z.object({...})`），再使用 `PayloadSchema.safeParse(raw)` 或 `@ptmind/ts-quality` 的 `parseBoundary(PayloadSchema, raw)` 完成运行时校验并自动推导类型。",
              });
            }
          },
        };
      },
    },

    /**
     * 4. Agent 研发防线：强制要求大模型/Agent 调用配置步数上限与超时熔断
     */
    "agent-require-guardrails": {
      meta: {
        type: "problem",
        docs: {
          description: "强制要求 Agent/LLM 调用显式配置 maxSteps（或 stopWhen）以及 abortSignal（或 timeoutMs）熔断",
        },
        schema: [],
      },
      create(context) {
        return {
          CallExpression(node) {
            const name = getCalleeName(node.callee);
            if (!AGENT_CALL_NAMES.has(name)) return;
            const firstArg = node.arguments[0];
            if (!firstArg || firstArg.type !== "ObjectExpression") {
              context.report({
                node,
                message:
                  `[Agent 熔断防线] 调用 ${name}() 必须传入显式配置对象，并包含步数上限与超时熔断。` +
                  "替代方案：传入 `{ ..., maxSteps: 8, abortSignal: AbortSignal.timeout(30_000) }`，或改用 `@ptmind/ts-quality` 的 `runBoundedAgent({ maxSteps, timeoutMs, outputSchema, step })`。",
              });
              return;
            }
            const props = getPropNames(firstArg);
            const hasStepLimit = props.has("maxSteps") || props.has("stopWhen");
            const hasTimeout = props.has("abortSignal") || props.has("timeout") || props.has("timeoutMs");
            const isAgentLoop = name === "generateText" || name === "streamText" || name === "runAgent";

            if (isAgentLoop && !hasStepLimit) {
              context.report({
                node: firstArg,
                message:
                  `[Agent 熔断防线] ${name}() 缺少步数上限（maxSteps / stopWhen），工具循环出错时会死循环烧干 Token。` +
                  "替代方案：在配置对象中显式添加 `maxSteps: 8`（或 AI SDK v6 的 `stopWhen: stepCountIs(8)`），或改用 `runBoundedAgent()` 统一封装。",
              });
            }
            if (!hasTimeout) {
              context.report({
                node: firstArg,
                message:
                  `[Agent 熔断防线] ${name}() 缺少超时熔断（abortSignal / timeoutMs），上游模型卡死时会永久阻塞进程。` +
                  "替代方案：添加 `abortSignal: AbortSignal.timeout(30_000)`（或传入上层取消信号 / 使用 `runBoundedAgent({ timeoutMs: 30_000, ... })`）。",
              });
            }
          },
        };
      },
    },

    /**
     * 5. 框架棘轮规则示例：拦截 Vercel AI SDK v6 常见旧版幻觉
     */
    "no-ai-sdk-legacy-api": {
      meta: {
        type: "problem",
        docs: {
          description: "拦截 Vercel AI SDK 旧版 API 幻觉（tool.parameters / toDataStreamResponse）",
        },
        schema: [],
      },
      create(context) {
        return {
          CallExpression(node) {
            const name = getCalleeName(node.callee);
            if (name === "toDataStreamResponse") {
              context.report({
                node,
                message:
                  "[AI SDK v6 棘轮规则] `toDataStreamResponse()` 是旧版 API，在 AI SDK v6 中已废弃。" +
                  "替代方案：改用 `result.toUIMessageStreamResponse()`。",
              });
            }
            if (name === "tool" && node.arguments[0]?.type === "ObjectExpression") {
              const props = getPropNames(node.arguments[0]);
              if (props.has("parameters") && !props.has("inputSchema")) {
                context.report({
                  node: node.arguments[0],
                  message:
                    "[AI SDK v6 棘轮规则] `tool({ parameters })` 是旧版写法，AI SDK v6 要求使用 `inputSchema`。" +
                    "替代方案：将 `parameters` 改为 `inputSchema: z.object({...})`。",
                });
              }
            }
          },
        };
      },
    },

    /**
     * 6. 可靠性防线：禁止空 catch 块吞异常
     */
    "no-empty-catch": {
      meta: {
        type: "problem",
        docs: {
          description: "禁止空 catch 块静默吞掉异常",
        },
        schema: [],
      },
      create(context) {
        return {
          CatchClause(node) {
            if (node.body && node.body.body.length === 0) {
              context.report({
                node,
                message:
                  "[可靠性防线] 禁止使用空的 `catch {}` 静默吞掉异常（会掩盖真实故障并让测试假绿）。" +
                  "替代方案：① 返回显式错误结果（如 `{ ok: false, error }`）；② 记录结构化日志后重新抛出；③ 若确属可预期忽略分支，请显式调用专用忽略函数并说明边界条件。",
              });
            }
          },
        };
      },
    },

    /**
     * 7. 反绕过门禁防线：禁止裸 @ts-ignore / @ts-nocheck / 无原因 eslint-disable
     */
    "no-unexplained-suppression": {
      meta: {
        type: "problem",
        docs: {
          description: "封堵 AI 通过添加 @ts-ignore / eslint-disable 绕过质量门禁的作弊路径",
        },
        schema: [],
      },
      create(context) {
        return {
          Program() {
            const sourceCode = context.sourceCode;
            for (const comment of sourceCode.getAllComments()) {
              const val = comment.value.trim();
              if (/@ts-ignore\b|@ts-nocheck\b/.test(val)) {
                context.report({
                  loc: comment.loc,
                  message:
                    "[防绕过门禁] 禁止使用 `@ts-ignore` 或 `@ts-nocheck` 压制类型报错。" +
                    "替代方案：请先修复真实类型不匹配（补齐接口定义或使用 Zod 校验窄化类型）；仅在已知第三方库类型定义有 bug 时，才允许使用带详细说明的 `@ts-expect-error: <原因与追踪链接>`。",
                });
              } else if (/^@ts-expect-error\s*$/.test(val)) {
                context.report({
                  loc: comment.loc,
                  message:
                    "[防绕过门禁] 禁止无说明的裸 `@ts-expect-error`。" +
                    "替代方案：优先修正类型根因；确需保留时必须在后面写明具体原因（如 `// @ts-expect-error: 第三方库 v1.2 缺失字段类型`）。",
                });
              } else if (
                /^eslint-disable(?:-next-line|-line)?(?:\s+[\w/@-]+(?:\s*,\s*[\w/@-]+)*)?\s*$/.test(val) &&
                !val.includes("--")
              ) {
                context.report({
                  loc: comment.loc,
                  message:
                    "[防绕过门禁] 禁止无理由说明的 `eslint-disable` 注释（防止绕过护栏）。" +
                    "替代方案：请按 ESLint 报错里的指引重构代码；确属极少数合理例外，必须在 `--` 后写明具体理由（例如 `// eslint-disable-next-line <rule> -- <理由>`）。",
                });
              }
            }
          },
        };
      },
    },

    /**
     * 8. 类型安全防线：禁止 `as any` 强制转义
     */
    "no-bare-any-cast": {
      meta: {
        type: "problem",
        docs: {
          description: "禁止使用 `as any` 绕过 TypeScript 类型检查",
        },
        schema: [],
      },
      create(context) {
        return {
          TSAsExpression(node) {
            if (node.typeAnnotation?.type === "TSAnyKeyword") {
              context.report({
                node,
                message:
                  "[类型安全防线] 禁止使用 `as any` 绕过严格类型系统。" +
                  "替代方案：将上游入参声明为 `unknown`，再通过 `Zod.safeParse()` 或类型守卫函数（`isXxx(v): v is Xxx`）安全收窄类型。",
              });
            }
          },
        };
      },
    },
  },
};

export default slopPlugin;
