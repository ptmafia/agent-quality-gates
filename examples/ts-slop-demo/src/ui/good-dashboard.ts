/**
 * 正例（UI 层）：只调用 src/api/ 暴露的窄接口，不碰底层 DB/SDK，不滥用 useEffect。
 */
import { handleSummarize, type SummarizeOutput } from "../api/task-handler.js";

export async function onSubmitPrompt(
  prompt: string,
  generateText: (opts: { model: string; prompt: string; maxSteps: number; abortSignal: AbortSignal }) => Promise<string>
): Promise<SummarizeOutput> {
  return handleSummarize({ prompt }, generateText);
}
