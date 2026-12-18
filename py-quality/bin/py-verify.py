#!/usr/bin/env python3
"""本地免安装直接运行入口：python3 py-quality/bin/py-verify.py ..."""
from __future__ import annotations

import pathlib
import sys

SRC_DIR = pathlib.Path(__file__).resolve().parent.parent / "src"
sys.path.insert(0, str(SRC_DIR))

from pt_py_quality.cli import main  # noqa: E402 -- 直接运行脚本时注入源码路径

if __name__ == "__main__":
    sys.exit(main())
