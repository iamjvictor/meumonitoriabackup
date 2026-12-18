"""Bounded Docling OCR with immutable, validated interval checkpoints."""
from __future__ import annotations

from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
from typing import Any, Callable


MAX_CHECKPOINT_BYTES = 64 * 1024 * 1024
CHECKPOINT_VERSION = "docling-ocr-interval-v1"
DEFAULT_BATCH_PAGES = 4
# At 144 DPI this area corresponds to 16 million pixels before model allocations.
OCR_INTERVAL_AREA_BUDGET_POINTS = 4_000_000
DEFAULT_TIMEOUT_SECONDS = 1740


class IntervalError(RuntimeError):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


def _digest(key: str, body: bytes) -> bytes:
    checksum = sha256(key.encode() + b"\n")
    checksum.update(body)
    return checksum.hexdigest().encode()


def _unpack(key: str, contents: bytes) -> bytes:
    digest, _, body = contents.partition(b"\n")
    if not body or digest != _digest(key, body):
        raise IntervalError("OCR_CHECKPOINT_CORRUPT")
    return body


class FileCheckpoints:
    """File-backed implementation for isolated runs and local parser use."""

    def __init__(self, root: Path) -> None:
        self.root = root

    @contextmanager
    def lock(self, key: str):
        import fcntl

        path = self.root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.with_name(path.name + ".lock").open("ab") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def read(self, key: str) -> bytes | None:
        try:
            with (self.root / key).open("rb") as source:
                contents = source.read(MAX_CHECKPOINT_BYTES + 66)
        except FileNotFoundError:
            return None
        if len(contents) > MAX_CHECKPOINT_BYTES + 65:
            raise IntervalError("OCR_CHECKPOINT_TOO_LARGE")
        return contents

    def commit(self, key: str, contents: bytes) -> bytes:
        path = self.root / key
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".pending-", delete=False) as target:
            pending = Path(target.name)
            try:
                target.write(contents)
                target.flush()
                os.fsync(target.fileno())
                os.link(pending, path)
            finally:
                pending.unlink()
        fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        return contents


class ObjectCheckpoints:
    """Use the existing private object store with create-only writes."""

    def __init__(self, objects, *, prefix: str = "") -> None:
        self.objects = objects
        self.prefix = f"{prefix}/" if prefix else ""

    def lock(self, key: str):
        # Cloud Run dispatch is serialized by the worker ledger. The object
        # store arbitrates overlapping retries at the checkpoint boundary.
        return nullcontext()

    def read(self, key: str) -> bytes | None:
        record = self.objects.get_output(f"{self.prefix}{key}", MAX_CHECKPOINT_BYTES + 65)
        return record[0] if record is not None else None

    def commit(self, key: str, contents: bytes) -> bytes:
        try:
            self.objects.create_output(
                f"{self.prefix}{key}", contents, {"checkpoint-version": CHECKPOINT_VERSION}, "application/octet-stream",
            )
        except Exception as error:
            if not self.objects.is_precondition_failed(error):
                raise
            winner = self.read(key)
            if winner is None:
                raise IntervalError("OCR_CHECKPOINT_RACE") from None
            return winner
        return contents


def _decode(body: bytes, start: int, end: int):
    from docling_core.types.doc import DoclingDocument

    try:
        document = DoclingDocument.model_validate_json(body)
    except (ValueError, TypeError) as error:
        raise IntervalError("OCR_CHECKPOINT_INVALID_DOCUMENT") from error
    if list(document.pages) != list(range(start, end + 1)):
        raise IntervalError("OCR_INTERVAL_PAGE_COVERAGE")
    if any(number != page.page_no for number, page in document.pages.items()):
        raise IntervalError("OCR_INTERVAL_PAGE_COVERAGE")
    for item, _ in document.iterate_items(traverse_pictures=True):
        if any(prov.page_no not in document.pages for prov in getattr(item, "prov", ())):
            raise IntervalError("OCR_INTERVAL_PAGE_COVERAGE")
    return document


@dataclass(frozen=True)
class IntervalResult:
    document: Any
    confidence: dict[str, Any] | None = None


def _read_ocr_pages(payload: bytes, start: int, end: int) -> list[SimpleNamespace]:
    from docling_core.types.doc.base import Size
    from docling_core.types.doc.page import TextCell

    try:
        records = json.loads(payload)
        if not isinstance(records, list):
            raise ValueError("Invalid page evidence")
        pages = []
        seen: set[int] = set()
        for entry in records:
            number, size, cells = entry["pageNumber"], entry["size"], entry["cells"]
            if type(number) is not int or not start <= number <= end or number in seen:
                raise ValueError("Invalid page coverage")
            seen.add(number)
            pages.append(SimpleNamespace(
                page_no=number,
                size=Size.model_validate(size) if size is not None else None,
                parsed_page=SimpleNamespace(textline_cells=[TextCell.model_validate(cell) for cell in cells])
                if cells is not None else None,
            ))
        return pages
    except (ValueError, KeyError, TypeError) as error:
        raise IntervalError("OCR_CHECKPOINT_INVALID_EVIDENCE") from error


def _run_child(
    input_path: Path, start: int, end: int, *, force_backend_text: bool, timeout: float,
    collect_ocr: bool = False,
) -> bytes:
    from knowledge_batch_runner import _terminate_group

    with tempfile.TemporaryDirectory(prefix="docling-ocr-") as root:
        output = Path(root) / "document.json"
        command = [
            sys.executable, str(Path(__file__).resolve()), str(input_path), str(output),
            str(start), str(end), "true" if force_backend_text else "false", "true" if collect_ocr else "false",
        ]
        process = subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            try:
                process.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                raise IntervalError("OCR_INTERVAL_TIMEOUT") from None
            if process.returncode != 0:
                code = "OCR_INTERVAL_INCOMPLETE" if process.returncode == 2 else "OCR_INTERVAL_PROCESS_FAILED"
                raise IntervalError(code)
            if not output.is_file():
                raise IntervalError("OCR_INTERVAL_NO_DOCUMENT")
            if output.stat().st_size > MAX_CHECKPOINT_BYTES:
                raise IntervalError("OCR_CHECKPOINT_TOO_LARGE")
            return output.read_bytes()
        finally:
            _terminate_group(process)


def _child(input_path: str, output: str, start: str, end: str, force_backend_text: str, collect_ocr: str = "false") -> int:
    from run_mineru import get_document_converter

    first, last = int(start), int(end)
    converter = get_document_converter(
        do_ocr=True, force_backend_text=force_backend_text == "true",
        ocr_confidence_policy="required-v1" if collect_ocr == "true" else None,
    )
    result = converter.convert(Path(input_path), page_range=(first, last), raises_on_error=False)
    if result.status.value != "success" or result.errors:
        return 2
    with Path(output).open("w", encoding="utf-8") as target:
        if collect_ocr == "true":
            pages = []
            for page in result.pages:
                if not first <= page.page_no <= last:
                    continue
                cells = getattr(page.parsed_page, "textline_cells", None)
                pages.append({
                    "pageNumber": page.page_no,
                    "size": page.size.model_dump(mode="json") if page.size is not None else None,
                    "cells": [cell.model_dump(mode="json") for cell in cells] if cells is not None else None,
                })
            target.write(json.dumps(pages, ensure_ascii=False, separators=(",", ":")) + "\n")
        target.write(result.document.model_dump_json(by_alias=True, exclude_none=True))
    return 0


class OCRIntervals:
    """One conversion process at a time, with the original PDF and global page numbers."""

    def __init__(
        self, *, checkpoints: FileCheckpoints | ObjectCheckpoints, scope: str, batch_pages: int,
        worker: Callable = _run_child, stage: Callable | None = None, deadline: float | None = None,
    ) -> None:
        self.checkpoints = checkpoints
        self.scope = scope
        self.batch_pages = batch_pages
        self.worker = worker
        self.stage = stage
        self.deadline = deadline

    def convert(
        self, input_path: Path, *, page_count: int, force_backend_text: bool, review_threshold: float | None = None,
    ) -> IntervalResult:
        from docling_core.types.doc import DoclingDocument

        if page_count < 1 or self.batch_pages < 1:
            raise IntervalError("OCR_INTERVAL_INVALID_RANGE")
        with input_path.open("rb") as source:
            pdf_hash = file_digest(source, "sha256").hexdigest()
        identity = {
            "version": CHECKPOINT_VERSION,
            "scope": self.scope,
            "pdfSha256": pdf_hash,
            "forceBackendText": force_backend_text,
            "pageCount": page_count,
            "batchPages": self.batch_pages,
        }
        collect_ocr = review_threshold is not None
        if collect_ocr:
            identity["ocrReviewThreshold"] = review_threshold
        namespace = sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        deadline = self.deadline if self.deadline is not None else time.monotonic() + DEFAULT_TIMEOUT_SECONDS
        origin = None
        evidence: list[SimpleNamespace] = []

        def decode_interval(body: bytes, start: int, end: int):
            if not collect_ocr:
                return _decode(body, start, end), []
            raw_evidence, _, document = body.partition(b"\n")
            return _decode(document, start, end), _read_ocr_pages(raw_evidence, start, end)

        def documents():
            nonlocal origin
            for start in range(1, page_count + 1, self.batch_pages):
                end = min(start + self.batch_pages - 1, page_count)
                key = f"checkpoints/{CHECKPOINT_VERSION}/{namespace}/{start}-{end}"
                started = time.monotonic()
                with self.checkpoints.lock(key):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise IntervalError("OCR_INTERVAL_TIMEOUT")
                    contents = self.checkpoints.read(key)
                    reused = contents is not None
                    if contents is None:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise IntervalError("OCR_INTERVAL_TIMEOUT")
                        body = self.worker(
                            input_path, start, end, force_backend_text=force_backend_text, timeout=remaining,
                            **({"collect_ocr": True} if collect_ocr else {}),
                        )
                        if len(body) > MAX_CHECKPOINT_BYTES:
                            raise IntervalError("OCR_CHECKPOINT_TOO_LARGE")
                        document, page_evidence = decode_interval(body, start, end)
                        contents = _digest(key, body) + b"\n" + body
                        winner = self.checkpoints.commit(key, contents)
                        if winner is not contents:
                            document, page_evidence = decode_interval(_unpack(key, winner), start, end)
                            reused = True
                    else:
                        document, page_evidence = decode_interval(_unpack(key, contents), start, end)
                if origin is None:
                    origin = document.origin
                if self.stage is not None:
                    self.stage("docling_parser.ocr_batch_complete", {
                        "batch_start_page": start,
                        "batch_end_page": end,
                        "batch_pages": end - start + 1,
                        "completed_batches": (start - 1) // self.batch_pages + 1,
                        "total_batches": (page_count + self.batch_pages - 1) // self.batch_pages,
                        "batch_ms": round((time.monotonic() - started) * 1000),
                        "checkpoint_reused": reused,
                    })
                evidence.extend(page_evidence)
                yield document

        # Docling reindexes item references in traversal order. The chunks
        # are already contiguous from page 1, so page translation is zero.
        combined = DoclingDocument.concatenate(documents())
        combined.origin = origin
        if list(combined.pages) != list(range(1, page_count + 1)):
            raise IntervalError("OCR_INTERVAL_PAGE_COVERAGE")
        if time.monotonic() >= deadline:
            raise IntervalError("OCR_INTERVAL_TIMEOUT")
        confidence = None
        if review_threshold is not None:
            from ocr_confidence import build_ocr_confidence
            confidence = build_ocr_confidence(
                SimpleNamespace(pages=evidence), combined, review_threshold=review_threshold, ocr_enabled=True,
            )
        return IntervalResult(combined, confidence)


def interval_size(largest_page_area_points: float = 0) -> int:
    try:
        pages = int(os.getenv("DOCUMENT_PARSER_OCR_BATCH_PAGES", str(DEFAULT_BATCH_PAGES)))
    except ValueError as error:
        raise IntervalError("OCR_INTERVAL_INVALID_CONFIGURATION") from error
    if not 1 <= pages <= 8:
        raise IntervalError("OCR_INTERVAL_INVALID_CONFIGURATION")
    if largest_page_area_points > 0:
        area_bound = max(1, int(OCR_INTERVAL_AREA_BUDGET_POINTS // largest_page_area_points))
        return min(pages, area_bound)
    return pages


if __name__ == "__main__":
    raise SystemExit(_child(*sys.argv[1:]))
