"""Run an isolated, time-bounded Docling conversion for a page interval."""
from __future__ import annotations

import argparse
from dataclasses import fields
import importlib.metadata
import json
import os
from pathlib import Path
import resource
import signal
import subprocess
import sys
import tempfile
from uuid import UUID
import time
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from knowledge_batch_manifest import SCHEMA_VERSION, build_files, package_checksum, sha256_bytes, write_json
from knowledge_profile import KnowledgeProfile


class BatchCancelledError(RuntimeError):
    pass


class BatchTimeoutError(TimeoutError):
    """Conversion exceeded its deadline; the worker may split the interval."""
    code = "BATCH_TIMEOUT"


class BatchProcessKilledError(RuntimeError):
    """The Docling child died from a signal (SIGKILL usually means the memory limit)."""
    code = "BATCH_PROCESS_KILLED"


class BatchProcessFailedError(RuntimeError):
    code = "BATCH_PROCESS_FAILED"


class BatchOutputTooLargeError(ValueError):
    code = "OUTPUT_TOO_LARGE"


def _file_sha256(path: Path) -> str:
    import hashlib
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _profile(raw: Any) -> KnowledgeProfile:
    if not isinstance(raw, dict):
        raise ValueError("profile precisa ser um objeto JSON")
    allowed = {item.name for item in fields(KnowledgeProfile)}
    unknown = set(raw) - allowed
    if unknown:
        raise ValueError(f"campos desconhecidos no profile: {', '.join(sorted(unknown))}")
    return KnowledgeProfile(**raw)


def _native_text_counts(input_path: Path, start: int, end: int) -> dict[int, int | None]:
    """Count native characters per page without retaining or logging the text."""
    counts: dict[int, int | None] = {number: None for number in range(start, end + 1)}
    document = None
    try:
        from pypdfium2 import PdfDocument
        document = PdfDocument(str(input_path))
        for number in counts:
            page = document[number - 1]
            text_page = None
            try:
                text_page = page.get_textpage()
                counts[number] = len((text_page.get_text_range() or '').strip())
            finally:
                if text_page is not None:
                    text_page.close()
                page.close()
    except Exception:
        pass  # Unknown evidence must never be presented as absence of native text.
    finally:
        if document is not None:
            document.close()
    return counts


def _conversion_child(input_path: Path, request_path: Path, output_dir: Path) -> int:
    from run_mineru import get_document_converter, normalize_content_list

    request = json.loads(request_path.read_text(encoding="utf-8"))
    profile = _profile(request["profile"])
    start, end = request["pageStart"], request["pageEnd"]
    if profile.formula_stage == "openrouter-v1":
        import remote_formulas
        remote_formulas.api_key()  # Fail before minutes of conversion, not after.
    init_started = time.monotonic()
    # One slot so the converter can be released before a full-page OCR retry loads its own models.
    converters = [get_document_converter(knowledge_profile=profile)]
    converter_init_ms = round((time.monotonic() - init_started) * 1000)
    conversion_started = time.monotonic()
    result = converters[0].convert(input_path, raises_on_error=False, page_range=(start, end))
    conversion_ms = round((time.monotonic() - conversion_started) * 1000)
    document = getattr(result, "document", None)
    status = getattr(getattr(result, "status", None), "value", getattr(result, "status", None))
    raw_errors = getattr(result, "errors", []) or []
    errors = [str(getattr(error, "error_message", error))[:1000] for error in raw_errors]
    if document is None:
        raise RuntimeError("Docling retornou ConversionResult sem document")

    native_counts = _native_text_counts(input_path, start, end)
    conversion_ok = status == "success" and not errors
    from textless_pages import (
        BLANK_PAGE, FAILED_PAGE, NOT_RECOGNIZED, RECOVERED, TextlessPages, merge_pages, recognized_characters, resolve_textless_pages,
    )

    def full_page_converter():
        import gc
        converters.clear()
        gc.collect()
        return get_document_converter(knowledge_profile=profile, full_page_ocr=True)

    retry_started = time.monotonic()
    # A failed conversion proves nothing about its pages: every one stays FAILED below.
    textless = resolve_textless_pages(
        input_path, document, range(start, end + 1), native_counts,
        ocr_enabled=profile.do_ocr, full_page_converter=full_page_converter,
    ) if conversion_ok else TextlessPages()
    textless_ms = round((time.monotonic() - retry_started) * 1000)
    blank_pages = {number for number, state in textless.states.items() if state == BLANK_PAGE}

    deferred, readings, readings_ms = None, None, None
    if profile.formula_stage is not None:
        import deferred_formulas
        # After the blank/full-page OCR pass, so indexes match the final document.
        deferred = deferred_formulas.collect(document, request["contentHash"])
    if profile.formula_stage == "openrouter-v1":
        readings_started = time.monotonic()
        readings = remote_formulas.read_formulas(input_path, [record for record, _ in deferred])
        for (_, item), reading in zip(deferred, readings, strict=True):
            if reading["status"] == "READ":
                item.text = reading["text"]
        # Whatever is still unread keeps its marker and its empty text, which blocks publication.
        deferred = [pair for pair, reading in zip(deferred, readings, strict=True) if reading["status"] != "READ"]
        readings_ms = round((time.monotonic() - readings_started) * 1000)
    import list_numbers
    list_numbers.restore(document)
    inline_readings, inline_ms = None, None
    if profile.formula_stage == "openrouter-v1":
        import inline_math
        inline_started = time.monotonic()
        inline_readings = inline_math.apply(inline_math.read_paragraphs(input_path, inline_math.candidates(document)))
        inline_ms = round((time.monotonic() - inline_started) * 1000)
    text_pages = recognized_characters(document)
    layout = normalize_content_list(document)
    if deferred is not None:
        deferred_formulas.mark_layout(layout, deferred)
    from visual_asset_export import export_scanned_page_assets, export_visual_assets
    figure_assets, figure_warnings = export_visual_assets(document, request["contentHash"])
    figure_pages = {asset.page_number for asset in figure_assets}
    page_assets, page_warnings = export_scanned_page_assets(
        input_path, request["contentHash"], existing_page_numbers=figure_pages,
        page_start=start, page_end=end,
    )
    page_assets = [asset for asset in page_assets if asset.page_number not in blank_pages]
    visual_assets = [*figure_assets, *page_assets]
    by_page = {entry["pageNumber"]: entry["elements"] for entry in layout.get("pages", [])}
    merged_result = merge_pages(result, textless)
    parsed_pages = {getattr(page, 'page_no', None): page for page in merged_result.pages}
    pages = []
    for number in range(start, end + 1):
        elements = by_page.get(number, [])
        character_count = sum(len(element.get("text") or "") for element in elements)
        image_count = sum(element.get("type", "").upper() in {"PICTURE", "IMAGE"} for element in elements) + sum(asset.page_number == number for asset in visual_assets)
        # A raster fallback preserves the source image but cannot prove that
        # Docling extracted content or that the page is truly blank.
        has_converted_items = bool(elements)
        parsed_page = getattr(parsed_pages.get(number), 'parsed_page', None)
        cells = getattr(parsed_page, 'textline_cells', None) if parsed_page is not None else None
        ocr_cells = sum(getattr(cell, 'from_ocr', False) is True for cell in cells) if cells is not None else None
        native_count = native_counts[number]
        state = textless.states.get(number)
        if state == BLANK_PAGE and conversion_ok and not elements and image_count == 0:
            page_status, page_errors = "VERIFIED_BLANK", []
        elif conversion_ok and has_converted_items and number in text_pages and state != FAILED_PAGE:
            page_status, page_errors = "CONVERTED", []
        elif conversion_ok and state == NOT_RECOGNIZED and image_count > 0:
            # Picture without text: the image is kept and the page is reported, never silently accepted.
            page_status, page_errors = "CONVERTED", []
        else:
            detail = textless.details.get(number) if state == FAILED_PAGE else None
            page_status = "FAILED"
            page_errors = errors or [f"{detail or 'Página sem texto reconhecido.'} O raster sozinho não comprova conteúdo nem página em branco."]
        pages.append({
            "pageNumber": number,
            "status": page_status,
            "characterCount": character_count,
            "layoutItemCount": len(elements),
            "imageCount": image_count,
            "errors": page_errors,
            **({"blankEvidence": textless.details[number]} if page_status == "VERIFIED_BLANK" else {}),
            **({"textRecognition": "NOT_RECOGNIZED"} if page_status == "CONVERTED" and state == NOT_RECOGNIZED else {}),
            **({"textRecognition": "RECOVERED_FULL_PAGE_OCR"} if page_status == "CONVERTED" and state == RECOVERED else {}),
            "ocrEvidence": {
                "requested": profile.do_ocr,
                "reason": "configured" if profile.do_ocr else "disabled_by_profile",
                "nativeCharacterCount": native_count,
                "recognizedOcrLineCount": ocr_cells,
                "effective": "OBSERVED" if ocr_cells else ("NOT_OBSERVED" if ocr_cells == 0 else "UNKNOWN"),
            },
        })

    output_dir.mkdir(parents=True, exist_ok=True)
    markdown = document.export_to_markdown() if deferred is None else deferred_formulas.export_markdown(document, deferred)
    doc_json = document.export_to_dict()
    (output_dir / "document.md").write_text(markdown, encoding="utf-8")
    write_json(output_dir / "document.json", doc_json)
    write_json(output_dir / "layout.json", layout)
    if profile.ocr_confidence_policy == "required-v1":
        from ocr_confidence import build_ocr_confidence
        sidecar = build_ocr_confidence(
            merged_result, document, review_threshold=profile.ocr_review_threshold, ocr_enabled=profile.do_ocr,
        )
        write_json(output_dir / "ocr-confidence.json", sidecar)
    for asset in visual_assets:
        asset_path = output_dir / "assets" / f"{asset.asset_key}.png"
        asset_path.parent.mkdir(parents=True, exist_ok=True)
        asset_path.write_bytes(asset.content)
    request.update({
        "schemaVersion": SCHEMA_VERSION,
        "parserVersion": importlib.metadata.version("docling"),
        "ocrConfidencePolicy": profile.ocr_confidence_policy,
        "pages": pages,
        "visualAssets": [asset.manifest_entry() for asset in visual_assets],
        "assetWarnings": [*figure_warnings, *page_warnings],
        **({"deferredFormulas": deferred_formulas.manifest_entry(deferred)} if deferred is not None else {}),
        **({"formulaReadings": remote_formulas.write_evidence(output_dir, readings), "formulaReadingsMs": readings_ms} if readings is not None else {}),
        **({"inlineMath": inline_readings, "inlineMathMs": inline_ms} if inline_readings is not None else {}),
        "status": "COMPLETED" if all(page["status"] != "FAILED" for page in pages) else "PARTIAL",
        "conversionStatus": status,
        "errors": errors,
        "converterInitializationMs": converter_init_ms,
        "conversionMs": conversion_ms,
        "textlessPagesMs": textless_ms,
        "fullPageOcrPages": sorted(textless.full_page_ocr),
        "peakRssBytes": int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1024 if sys.platform != "darwin" else 1)),
        "peakRssScope": "conversion_child_process",
    })
    write_json(output_dir / "manifest.json", request)
    return 0


def run_batch(
    request: dict[str, Any],
    input_path: Path,
    output_dir: Path,
    *,
    timeout_seconds: float | None = None,
    max_response_bytes: int | None = None,
    cancel_event: Any | None = None,
    absolute_deadline: float | None = None,
) -> dict[str, Any]:
    """Execute conversion in a process group and package only finalized outputs."""
    profile = _profile(request.get("profile"))
    start, end = request.get("pageStart"), request.get("pageEnd")
    if any(not isinstance(value, int) or isinstance(value, bool) for value in (start, end)) or start < 1 or end < start or end - start + 1 > profile.batch_pages:
        raise ValueError(f"intervalo de páginas deve ser inclusivo e conter até {profile.batch_pages} páginas")
    for key in ("documentId", "runId"):
        if not isinstance(request.get(key), str) or not request[key]:
            raise ValueError(f"{key} é obrigatório")
        try:
            UUID(request[key])
        except ValueError as exc:
            raise ValueError(f"{key} precisa ser UUID") from exc
    for key in ("contentHash", "configurationHash"):
        if not isinstance(request.get(key), str) or len(request[key]) != 64 or any(c not in "0123456789abcdefABCDEF" for c in request[key]):
            raise ValueError(f"{key} precisa ser SHA-256 hexadecimal")
    if request["configurationHash"].lower() != profile.digest():
        raise ValueError("configurationHash não corresponde ao perfil efetivo")
    if not input_path.is_file():
        raise ValueError("arquivo PDF ausente")
    if _file_sha256(input_path) != request["contentHash"].lower():
        raise ValueError("hash do arquivo não corresponde a contentHash")
    if cancel_event is not None and cancel_event.is_set():
        raise BatchCancelledError("O lote foi cancelado antes de criar o subprocesso.")
    work = Path(tempfile.mkdtemp(prefix="knowledge-batch-"))
    req_file = work / "request.json"
    child_out = work / "out"
    write_json(req_file, request)
    started = time.monotonic()
    local_deadline = min(
        absolute_deadline if absolute_deadline is not None else float("inf"),
        started + (timeout_seconds if timeout_seconds is not None else profile.batch_timeout_seconds),
    )
    if started >= local_deadline:
        import shutil
        shutil.rmtree(work, ignore_errors=True)
        raise BatchTimeoutError("Prazo absoluto expirou antes de iniciar o subprocesso.")
    process = subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve()), "--child", str(input_path), str(req_file), str(child_out)],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    try:
        while True:
            if cancel_event is not None and cancel_event.is_set():
                _terminate_group(process)
                process.communicate()
                raise BatchCancelledError("Todos os clientes encerraram a solicitação do lote.")
            remaining = local_deadline - time.monotonic()
            if remaining <= 0:
                _terminate_group(process)
                process.communicate()
                raise BatchTimeoutError("O limite absoluto de fila e conversão do lote expirou.")
            try:
                process.communicate(timeout=min(0.1, remaining))
                break
            except subprocess.TimeoutExpired:
                continue
        if cancel_event is not None and cancel_event.is_set():
            raise BatchCancelledError("Todos os clientes encerraram a solicitação do lote.")
        if time.monotonic() >= local_deadline:
            raise BatchTimeoutError("O limite absoluto de fila e conversão do lote expirou.")
        if process.returncode is not None and process.returncode < 0:
            raise BatchProcessKilledError(f"subprocesso Docling encerrado pelo sinal {-process.returncode}")
        if process.returncode != 0:
            raise BatchProcessFailedError(f"subprocesso Docling terminou com código {process.returncode}")
        manifest_path = child_out / "manifest.json"
        if not manifest_path.is_file():
            raise RuntimeError("subprocesso terminou sem manifest")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if time.monotonic() >= local_deadline:
            raise BatchTimeoutError("Prazo absoluto expirou durante a preparação dos artefatos.")
        manifest.update({key: request[key] for key in ("documentId", "runId", "contentHash", "configurationHash", "pageStart", "pageEnd")})
        if max_response_bytes is not None:
            total_file_bytes = sum(path.stat().st_size for path in child_out.rglob("*") if path.is_file() and path.name != "manifest.json")
            if total_file_bytes > max_response_bytes * 3 // 4:
                raise BatchOutputTooLargeError("Artefatos do lote excedem o limite de resposta")
        files = build_files(child_out)
        if cancel_event is not None and cancel_event.is_set():
            raise BatchCancelledError("Todos os clientes encerraram a solicitação do lote.")
        if not files:
            raise RuntimeError("lote não produziu artefatos")
        manifest["files"] = files
        output_dir.mkdir(parents=True, exist_ok=True)
        for item in files:
            target = output_dir / item["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            import base64
            target.write_bytes(base64.b64decode(item["contentBase64"]))
        write_json(output_dir / "manifest.json", manifest)
        package = [{"path": item["path"], "sha256": item["sha256"], "contentBase64": item["contentBase64"]} for item in files]
        if time.monotonic() >= local_deadline:
            raise BatchTimeoutError("Prazo absoluto expirou durante a preparação dos artefatos.")
        return {"manifest": manifest, "files": files, "artifactChecksum": package_checksum(files), "durationMs": round((time.monotonic() - started) * 1000)}
    finally:
        _terminate_group(process)
        process.communicate()
        import shutil
        shutil.rmtree(work, ignore_errors=True)


def _terminate_group(process: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()
        return
    try:
        os.killpg(process.pid, 0)
    except ProcessLookupError:
        return
    else:
        try:
            # The leader exited, but at least one descendant remains in the
            # process group. It has already received TERM; reap stragglers.
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--child", nargs=3, metavar=("INPUT", "REQUEST", "OUTPUT"))
    args = parser.parse_args()
    if not args.child:
        parser.error("somente execução interna do subprocesso")
    input_path, request_path, output_dir = map(Path, args.child)
    return _conversion_child(input_path, request_path, output_dir)


if __name__ == "__main__":
    raise SystemExit(main())
