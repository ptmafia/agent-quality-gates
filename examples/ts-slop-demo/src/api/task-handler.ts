/**
 * 正例（API 边界层）：通过 Zod 校验外部输入，并给 Agent 调用配置明确步数上限与超时熔断。
 */
import { z } from "zod";
import { defineContract } from "../../../../ts-quality/src/runtime/zod-contract.ts";

export const SummarizeContract = defineContract("Summarize", {
  input: z.object({
    prompt: z.string().min(1),
  }),
  output: z.object({
    reply: z.string(),
  }),
});

export type SummarizeOutput = z.infer<typeof SummarizeContract.output>;

export async function handleSummarize(
  rawInput: unknown,
  generateText: (opts: { model: string; prompt: string; maxSteps: number; abortSignal: AbortSignal }) => Promise<string>
): Promise<SummarizeOutput> {
  const input = SummarizeContract.parseInput(rawInput);
  const reply = await generateText({
    model: "gpt-4o",
    prompt: input.prompt,
    maxSteps: 6,
    abortSignal: AbortSignal.timeout(30_000),
  });
  return SummarizeContract.parseOutput({ reply });
}
