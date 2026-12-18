"""后端契约防线：以 Pydantic v2 作为唯一边界校验与类型推导源。"""
from __future__ import annotations

from typing import Any, TypeVar

from pydantic import BaseModel, ValidationError

TModel = TypeVar("TModel", bound=BaseModel)


class ContractValidationError(ValueError):
    def __init__(self, boundary: str, exc: ValidationError) -> None:
        self.boundary = boundary
        self.errors = exc.errors()
        detail = "; ".join(
            f"{'.'.join(str(x) for x in e.get('loc', ())) or '(root)'}: {e.get('msg', '')}"
            for e in self.errors
        )
        super().__init__(f"[ContractValidationError:{boundary}] Pydantic 边界校验失败：{detail}")


def parse_boundary(model: type[TModel], raw: Any, boundary: str = "api") -> TModel:
    """在 API / 外部 JSON / 模型输出边界强制执行 Pydantic v2 校验。"""
    try:
        return model.model_validate(raw)
    except ValidationError as exc:
        raise ContractValidationError(boundary, exc) from exc
