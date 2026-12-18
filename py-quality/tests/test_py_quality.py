"""pt-py-quality 正反例单测：覆盖全部 7 条 AST 防 Slop 规则 + 自定义路径覆盖 + 密钥防漏 + Pydantic 契约 + Agent 熔断器。"""
from __future__ import annotations

import asyncio
import pathlib
import sys

import pytest
from pydantic import BaseModel, Field

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

from pt_py_quality.agent_guard import AgentCircuitBreakerError, StepOutcome, run_bounded_agent
from pt_py_quality.cli import scan_secrets
from pt_py_quality.contracts import ContractValidationError, parse_boundary
from pt_py_quality.slop_ast import scan_python_source


def test_slop_ast_catches_bad_code_with_fix_instructions() -> None:
    bad_ui = """
import sqlite3
import requests

def fetch(url: str, run_agent):
    requests.get(url)
    run_agent(prompt="hi")
    try:
        return eval("1+1")  # type: ignore
    except:
        pass
"""
    findings = scan_python_source(bad_ui, "src/ui/dashboard.py")
    rules = {f.rule for f in findings}
    assert "py/enforce-layer-boundaries" in rules
    assert "py/require-timeout-on-http" in rules
    assert "py/agent-require-guardrails" in rules
    assert "py/no-eval-exec-shell-true" in rules
    assert "py/no-unexplained-suppression" in rules
    assert "py/no-bare-or-empty-except" in rules
    assert all("替代方案" in f.message for f in findings)


def test_slop_ast_supports_custom_ui_path_and_passes_clean_code() -> None:
    clean = """
import requests

def fetch(url: str, run_agent) -> str:
    resp = requests.get(url, timeout=10.0)
    run_agent(prompt="hi", max_steps=5, timeout_s=30.0)
    try:
        return resp.text
    except ValueError as exc:
        raise RuntimeError("parse failed") from exc
"""
    assert scan_python_source(clean, "src/api/client.py") == []

    custom_ui = "import sqlalchemy\n"
    findings = scan_python_source(custom_ui, "web/screens/home.py", ui_path_pattern=r"^web/screens/")
    assert any(f.rule == "py/enforce-layer-boundaries" for f in findings)


def test_secret_scanner_detects_key_patterns(tmp_path: pathlib.Path) -> None:
    leaked = tmp_path / "config.py"
    fake_key = "sk-proj-" + "A" * 24
    leaked.write_text(f'API_KEY = "{fake_key}"\n', encoding="utf-8")
    hits = scan_secrets([leaked])
    assert len(hits) == 1
    assert hits[0].rule == "py/secret-leak"


def test_pydantic_contract_and_bounded_agent() -> None:
    class Summary(BaseModel):
        answer: str = Field(min_length=1)
        score: float = Field(ge=0.0, le=1.0)

    ok_obj = parse_boundary(Summary, {"answer": "done", "score": 0.9})
    assert ok_obj.answer == "done"

    with pytest.raises(ContractValidationError):
        parse_boundary(Summary, {"answer": "", "score": 2.0})

    async def never_done(idx: int, state: int) -> StepOutcome[int]:
        return StepOutcome(done=False, next_state=state + 1)

    with pytest.raises(AgentCircuitBreakerError) as exc_info:
        asyncio.run(
            run_bounded_agent(
                name="loop",
                max_steps=3,
                timeout_s=2.0,
                initial_state=0,
                output_model=Summary,
                step=never_done,
            )
        )
    assert exc_info.value.reason == "max_steps_exceeded"
    assert exc_info.value.steps_executed == 3

    async def too_slow(idx: int, state: int) -> StepOutcome[int]:
        await asyncio.sleep(0.3)
        return StepOutcome(done=True, raw_output={"answer": "late", "score": 0.5})

    with pytest.raises(AgentCircuitBreakerError) as exc_t:
        asyncio.run(
            run_bounded_agent(
                name="slow",
                max_steps=3,
                timeout_s=0.06,
                initial_state=0,
                output_model=Summary,
                step=too_slow,
            )
        )
    assert exc_t.value.reason == "timeout"

    async def good_step(idx: int, state: int) -> StepOutcome[int]:
        if idx == 2:
            return StepOutcome(done=True, raw_output={"answer": f"sum={state}", "score": 0.95})
        return StepOutcome(done=False, next_state=state + 10)

    res = asyncio.run(
        run_bounded_agent(
            name="good",
            max_steps=4,
            timeout_s=2.0,
            initial_state=5,
            output_model=Summary,
            step=good_step,
        )
    )
    assert res.output.answer == "sum=15"
    assert res.steps_executed == 2
