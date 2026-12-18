"""故意写坏的反例文件：用于演示 Python AST 防 Slop 门禁的「报错即指令」。

运行体验：
  python3 py-quality/bin/py-verify.py --cwd examples/py-slop-demo --skip-ruff --skip-pyright src/ui/bad_dashboard.py
"""
import sqlite3
import requests


def render_dashboard(url: str, run_agent):
    # 1. 视图层直连 sqlite3（违反架构分层）
    _conn = sqlite3.connect(":memory:")
    # 2. HTTP 调用未设 timeout（远端卡死会永久挂起）
    requests.get(url)
    # 3. Agent 调用缺 max_steps 与 timeout_s 熔断
    run_agent(prompt="summarize metrics")
    # 4. eval + 无理由 type: ignore + 裸 except 吞异常
    try:
        return eval("1 + 1")  # type: ignore
    except:
        pass
