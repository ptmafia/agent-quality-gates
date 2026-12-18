/**
 * Agent 研发防线：将概率性循环关进确定性笼子（强制 maxSteps + 超时熔断 + Zod 结构化输出）。
 */
import type { z } from "zod";
import { parseBoundary } from "./zod-contract.ts";

export class AgentCircuitBreakerError extends Error {
  public readonly reason: "max_steps_exceeded" | "timeout" | "aborted";
  public readonly stepsExecuted: number;

  constructor(
    reason: "max_steps_exceeded" | "timeout" | "aborted",
    stepsExecuted: number,
    message: string
  ) {
    super(`[AgentCircuitBreaker:${reason}] ${message}`);
    this.name = "AgentCircuitBreakerError";
    this.reason = reason;
    this.stepsExecuted = stepsExecuted;
  }
}

export type AgentStepOutcome<TState> =
  | { readonly done: false; readonly nextState: TState }
  | { readonly done: true; readonly rawOutput: unknown };

export interface BoundedAgentOptions<TState, TOutputSchema extends z.ZodTypeAny> {
  readonly name: string;
  readonly maxSteps: number;
  readonly timeoutMs: number;
  readonly initialState: TState;
  readonly outputSchema: TOutputSchema;
  readonly signal?: AbortSignal;
  readonly step: (ctx: {
    readonly stepIndex: number;
    readonly state: TState;
    readonly signal: AbortSignal;
  }) => Promise<AgentStepOutcome<TState>>;
}

export interface BoundedAgentResult<TOutput> {
  readonly output: TOutput;
  readonly stepsExecuted: number;
  readonly elapsedMs: number;
}

export async function runBoundedAgent<TState, TOutputSchema extends z.ZodTypeAny>(
  opts: BoundedAgentOptions<TState, TOutputSchema>
): Promise<BoundedAgentResult<z.infer<TOutputSchema>>> {
  if (!Number.isInteger(opts.maxSteps) || opts.maxSteps < 1 || opts.maxSteps > 50) {
    throw new RangeError(`maxSteps 必须为 1..50 的整数，当前为 ${opts.maxSteps}`);
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 100) {
    throw new RangeError(`timeoutMs 必须 >= 100ms，当前为 ${opts.timeoutMs}`);
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Agent "${opts.name}" 超过 ${opts.timeoutMs}ms 超时熔断`));
  }, opts.timeoutMs);

  const onExternalAbort = () => controller.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer);
      throw new AgentCircuitBreakerError("aborted", 0, `Agent "${opts.name}" 在启动前已被取消`);
    }
    opts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let state = opts.initialState;
  let stepsExecuted = 0;

  try {
    for (let i = 1; i <= opts.maxSteps; i += 1) {
      if (controller.signal.aborted) {
        const isExternal = Boolean(opts.signal?.aborted);
        throw new AgentCircuitBreakerError(
          isExternal ? "aborted" : "timeout",
          stepsExecuted,
          `Agent "${opts.name}" 在第 ${i} 步前熔断`
        );
      }

      stepsExecuted = i;
      const outcome = await Promise.race([
        opts.step({ stepIndex: i, state, signal: controller.signal }),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener(
            "abort",
            () => {
              const isExternal = Boolean(opts.signal?.aborted);
              reject(
                new AgentCircuitBreakerError(
                  isExternal ? "aborted" : "timeout",
                  stepsExecuted,
                  `Agent "${opts.name}" 执行超过 ${opts.timeoutMs}ms 已强制熔断`
                )
              );
            },
            { once: true }
          );
        }),
      ]);

      if (outcome.done) {
        const validated = parseBoundary(opts.outputSchema, outcome.rawOutput, `agent:${opts.name}`);
        return {
          output: validated,
          stepsExecuted,
          elapsedMs: Date.now() - startedAt,
        };
      }
      state = outcome.nextState;
    }

    throw new AgentCircuitBreakerError(
      "max_steps_exceeded",
      stepsExecuted,
      `Agent "${opts.name}" 已执行满 ${opts.maxSteps} 步仍未收敛，触发步数硬熔断`
    );
  } finally {
    clearTimeout(timer);
    if (opts.signal) {
      opts.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
