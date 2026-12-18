import { describe, expect, it } from "vitest";
import { ESLint } from "eslint";
import { z } from "zod";
import { createPtEslintConfig } from "../src/eslint-preset.mjs";
import { ContractValidationError, defineContract } from "../src/runtime/zod-contract.ts";
import { AgentCircuitBreakerError, runBoundedAgent } from "../src/runtime/agent-guard.ts";

async function lintSnippet(code, filePath = "src/domain/sample.ts", presetOpts = {}) {
  const eslint = new ESLint({
    overrideConfigFile: true,
    overrideConfig: createPtEslintConfig(presetOpts),
  });
  const [res] = await eslint.lintText(code, { filePath });
  return res.messages.filter((m) => m.severity === 2);
}

describe("@ptmind/ts-quality ESLint 四层防 Slop 规则（报错即指令）", () => {
  it("前端防线：拦截组件中滥用 useEffect 并给出替代方案，放行 hooks/useExternal*.ts", async () => {
    const bad = await lintSnippet(
      `export function View() { useEffect(() => { console.log(1); }, []); }`,
      "src/ui/View.tsx"
    );
    expect(bad.some((m) => m.ruleId === "pt/no-raw-use-effect" && m.message.includes("替代方案"))).toBe(true);

    const allowed = await lintSnippet(
      `export function useExternalResize(fn: () => void) { useEffect(() => { fn(); }, [fn]); }`,
      "src/hooks/useExternalResize.ts"
    );
    expect(allowed.filter((m) => m.ruleId === "pt/no-raw-use-effect")).toHaveLength(0);
  });

  it("架构分层防线：禁止 UI 层直接导入 infra/db/openai，支持自定义目录覆盖", async () => {
    const bad = await lintSnippet(
      `import { db } from "../infra/db.js";\nexport const x = db;`,
      "src/ui/Dashboard.tsx"
    );
    expect(bad.some((m) => m.ruleId === "pt/enforce-layer-boundaries" && m.message.includes("src/api/"))).toBe(true);

    const ok = await lintSnippet(
      `import { getSummary } from "../api/summary.js";\nexport const x = getSummary;`,
      "src/ui/Dashboard.tsx"
    );
    expect(ok).toHaveLength(0);

    const customBad = await lintSnippet(
      `import { pool } from "../storage/pool.js";\nexport const x = pool;`,
      "web/screens/Home.tsx",
      { uiPathPattern: "^web/screens/", forbiddenUiImportPatterns: ["storage/"] }
    );
    expect(customBad.some((m) => m.ruleId === "pt/enforce-layer-boundaries")).toBe(true);
  });

  it("后端契约防线：拦截对 req.json() / JSON.parse 做裸 as 类型断言", async () => {
    const bad = await lintSnippet(
      `export async function POST(req: Request) { const data = (await req.json()) as { id: string }; return data; }`,
      "src/api/handler.ts"
    );
    expect(bad.some((m) => m.ruleId === "pt/require-zod-boundary" && m.message.includes("Zod"))).toBe(true);
  });

  it("Agent 研发防线：拦截缺少 maxSteps 与 abortSignal 的 generateText，放行带熔断调用", async () => {
    const bad = await lintSnippet(
      `export async function run(generateText: (o: object) => Promise<void>) { await generateText({ model: "m", prompt: "hi" }); }`
    );
    const ids = bad.map((m) => m.ruleId);
    expect(ids.filter((id) => id === "pt/agent-require-guardrails").length).toBe(2);

    const ok = await lintSnippet(
      `export async function run(generateText: (o: object) => Promise<void>) { await generateText({ model: "m", prompt: "hi", maxSteps: 6, abortSignal: AbortSignal.timeout(10000) }); }`
    );
    expect(ok).toHaveLength(0);
  });

  it("AI SDK v6 棘轮规则：拦截 tool({ parameters }) 与 toDataStreamResponse()，支持关闭开关", async () => {
    const code = `export function build(tool: (o: object) => unknown, res: { toDataStreamResponse: () => unknown }) { tool({ parameters: {} }); return res.toDataStreamResponse(); }`;
    const bad = await lintSnippet(code);
    const legacy = bad.filter((m) => m.ruleId === "pt/no-ai-sdk-legacy-api");
    expect(legacy).toHaveLength(2);
    expect(legacy[0].message).toContain("inputSchema");
    expect(legacy[1].message).toContain("toUIMessageStreamResponse");

    const disabled = await lintSnippet(code, "src/domain/sample.ts", { enableAiSdkV6Rules: false });
    expect(disabled.filter((m) => m.ruleId === "pt/no-ai-sdk-legacy-api")).toHaveLength(0);
  });

  it("可靠性与防绕过防线：拦截空 catch、裸 @ts-ignore、无说明 eslint-disable 与 as any", async () => {
    const bad = await lintSnippet(
      `// @ts-ignore\n// eslint-disable-next-line @typescript-eslint/no-explicit-any\nexport function f(x: unknown) { try { return x as any; } catch {} }`
    );
    const rules = new Set(bad.map((m) => m.ruleId));
    expect(rules.has("pt/no-empty-catch")).toBe(true);
    expect(rules.has("pt/no-unexplained-suppression")).toBe(true);
    expect(rules.has("pt/no-bare-any-cast")).toBe(true);
  });
});

describe("@ptmind/ts-quality Runtime: Zod 契约与 Agent 熔断器", () => {
  it("Zod 契约：合法数据通过并推导类型，非法数据抛 ContractValidationError", () => {
    const UserContract = defineContract("CreateUser", {
      input: z.object({ name: z.string().min(2), age: z.number().int().positive() }),
      output: z.object({ id: z.string(), name: z.string() }),
    });
    expect(UserContract.parseInput({ name: "Alice", age: 30 })).toEqual({ name: "Alice", age: 30 });
    expect(() => UserContract.parseInput({ name: "A", age: -1 })).toThrow(ContractValidationError);
  });

  it("Agent 熔断器：超 maxSteps 强制熔断", async () => {
    await expect(
      runBoundedAgent({
        name: "loop-agent",
        maxSteps: 3,
        timeoutMs: 2000,
        initialState: 0,
        outputSchema: z.object({ ok: z.boolean() }),
        async step({ state }) {
          return { done: false, nextState: state + 1 };
        },
      })
    ).rejects.toMatchObject({ name: "AgentCircuitBreakerError", reason: "max_steps_exceeded", stepsExecuted: 3 });
  });

  it("Agent 熔断器：超时强制熔断", async () => {
    await expect(
      runBoundedAgent({
        name: "slow-agent",
        maxSteps: 3,
        timeoutMs: 120,
        initialState: 0,
        outputSchema: z.object({ ok: z.boolean() }),
        async step() {
          await new Promise((r) => setTimeout(r, 500));
          return { done: true, rawOutput: { ok: true } };
        },
      })
    ).rejects.toThrow(AgentCircuitBreakerError);
  });

  it("Agent 熔断器：正常收敛并校验结构化输出", async () => {
    const res = await runBoundedAgent({
      name: "good-agent",
      maxSteps: 4,
      timeoutMs: 2000,
      initialState: 0,
      outputSchema: z.object({ total: z.number() }),
      async step({ stepIndex, state }) {
        if (stepIndex === 2) return { done: true, rawOutput: { total: state + 10 } };
        return { done: false, nextState: state + 5 };
      },
    });
    expect(res.output).toEqual({ total: 15 });
    expect(res.stepsExecuted).toBe(2);
  });
});
