"""Python 自定义 AST 防 Slop 扫描器（报错即指令：拦截原因 + 工程风险 + 具体替代方案）。"""
from __future__ import annotations

import ast
import io
import pathlib
import re
import tokenize
from dataclasses import dataclass

DEFAULT_UI_PATH_PATTERN = r"(?:^|/)(?:src/)?(?:ui|views|presentation|components)/"
DEFAULT_FORBIDDEN_UI_IMPORTS = (
    "infra",
    "db",
    "database",
    "repositories",
    "sqlalchemy",
    "psycopg",
    "psycopg2",
    "pymysql",
    "pymongo",
    "sqlite3",
    "openai",
    "anthropic",
)
HTTP_FUNCS = {"get", "post", "put", "patch", "delete", "head", "request", "urlopen"}
HTTP_OWNERS = {"requests", "httpx", "urllib"}
AGENT_LOOP_FUNCS = {"run_agent", "agent_loop", "generate_text", "stream_text"}


@dataclass(frozen=True)
class PySlopFinding:
    rule: str
    file: str
    line: int
    message: str


def _is_test_file(path: pathlib.Path) -> bool:
    name = path.name
    return name.startswith("test_") or name.endswith("_test.py") or "tests" in path.parts


def _call_name(node: ast.Call) -> tuple[str, str]:
    f = node.func
    if isinstance(f, ast.Name):
        return "", f.id
    if isinstance(f, ast.Attribute):
        owner = f.value.id if isinstance(f.value, ast.Name) else ""
        if isinstance(f.value, ast.Attribute) and isinstance(f.value.value, ast.Name):
            owner = f.value.value.id
        return owner, f.attr
    return "", ""


def _kw_names(node: ast.Call) -> set[str]:
    return {kw.arg for kw in node.keywords if kw.arg}


def _is_empty_handler_body(body: list[ast.stmt]) -> bool:
    if not body:
        return True
    for stmt in body:
        if isinstance(stmt, ast.Pass):
            continue
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and stmt.value.value is Ellipsis:
            continue
        return False
    return True


def scan_python_source(
    source: str,
    file_path: str,
    *,
    max_lines: int = 450,
    ui_path_pattern: str = DEFAULT_UI_PATH_PATTERN,
    forbidden_ui_imports: tuple[str, ...] = DEFAULT_FORBIDDEN_UI_IMPORTS,
) -> list[PySlopFinding]:
    findings: list[PySlopFinding] = []
    p = pathlib.Path(file_path)
    norm_path = file_path.replace("\\", "/")
    is_test = _is_test_file(p)
    ui_re = re.compile(ui_path_pattern, re.IGNORECASE)

    # 1. 注释级防绕过检查（通过 tokenize 仅扫描真实注释，避免字符串字面量误报）
    non_empty_code_lines = sum(
        1 for raw in source.splitlines() if raw.strip() and not raw.strip().startswith("#")
    )
    try:
        for tok in tokenize.generate_tokens(io.StringIO(source).readline):
            if tok.type != tokenize.COMMENT:
                continue
            m = re.search(r"#\s*(type:\s*ignore|noqa|pyright:\s*ignore)(.*)$", tok.string)
            if m:
                rest = m.group(2).strip()
                if not re.search(r"(?:--|reason:|因为|原因)", rest):
                    findings.append(
                        PySlopFinding(
                            "py/no-unexplained-suppression",
                            file_path,
                            tok.start[0],
                            f"[防绕过门禁] 禁止无理由说明的 `# {m.group(1)}` 压制告警。"
                            "替代方案：先按类型/Lint 报错修复代码根因；确属极少数第三方库类型缺陷，请在 `--` 后写明具体理由（如 `# type: ignore[arg-type] -- 第三方库 stub 缺失`）。",
                        )
                    )
    except tokenize.TokenError as exc:
        findings.append(
            PySlopFinding("py/syntax-error", file_path, 1, f"[语法错误] Python 词法解析失败：{exc}")
        )
        return findings

    # 2. 单文件长度上限（测试文件豁免）
    if not is_test and non_empty_code_lines > max_lines:
        findings.append(
            PySlopFinding(
                "py/max-file-lines",
                file_path,
                1,
                f"[模块化防线] 单文件有效代码达 {non_empty_code_lines} 行，超过上限 {max_lines} 行。"
                "替代方案：按职责拆分为独立模块（如 contracts.py / service.py / adapter.py），保持单文件高内聚。",
            )
        )

    try:
        tree = ast.parse(source, filename=file_path)
    except SyntaxError as exc:
        findings.append(
            PySlopFinding("py/syntax-error", file_path, exc.lineno or 1, f"[语法错误] 无法解析 Python AST：{exc.msg}")
        )
        return findings

    in_ui_layer = bool(ui_re.search(norm_path))

    for node in ast.walk(tree):
        # 3. 禁止裸 except 或空 except 吞异常
        if isinstance(node, ast.ExceptHandler):
            if node.type is None:
                findings.append(
                    PySlopFinding(
                        "py/no-bare-or-empty-except",
                        file_path,
                        node.lineno,
                        "[可靠性防线] 禁止使用裸 `except:`（会误吞 KeyboardInterrupt / SystemExit 并掩盖真实异常）。"
                        "替代方案：明确捕获具体异常类型（如 `except (ValueError, OSError) as exc:`），并显式记录、返回错误或重新抛出。",
                    )
                )
            elif _is_empty_handler_body(node.body):
                findings.append(
                    PySlopFinding(
                        "py/no-bare-or-empty-except",
                        file_path,
                        node.lineno,
                        "[可靠性防线] 禁止空的 `except ...: pass` 静默吞异常（极易掩盖故障并制造假绿测试）。"
                        "替代方案：① 返回显式错误结果对象；② 记录结构化日志后 `raise`；③ 确需忽略时调用专用处理函数并记录边界原因。",
                    )
                )

        # 4. UI / 视图层架构分层隔离
        if in_ui_layer and isinstance(node, (ast.Import, ast.ImportFrom)):
            mods: list[str] = []
            if isinstance(node, ast.Import):
                mods = [a.name for a in node.names]
            elif node.module:
                mods = [node.module]
            for mod in mods:
                parts = mod.lower().split(".")
                if any(part in forbidden_ui_imports for part in parts):
                    findings.append(
                        PySlopFinding(
                            "py/enforce-layer-boundaries",
                            file_path,
                            node.lineno,
                            f'[架构分层防线] 视图层（{file_path}）禁止直接导入底层模块 "{mod}"。'
                            "替代方案：请通过 api/ 或 domain/ 中带 Pydantic 契约校验的窄接口函数获取数据，不要在 UI 层直连 DB 或模型 SDK。",
                        )
                    )

        # 5. 函数调用类检查（eval/exec/shell=True、HTTP 缺 timeout、Agent 缺 max_steps/timeout）
        if isinstance(node, ast.Call):
            owner, name = _call_name(node)
            kws = _kw_names(node)

            if name in ("eval", "exec") and owner == "":
                findings.append(
                    PySlopFinding(
                        "py/no-eval-exec-shell-true",
                        file_path,
                        node.lineno,
                        f"[安全防线] 禁止使用 `{name}()` 动态执行字符串代码。"
                        "替代方案：解析字面量请改用 `ast.literal_eval()`，动态分发请改用显式字典映射表。",
                    )
                )

            if owner == "subprocess" and "shell" in kws:
                for kw in node.keywords:
                    if kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
                        findings.append(
                            PySlopFinding(
                                "py/no-eval-exec-shell-true",
                                file_path,
                                node.lineno,
                                "[安全防线] 禁止 `subprocess.*(..., shell=True)`（存在命令注入与跨平台引号转义隐患）。"
                                '替代方案：改传参数列表（如 `subprocess.run(["git", "status"], check=True, timeout=30)`）。',
                            )
                        )

            if owner in HTTP_OWNERS and name in HTTP_FUNCS and "timeout" not in kws:
                findings.append(
                    PySlopFinding(
                        "py/require-timeout-on-http",
                        file_path,
                        node.lineno,
                        f"[网络熔断防线] `{owner}.{name}()` 缺少显式 `timeout=` 参数，远端无响应时会永久挂死进程。"
                        "替代方案：显式传入超时上限（如 `timeout=15.0` 或配置带默认 timeout 的客户端实例）。",
                    )
                )

            if name in AGENT_LOOP_FUNCS:
                if "max_steps" not in kws:
                    findings.append(
                        PySlopFinding(
                            "py/agent-require-guardrails",
                            file_path,
                            node.lineno,
                            f"[Agent 熔断防线] `{name}()` 缺少 `max_steps=` 步数上限，工具调用异常时会陷入死循环烧干 Token。"
                            "替代方案：显式传入 `max_steps=8` 或改用 `pt_py_quality.run_bounded_agent(...)`。",
                        )
                    )
                if "timeout" not in kws and "timeout_s" not in kws:
                    findings.append(
                        PySlopFinding(
                            "py/agent-require-guardrails",
                            file_path,
                            node.lineno,
                            f"[Agent 熔断防线] `{name}()` 缺少超时熔断（`timeout=` / `timeout_s=`）。"
                            "替代方案：显式传入 `timeout_s=30.0` 或使用 `pt_py_quality.run_bounded_agent(...)` 统一封装。",
                        )
                    )

    return findings


def scan_python_file(
    path: pathlib.Path,
    *,
    max_lines: int = 450,
    ui_path_pattern: str = DEFAULT_UI_PATH_PATTERN,
    forbidden_ui_imports: tuple[str, ...] = DEFAULT_FORBIDDEN_UI_IMPORTS,
    display_path: str | None = None,
) -> list[PySlopFinding]:
    text = path.read_text(encoding="utf-8", errors="replace")
    return scan_python_source(
        text,
        display_path or str(path),
        max_lines=max_lines,
        ui_path_pattern=ui_path_pattern,
        forbidden_ui_imports=forbidden_ui_imports,
    )
