"""Read the formulas of one batch with a vision model on OpenRouter and keep the evidence for review.

Each formula is read twice, from two renderings of the same region. When the readings differ, a third
one decides. Without two equal readings, or when they disagree on a relation sign, the formula is kept
but marked for human review.
"""
from __future__ import annotations

import base64
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import io
import json
import os
from pathlib import Path
import threading
import time
from typing import Any, Callable
import urllib.error
import urllib.request

from latex_compare import LatexError, canonical, clean

SCHEMA_VERSION = "formula-readings-v1"
MODEL = "deepseek/deepseek-v4.1-flash"
URL = "https://openrouter.ai/api/v1/chat/completions"
# Multiples of the crop scale. Changing these, the model or the prompt requires a new formula_stage name.
SCALES = (1.0, 2.0, 3.0)
PROMPT = (
    "Transcribe the formula in this image to LaTeX exactly as printed. Do not correct, complete, simplify, translate or solve "
    "anything, even if it looks wrong. Preserve every charge, subscript, superscript, state label, arrow type and relation sign "
    "(= versus \\approx). If a symbol is unreadable write [?]. Return only plain LaTeX: no dollar signs, no Unicode sub or "
    "superscripts, no comments. Separate lines with \\\\."
)
MAX_TOKENS = 4000
WORKERS = 16
ATTEMPTS = 3
_RELATIONS = set("=≈≠<>≤≥")
REQUEST_TIMEOUT_SECONDS = 45.0
BUDGET_SECONDS = 180.0


class ReadError(RuntimeError):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def api_key() -> str:
    key = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if not key:
        raise RuntimeError("OPENROUTER_API_KEY ausente: a leitura de fórmulas está ligada sem credencial")
    return key


def _request(png: bytes, key: str, timeout: float, prompt: str) -> str:
    body = {
        "model": MODEL, "temperature": 0, "max_tokens": MAX_TOKENS, "reasoning": {"effort": "none"},
        # Teacher material: only providers with zero retention.
        "provider": {"zdr": True, "data_collection": "deny"},
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": prompt},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(png).decode("ascii")}},
        ]}],
    }
    request = urllib.request.Request(
        URL, json.dumps(body).encode(), {"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.load(response)
    except urllib.error.HTTPError as error:
        raise ReadError(f"HTTP_{error.code}") from None
    except (OSError, ValueError):
        raise ReadError("NETWORK_ERROR") from None
    choice = next(iter(payload.get("choices") or []), None)
    if not isinstance(choice, dict):
        # OpenRouter may report a provider failure inside a 200 response.
        raise ReadError("PROVIDER_ERROR")
    if choice.get("finish_reason") == "length":
        raise ReadError("TRUNCATED")
    return (choice.get("message") or {}).get("content") or ""


def read_image(
    png: bytes, key: str, deadline: float, *, prompt: str = PROMPT, tidy: Callable[[str], str] = clean,
) -> str:
    """One reading, retried only for failures that another call can fix."""
    for attempt in range(1, ATTEMPTS + 1):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ReadError("DEADLINE")
        try:
            text = tidy(_request(png, key, min(REQUEST_TIMEOUT_SECONDS, remaining), prompt))
            if not text:
                raise ReadError("EMPTY_TEXT")
            return text
        except ReadError as error:
            permanent = error.reason in ("TRUNCATED", "HTTP_400", "HTTP_401", "HTTP_402", "HTTP_403", "HTTP_404")
            if permanent or attempt == ATTEMPTS:
                raise
            time.sleep(max(0.0, min(attempt, deadline - time.monotonic())))
    raise AssertionError


def _identity(text: str) -> str | None:
    try:
        return canonical(text)
    except LatexError:
        return None


def decide(texts: list[str]) -> tuple[str, str | None]:
    """Text to keep and why it needs review (None when two readings agree and nothing was unreadable)."""
    identities = [_identity(text) for text in texts]
    agreed = next((name for name, count in Counter(identities).most_common() if name is not None and count > 1), None)
    if agreed is None:
        valid = next((text for text, name in zip(texts, identities) if name is not None), None)
        if valid is None:
            return texts[0], "INVALID_LATEX"
        return valid, "DIVERGENT" if len(texts) > 1 else "SINGLE_READING"
    text = texts[identities.index(agreed)]
    if "[?]" in text:
        return text, "ILLEGIBLE_SYMBOL"
    # A smudged "=" was read as "≠" by the majority: a relation changes the meaning, so a vote is not enough.
    relations = {"".join(char for char in name if char in _RELATIONS) for name in identities if name is not None}
    return text, "RELATION_SIGN" if len(relations) > 1 else None


def read_formulas(
    input_path: Path, records: list[dict[str, Any]], *,
    read: Callable[[bytes, str, float], str] = read_image, budget_seconds: float = BUDGET_SECONDS,
) -> list[dict[str, Any]]:
    """One result per record, in the same order. A formula without any reading comes back UNREAD, never dropped."""
    from pypdfium2 import PdfDocument

    from formula_batch import CropError, crop_formula

    if not records:
        return []
    key = api_key()
    deadline = time.monotonic() + budget_seconds
    pdf_lock = threading.Lock()  # PDFium is not thread safe.
    pdf = PdfDocument(str(input_path))

    def crop(record: dict[str, Any], scale: float) -> bytes:
        try:
            with pdf_lock:
                image = crop_formula(pdf, record, scale=scale)
        except CropError as error:
            raise ReadError(error.reason) from None
        except Exception:
            raise ReadError("RENDER_ERROR") from None
        output = io.BytesIO()
        image.save(output, "PNG")
        return output.getvalue()

    def one(record: dict[str, Any]) -> dict[str, Any]:
        started = time.monotonic()
        image, texts, failures = None, [], []
        for position, scale in enumerate(SCALES):
            if position == 2 and len(texts) == 2 and decide(texts)[1] != "DIVERGENT" and _identity(texts[0]) is not None:
                break  # Two equal readings; the third only settles a difference or replaces a failed one.
            try:
                png = crop(record, scale)
                if image is None:
                    image = png
                texts.append(read(png, key, deadline))
            except ReadError as error:
                failures.append(error.reason)
        text, review = decide(texts) if texts else (None, None)
        return {
            "record": record, "image": image, "text": text, "status": "READ" if texts else "UNREAD",
            "reason": None if texts else failures[0], "reviewReason": review, "readings": texts, "failures": failures,
            "durationMs": round((time.monotonic() - started) * 1000),
        }

    try:
        with ThreadPoolExecutor(max_workers=min(WORKERS, len(records))) as pool:
            return list(pool.map(one, records))
    finally:
        pdf.close()


def write_evidence(output_dir: Path, results: list[dict[str, Any]]) -> dict[str, Any]:
    """Save the original crop of every formula and return the manifest entry that points to it."""
    items = []
    for result in results:
        record, path = result["record"], None
        if result["image"] is not None:
            path = f"formulas/{record['formulaId']}.png"
            target = output_dir / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(result["image"])
        items.append({
            **{name: record[name] for name in ("formulaId", "pageNumber", "externalIndex", "bbox", "coordOrigin")},
            "imagePath": path, "status": result["status"], "reason": result["reason"], "reviewReason": result["reviewReason"],
            "failures": result["failures"], "durationMs": result["durationMs"],
            # Kept only when a person has to choose between them.
            "candidates": result["readings"] if result["reviewReason"] else [],
        })
    return {"schemaVersion": SCHEMA_VERSION, "model": MODEL, "items": items}
