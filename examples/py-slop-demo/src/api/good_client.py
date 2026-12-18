"""正例（API 层）：显式超时、有界 Agent 调用、明确捕获具体异常。"""
from __future__ import annotations

from collections.abc import Callable

import requests


def fetch_and_summarize(url: str, run_agent: Callable[..., str]) -> str:
    resp = requests.get(url, timeout=15.0)
    resp.raise_for_status()
    try:
        return run_agent(prompt=resp.text[:2000], max_steps=6, timeout_s=30.0)
    except ValueError as exc:
        raise RuntimeError(f"Agent 输出解析失败：{exc}") from exc
