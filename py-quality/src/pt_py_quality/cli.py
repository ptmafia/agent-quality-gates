"""pt-py-verify: 跨项目可复用的 Python 机械质量门禁执行器（密钥扫描 + Ruff + Pyright + 自定义 AST 防 Slop）。"""
from __future__ import annotations

import argparse
import pathlib
import re
import shutil
import subprocess
import sys

from .slop_ast import DEFAULT_UI_PATH_PATTERN, PySlopFinding, scan_python_file

CONFIG_DIR = pathlib.Path(__file__).resolve().parent / "configs"
RUFF_BASE = CONFIG_DIR / "ruff.base.toml"
PYRIGHT_BASE = CONFIG_DIR / "pyrightconfig.base.json"

SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("OpenAI/Stripe Key", re.compile(r"\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b")),
    ("GitHub Token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("AWS Access Key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Private Key Header", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")),
]


def _resolve_tool(name: str) -> str | None:
    # 注意不要对 sys.executable 做 resolve()，否则在 venv 中会解引用回系统 Python 目录
    sibling = pathlib.Path(sys.executable).parent / name
    if sibling.exists():
        return str(sibling)
    return shutil.which(name)


def _uncommitted_py_files(cwd: pathlib.Path) -> list[pathlib.Path]:
    try:
        r = subprocess.run(["git", "status", "--porcelain"], cwd=str(cwd), capture_output=True, text=True, check=True)
    except (subprocess.CalledProcessError, OSError):
        return []
    out: list[pathlib.Path] = []
    for line in r.stdout.splitlines():
        if len(line) < 4 or "D" in line[:2]:
            continue
        rel = line[3:].strip().split(" -> ")[-1]
        if rel.endswith(".py"):
            p = cwd / rel
            if p.exists():
                out.append(p)
    return out


def _diff_base_py_files(cwd: pathlib.Path, base_ref: str) -> list[pathlib.Path]:
    files: dict[str, pathlib.Path] = {}
    try:
        r = subprocess.run(
            ["git", "diff", "--name-only", "--diff-filter=ACMRT", f"{base_ref}...HEAD"],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            check=True,
        )
        for line in r.stdout.splitlines():
            rel = line.strip()
            if rel.endswith(".py"):
                p = cwd / rel
                if p.exists():
                    files[str(p.resolve())] = p.resolve()
    except (subprocess.CalledProcessError, OSError) as exc:
        print(f"[py-verify] 无法计算相对 {base_ref} 的 git diff：{exc}", file=sys.stderr)
    for p in _uncommitted_py_files(cwd):
        files[str(p.resolve())] = p.resolve()
    return sorted(files.values())


def _all_py_files(cwd: pathlib.Path) -> list[pathlib.Path]:
    skip = {".git", ".venv", "venv", "node_modules", "__pycache__", "build", "dist", ".pytest_cache"}
    out: list[pathlib.Path] = []
    for p in sorted(cwd.rglob("*.py")):
        if any(part in skip for part in p.parts):
            continue
        out.append(p)
    return out


def scan_secrets(targets: list[pathlib.Path]) -> list[PySlopFinding]:
    findings: list[PySlopFinding] = []
    for path in targets:
        if not path.is_file() or path.stat().st_size > 1_000_000:
            continue
        text = path.read_text(encoding="utf-8", errors="ignore")
        for lineno, line in enumerate(text.splitlines(), 1):
            for label, pat in SECRET_PATTERNS:
                if pat.search(line):
                    findings.append(
                        PySlopFinding(
                            "py/secret-leak",
                            str(path),
                            lineno,
                            f"[安全防线] 疑似硬编码敏感凭证（{label}）。替代方案：改为环境变量读取（os.environ[...]）并将 .env 加入 .gitignore。",
                        )
                    )
    return findings


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="pt-py-verify", description="Ptmind Python 机械质量门禁执行器")
    ap.add_argument("--cwd", default=".", help="目标项目根目录")
    ap.add_argument("--changed-only", action="store_true", help="仅检查本地未提交的变更文件")
    ap.add_argument("--diff-base", default="", help="仅检查相对指定 git ref（如 origin/main）的新增/变更文件")
    ap.add_argument("--skip-ruff", action="store_true", help="跳过 Ruff 检查")
    ap.add_argument("--skip-pyright", action="store_true", help="跳过 Pyright 类型检查")
    ap.add_argument("--skip-secrets", action="store_true", help="跳过密钥防漏扫描")
    ap.add_argument("--max-lines", type=int, default=450, help="单文件最大有效代码行数（默认 450）")
    ap.add_argument("--ui-path-pattern", default=DEFAULT_UI_PATH_PATTERN, help="自定义视图层路径正则")
    ap.add_argument("files", nargs="*", help="显式指定待检查文件")
    args = ap.parse_args(argv)

    cwd = pathlib.Path(args.cwd).resolve()
    if args.files:
        targets = [(cwd / f).resolve() for f in args.files]
    elif args.diff_base:
        targets = _diff_base_py_files(cwd, args.diff_base)
        if not targets:
            print(f"[py-verify] --diff-base {args.diff_base} 模式下无变更 Python 文件，跳过。")
            return 0
    elif args.changed_only:
        targets = _uncommitted_py_files(cwd)
        if not targets:
            print("[py-verify] --changed-only 模式下无变更 Python 文件，跳过。")
            return 0
    else:
        targets = _all_py_files(cwd)

    if not targets:
        print("[py-verify] 未发现 Python 文件，跳过。")
        return 0

    ok = True
    rel_targets = [str(t.relative_to(cwd)) if t.is_relative_to(cwd) else str(t) for t in targets]

    # 0. 密钥防漏扫描
    if not args.skip_secrets:
        sec_findings = scan_secrets(targets)
        if sec_findings:
            ok = False
            for f in sec_findings:
                print(f"[ERROR] {f.file}:{f.line} ({f.rule})", file=sys.stderr)
                print(f"  {f.message}", file=sys.stderr)

    # 1. Ruff 静态检查
    ruff_bin = _resolve_tool("ruff")
    if not args.skip_ruff and ruff_bin:
        print(f"[py-verify] 1/3 运行 Ruff 检查 ({len(targets)} 个文件)...")
        ruff_cfg = cwd / "ruff.toml"
        cmd = [ruff_bin, "check"]
        if not ruff_cfg.exists() and not (cwd / "pyproject.toml").exists():
            cmd += ["--config", str(RUFF_BASE)]
        cmd += rel_targets
        r = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, check=False)
        if r.returncode != 0:
            ok = False
            print("[FAIL] Ruff 检查未通过（请按下方报错修复，禁止用无理由 # noqa 绕过）：", file=sys.stderr)
            print((r.stdout + "\n" + r.stderr).strip(), file=sys.stderr)
        else:
            print("[PASS] Ruff 检查通过")
    elif not args.skip_ruff:
        print("[WARN] 未检测到 ruff，跳过 1/3（可执行 `pip install -e .` 安装依赖）。", file=sys.stderr)

    # 2. Pyright 严格类型检查
    pyright_bin = _resolve_tool("pyright")
    if not args.skip_pyright and pyright_bin:
        print(f"[py-verify] 2/3 运行 Pyright 严格类型检查 ({len(targets)} 个文件)...")
        py_cfg = cwd / "pyrightconfig.json"
        cmd = [pyright_bin]
        if not py_cfg.exists():
            cmd += ["--project", str(PYRIGHT_BASE)]
        cmd += ["--pythonpath", sys.executable]
        cmd += rel_targets
        r = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, check=False)
        if r.returncode != 0:
            ok = False
            print("[FAIL] Pyright 严格类型检查未通过（请补齐类型注解或用 Pydantic 校验窄化，禁止用无理由 # type: ignore）：", file=sys.stderr)
            print((r.stdout + "\n" + r.stderr).strip(), file=sys.stderr)
        else:
            print("[PASS] Pyright 严格类型检查通过")
    elif not args.skip_pyright:
        print("[WARN] 未检测到 pyright，跳过 2/3（可执行 `pip install -e .` 安装依赖）。", file=sys.stderr)

    # 3. 自定义 AST 防 Slop 与 Agent 护栏检查
    print(f"[py-verify] 3/3 运行 pt-py-quality 自定义 AST 防 Slop 检查 ({len(targets)} 个文件)...")
    all_findings: list[PySlopFinding] = []
    for t, rel_t in zip(targets, rel_targets):
        all_findings.extend(
            scan_python_file(
                t,
                max_lines=args.max_lines,
                ui_path_pattern=args.ui_path_pattern,
                display_path=rel_t,
            )
        )

    if all_findings:
        ok = False
        for f in all_findings:
            print(f"[ERROR] {f.file}:{f.line} ({f.rule})", file=sys.stderr)
            print(f"  {f.message}", file=sys.stderr)
        print(f"\n[FAIL] Python 防 Slop 拦截：{len(all_findings)} 个错误。请按上方替代方案修复后重跑。", file=sys.stderr)
    else:
        print(f"[PASS] Python 防 Slop 检查通过 ({len(targets)} 个文件，0 错误)")

    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
