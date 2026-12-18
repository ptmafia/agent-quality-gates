"""Agent 研发防线：确定性步数上限 + 超时熔断 + Pydantic 结构化输出校验。"""
from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Generic, TypeVar

from pydantic import BaseModel

from .contracts import parse_boundary

TState = TypeVar("TState")
TOutput = TypeVar("TOutput", bound=BaseModel)


class AgentCircuitBreakerError(RuntimeError):
    def __init__(self, reason: str, steps_executed: int, message: str) -> None:
        self.reason = reason
        self.steps_executed = steps_executed
        super().__init__(f"[AgentCircuitBreaker:{reason}] {message}")


@dataclass(frozen=True)
class StepOutcome(Generic[TState]):
    done: bool
    next_state: TState | None = None
    raw_output: Any = None


@dataclass(frozen=True)
class BoundedAgentResult(Generic[TOutput]):
    output: TOutput
    steps_executed: int
    elapsed_ms: int


async def run_bounded_agent(
    *,
    name: str,
    max_steps: int,
    timeout_s: float,
    initial_state: TState,
    output_model: type[TOutput],
    step: Callable[[int, TState], Awaitable[StepOutcome[TState]]],
) -> BoundedAgentResult[TOutput]:
    """有界 Agent 循环封装：强制步数上限、总超时熔断与 Pydantic 输出校验。"""
    if isinstance(max_steps, bool) or max_steps < 1 or max_steps > 50:
        raise ValueError(f"max_steps 必须为 1..50 的整数，当前为 {max_steps}")
    if timeout_s < 0.05:
        raise ValueError(f"timeout_s 必须 >= 0.05 秒，当前为 {timeout_s}")

    started = time.monotonic()
    state = initial_state
    steps_executed = 0

    for idx in range(1, max_steps + 1):
        remaining = timeout_s - (time.monotonic() - started)
        if remaining <= 0:
            raise AgentCircuitBreakerError("timeout", steps_executed, f'Agent "{name}" 超过 {timeout_s}s 强制熔断')

        steps_executed = idx
        try:
            outcome = await asyncio.wait_for(step(idx, state), timeout=remaining)
        except asyncio.TimeoutError as exc:
            raise AgentCircuitBreakerError(
                "timeout", steps_executed, f'Agent "{name}" 第 {idx} 步执行超过总时限 {timeout_s}s 已熔断'
            ) from exc

        if outcome.done:
            validated = parse_boundary(output_model, outcome.raw_output, boundary=f"agent:{name}")
            return BoundedAgentResult(
                output=validated,
                steps_executed=steps_executed,
                elapsed_ms=int((time.monotonic() - started) * 1000),
            )
        if outcome.next_state is not None:
            state = outcome.next_state

    raise AgentCircuitBreakerError(
        "max_steps_exceeded",
        steps_executed,
        f'Agent "{name}" 执行满 {max_steps} 步仍未收敛，触发步数硬熔断',
    )
