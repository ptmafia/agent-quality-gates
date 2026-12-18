/**
 * 故意写坏的反例文件：用于演示「报错即指令」机械门禁如何一次性拦截常见 AI Slop。
 * 运行体验：npm run demo:ts:bad
 */
import { queryUsers } from "../infra/db.js";

declare function useEffect(cb: () => void, deps: unknown[]): void;
declare function generateText(opts: Record<string, unknown>): Promise<string>;

export async function BadDashboard(rawJson: string): Promise<unknown> {
  // 1. 前端防线：组件内滥用 useEffect
  useEffect(() => {
    void queryUsers();
  }, []);

  // 2. 后端契约防线：对外部 JSON 做裸 as 断言，零运行时校验
  const payload = JSON.parse(rawJson) as { prompt: string };

  // 3. Agent 熔断防线：缺 maxSteps 与 abortSignal 超时熔断
  const reply = await generateText({ model: "gpt-4o", prompt: payload.prompt });

  // 4. 防绕过 + 类型安全 + 反空 catch 防线
  // @ts-ignore
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  try {
    return reply as any;
  } catch {}
}
