"""Read the formulas a text-only batch deferred: one crop at a time, one checkpoint per formula.

The child process owns the model and never sees the checkpoint store; the parent saves each
finished formula as soon as it appears, so a timeout or a kill only loses the one in progress.
Every requested formula ends as READ, FAILED (with a reason) or pending. None is dropped.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from typing import Any, Callable, Iterator

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from knowledge_batch_runner import (
    BatchCancelledError, BatchProcessFailedError, BatchProcessKilledError, BatchTimeoutError, _file_sha256, _terminate_group,
)
from ocr_intervals import _digest, _unpack

SCHEMA_VERSION = "formula-batch-v1"
# Same crop as Docling's own formula stage (CodeFormulaVlmModel).
CROP_SCALE = 1.67
CROP_EXPANSION = 0.18
RETRIED_REASONS = ("MODEL_ERROR", "RENDER_ERROR")
_FORMULA_ID = re.compile(r"f-[0-9a-f]{32}(?:-\d+)?")


@dataclass(frozen=True, slots=True)
class FormulaSettings:
    # None keeps the dtype of the Docling preset (bfloat16).
    dtype: str | None = None
    max_new_tokens: int = 2048
    num_threads: int = 4

    def __post_init__(self) -> None:
        if self.dtype not in (None, "bfloat16", "float32"):
            raise ValueError("dtype deve ser bfloat16, float32 ou ausente")
        for name, limit in (("max_new_tokens", 8192), ("num_threads", 64)):
            value = getattr(self, name)
            if type(value) is not int or not 1 <= value <= limit:
                raise ValueError(f"{name} precisa estar entre 1 e {limit}")

    def digest(self) -> str:
        effective = asdict(self)
        effective.pop("num_threads")  # Changes speed, not the text.
        effective.update(schema=SCHEMA_VERSION, docling=importlib.metadata.version("docling"),
                         preset="codeformulav2", scale=CROP_SCALE, expansion=CROP_EXPANSION)
        return hashlib.sha256(json.dumps(effective, sort_keys=True).encode()).hexdigest()


class CropError(ValueError):
    """The region cannot be cropped; trying again would give the same answer."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def crop_formula(pdf: Any, item: dict[str, Any], *, scale: float = 1.0, margin: float | None = None):
    """Render only the region of one formula, with Docling's margin (or one in points) and a multiple of its scale."""
    from docling_core.types.doc import BoundingBox, CoordOrigin

    bbox, origin = item.get("bbox"), item.get("coordOrigin")
    if (not isinstance(bbox, list) or len(bbox) != 4 or origin not in ("TOPLEFT", "BOTTOMLEFT")
            or any(type(value) not in (int, float) or not math.isfinite(value) for value in bbox)):
        raise CropError("INVALID_BBOX")
    if not 1 <= item["pageNumber"] <= len(pdf):
        raise CropError("INVALID_PAGE")
    page = pdf[item["pageNumber"] - 1]
    try:
        width, height = page.get_size()
        left, top, right, bottom = bbox
        box = BoundingBox(l=left, t=top, r=right, b=bottom, coord_origin=CoordOrigin(origin)).to_bottom_left_origin(height)
        if box.r <= box.l or box.t <= box.b:
            raise CropError("INVALID_BBOX")
        if margin is None:
            box = box.expand_by_scale(CROP_EXPANSION, CROP_EXPANSION)
        else:
            box = box.model_copy(update={"l": box.l - margin, "r": box.r + margin, "b": box.b - margin, "t": box.t + margin})
        left, right = max(0.0, box.l), min(width, box.r)
        bottom, top = max(0.0, box.b), min(height, box.t)
        scale *= CROP_SCALE
        size = round((right - left) * scale), round((top - bottom) * scale)
        if min(size) < 1:
            raise CropError("EMPTY_CROP")
        bitmap = page.render(scale=scale * 1.5, crop=(left, bottom, width - right, height - top))
        try:
            return bitmap.to_pil().convert("RGB").resize(size)
        finally:
            bitmap.close()
    finally:
        page.close()


def load_reader(settings: FormulaSettings) -> Callable[[Any], tuple[str, int]]:
    """Docling's formula model, called directly so that errors and truncation are not swallowed."""
    import torch
    from docling.datamodel.accelerator_options import AcceleratorOptions
    from docling.datamodel.pipeline_options import CodeFormulaVlmOptions
    from docling.datamodel.settings import settings as docling_settings
    from docling.datamodel.vlm_engine_options import TransformersVlmEngineOptions
    from docling.models.inference_engines.vlm import VlmEngineInput
    from docling.models.stages.code_formula.code_formula_vlm_model import CodeFormulaVlmModel

    options = CodeFormulaVlmOptions.from_preset("codeformulav2")
    if settings.dtype is not None:
        options = options.model_copy(update={"engine_options": TransformersVlmEngineOptions(torch_dtype=settings.dtype)})
    model = CodeFormulaVlmModel(
        enabled=True, enable_remote_services=False, artifacts_path=docling_settings.artifacts_path, options=options,
        accelerator_options=AcceleratorOptions(num_threads=settings.num_threads),
    )

    def read(image: Any) -> tuple[str, int]:
        generated = 0

        def count(input_ids, _scores, **_kwargs):
            nonlocal generated
            generated += 1
            return torch.zeros(input_ids.shape[0], dtype=torch.bool, device=input_ids.device)

        output = model.engine.predict_batch([VlmEngineInput(
            image=image, prompt="<formula>", temperature=0.0, max_new_tokens=settings.max_new_tokens,
            extra_generation_config={"skip_special_tokens": False, "custom_stopping_criteria": [count]},
        )])[0]
        return model._post_process([output.text])[0].strip(), generated

    return read


def read_formulas(
    input_path: Path, items: list[dict[str, Any]], settings: FormulaSettings,
    *, reader_factory: Callable[[FormulaSettings], Callable[[Any], tuple[str, int]]] = load_reader,
) -> Iterator[dict[str, Any]]:
    from pypdfium2 import PdfDocument

    reader = None
    pdf = PdfDocument(str(input_path))
    try:
        for item in items:
            started = time.monotonic()
            text, reason, tokens = None, None, 0
            try:
                image = crop_formula(pdf, item)
            except CropError as error:
                reason = error.reason
            except Exception:
                # An unreadable page must not end the child: every later formula would stay behind it.
                reason = "RENDER_ERROR"
            else:
                if reader is None:
                    # A model that does not load is a failure of the stage, not of this formula.
                    reader = reader_factory(settings)
                try:
                    text, tokens = reader(image)
                except Exception:
                    reason = "MODEL_ERROR"
                else:
                    if tokens >= settings.max_new_tokens:
                        text, reason = None, "TRUNCATED"
                    elif not text:
                        text, reason = None, "EMPTY_TEXT"
            yield {
                "formulaId": item["formulaId"], "status": "FAILED" if reason else "READ", "text": text, "reason": reason,
                "generatedTokens": tokens, "durationMs": round((time.monotonic() - started) * 1000),
            }
    finally:
        pdf.close()


def _write_atomic(path: Path, value: Any) -> None:
    pending = path.with_suffix(".pending")
    pending.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
    os.replace(pending, path)


def _child(input_path: Path, request_path: Path, output_dir: Path, *, reader_factory: Callable = load_reader) -> int:
    request = json.loads(request_path.read_text(encoding="utf-8"))
    results = read_formulas(input_path, request["items"], FormulaSettings(**request["settings"]), reader_factory=reader_factory)
    for index, result in enumerate(results):
        _write_atomic(output_dir / f"{index:06d}.json", result)
    return 0


def _validate(input_path: Path, content_hash: Any, items: Any) -> str:
    if not isinstance(content_hash, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", content_hash):
        raise ValueError("contentHash precisa ser SHA-256 hexadecimal")
    if not isinstance(items, list):
        raise ValueError("items precisa ser uma lista")
    seen: set[str] = set()
    for item in items:
        identity = item.get("formulaId") if isinstance(item, dict) else None
        if not isinstance(identity, str) or not _FORMULA_ID.fullmatch(identity):
            raise ValueError("formulaId inválido")
        if identity in seen:
            raise ValueError(f"formulaId repetido: {identity}")
        if type(item.get("pageNumber")) is not int:
            raise ValueError(f"pageNumber inválido em {identity}")
        seen.add(identity)
    if not input_path.is_file():
        raise ValueError("arquivo PDF ausente")
    if _file_sha256(input_path) != content_hash.lower():
        raise ValueError("hash do arquivo não corresponde a contentHash")
    return content_hash.lower()


def _child_command(input_path: Path, request_path: Path, output_dir: Path) -> list[str]:
    return [sys.executable, str(Path(__file__).resolve()), str(input_path), str(request_path), str(output_dir)]


def run_formula_batch(
    input_path: Path, content_hash: str, items: list[dict[str, Any]], checkpoints: Any, *,
    settings: FormulaSettings = FormulaSettings(), timeout_seconds: float, cancel_event: Any | None = None,
    command: Callable[[Path, Path, Path], list[str]] = _child_command,
) -> dict[str, Any]:
    """Read every formula without a checkpoint. `checkpoints` is a FileCheckpoints or ObjectCheckpoints.

    A timeout or a dead child returns PARTIAL with `stopCode`, `pending` and the formula that was
    running, so the caller can call again and continue. Cancellation raises, after saving what is done.
    """
    started = time.monotonic()
    deadline = started + timeout_seconds
    content_hash = _validate(input_path, content_hash, items)
    settings_hash = settings.digest()

    def key(item: dict[str, Any]) -> str:
        # Bound to the region too: the same id with another crop must not reuse the text.
        region = json.dumps([item["pageNumber"], item.get("bbox"), item.get("coordOrigin")])
        suffix = hashlib.sha256(region.encode()).hexdigest()[:16]
        return f"checkpoints/{SCHEMA_VERSION}/{content_hash}/{settings_hash}/{item['formulaId']}-{suffix}"

    def decode(item: dict[str, Any], contents: bytes) -> dict[str, Any]:
        return json.loads(_unpack(key(item), contents))

    results: dict[str, dict[str, Any]] = {}
    for item in items:
        contents = checkpoints.read(key(item))
        if contents is not None:
            results[item["formulaId"]] = decode(item, contents)
    reused = len(results)
    todo = [item for item in items if item["formulaId"] not in results]

    def save(item: dict[str, Any], result: dict[str, Any]) -> None:
        if result["formulaId"] != item["formulaId"]:
            raise BatchProcessFailedError("subprocesso devolveu fórmula fora de ordem")
        if result["reason"] not in RETRIED_REASONS:  # May be transient: reported now, tried again next time.
            name = key(item)
            body = json.dumps(result, ensure_ascii=False, sort_keys=True).encode()
            with checkpoints.lock(name):
                contents = checkpoints.read(name)
                if contents is None:
                    contents = checkpoints.commit(name, _digest(name, body) + b"\n" + body)
            result = decode(item, contents)
        results[item["formulaId"]] = result

    stop: Exception | None = None
    finished = 0
    if todo:
        with tempfile.TemporaryDirectory(prefix="formula-batch-") as root:
            request_path, output_dir = Path(root) / "request.json", Path(root) / "out"
            output_dir.mkdir()
            _write_atomic(request_path, {"items": todo, "settings": asdict(settings)})

            def collect() -> None:
                nonlocal finished
                while finished < len(todo) and (path := output_dir / f"{finished:06d}.json").is_file():
                    save(todo[finished], json.loads(path.read_text(encoding="utf-8")))
                    path.unlink()
                    finished += 1

            process = subprocess.Popen(
                command(input_path, request_path, output_dir),
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
            )
            try:
                while process.poll() is None:
                    collect()
                    if cancel_event is not None and cancel_event.is_set():
                        stop = BatchCancelledError("A leitura de fórmulas foi cancelada.")
                        break
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        stop = BatchTimeoutError("O prazo da leitura de fórmulas expirou.")
                        break
                    try:
                        process.wait(timeout=min(0.1, remaining))
                    except subprocess.TimeoutExpired:
                        pass
            finally:
                _terminate_group(process)
                process.wait()
            collect()
            if stop is None and process.returncode < 0:
                stop = BatchProcessKilledError(f"subprocesso encerrado pelo sinal {-process.returncode}")
            elif stop is None and (process.returncode or finished < len(todo)):
                stop = BatchProcessFailedError(f"subprocesso terminou com código {process.returncode}")
    if isinstance(stop, BatchCancelledError):
        raise stop
    pending = [item["formulaId"] for item in todo[finished:]]
    return {
        "schemaVersion": SCHEMA_VERSION,
        "contentHash": content_hash,
        "settingsHash": settings_hash,
        "status": "PARTIAL" if pending else "COMPLETED",
        "items": [results[item["formulaId"]] for item in items if item["formulaId"] in results],
        "pending": pending,
        "stopCode": getattr(stop, "code", None) if pending else None,
        "interruptedFormulaId": pending[0] if pending else None,
        "reusedCount": reused,
        "durationMs": round((time.monotonic() - started) * 1000),
    }


if __name__ == "__main__":
    raise SystemExit(_child(*map(Path, sys.argv[1:4])))
