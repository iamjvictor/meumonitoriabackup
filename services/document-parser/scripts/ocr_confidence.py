"""Export final Docling OCR cells with verifiable page/item attribution.

This module deliberately uses only the standard library. It reads the public
ConversionResult/Page objects after conversion, before parsed pages are released.
"""
from __future__ import annotations

from collections import Counter
from hashlib import sha256
import importlib.metadata
import math
from typing import Any


SCHEMA_VERSION = "ocr-confidence-v1"
POLICY_REQUIRED = "required-v1"
DEFAULT_REVIEW_THRESHOLD = 0.85


def build_ocr_confidence(
    conversion_result: Any,
    document: Any,
    *,
    review_threshold: float = DEFAULT_REVIEW_THRESHOLD,
    engine: str = "rapidocr",
    ocr_enabled: bool = True,
) -> dict[str, Any]:
    """Build a deterministic sidecar from final post-merge textline cells.

    Text items must have unique geometric attribution and exact normalized text
    composition. Tables use the same recovered cell representation consumed by
    the materializer. Unknown evidence stays UNKNOWN; no score is invented.
    """
    if not _valid_confidence(review_threshold):
        raise ValueError("review_threshold precisa estar entre 0 e 1")

    pages = {int(page.page_no): page for page in getattr(conversion_result, "pages", []) or []}
    page_entries: dict[int, dict[str, Any]] = {}
    line_owners: dict[tuple[int, str], set[int]] = {}
    pending_items: list[dict[str, Any]] = []

    for external_index, entry in enumerate(document.iterate_items()):
        item = entry[0] if isinstance(entry, tuple) else entry
        provenance = next(iter(getattr(item, "prov", []) or []), None)
        page_number = _page_number(provenance)
        if page_number is None:
            continue
        page = pages.get(page_number)
        page_entry = page_entries.setdefault(page_number, _empty_page(page_number, page, ocr_enabled))
        item_type = _item_type(item)
        item_ref = getattr(item, "self_ref", None)
        text = _item_text(item, item_type)
        item_bbox, item_origin = _item_bbox(provenance)
        record: dict[str, Any] = {
            "externalIndex": external_index,
            "itemRef": item_ref if isinstance(item_ref, str) else None,
            "elementType": item_type,
            "textSha256": _text_hash(text),
            "bbox": item_bbox,
            "coordOrigin": item_origin,
            "source": "UNKNOWN",
            "lineRefs": [],
            "minConfidence": None,
            "confidenceStatus": "UNATTRIBUTABLE",
        }
        page_entry["items"].append(record)
        if text is None:
            # Pictures/groups carry no recognized text for which an OCR score
            # could be claimed. Tables are handled by _item_text above.
            record.update({"source": "NATIVE", "confidenceStatus": "NOT_APPLICABLE"})
            continue
        if not _normalized(text):
            # Empty final text cannot substantiate OCR content or its hash.
            continue
        pending_items.append({
            "record": record,
            "text": text,
            "type": item_type,
            "requiredTexts": _table_cell_texts(item) if item_type == "TABLE" else None,
            "pageNumber": page_number,
            "page": page,
            "bbox": _top_left_bbox(item_bbox, item_origin, _page_height(page)),
        })

    for page_number, page_entry in page_entries.items():
        page = pages.get(page_number)
        parsed_page = getattr(page, "parsed_page", None)
        cells = getattr(parsed_page, "textline_cells", None) if parsed_page is not None else None
        if cells is None:
            continue
        height = _page_height(page)
        for sequence, cell in enumerate(cells):
            raw_index = getattr(cell, "index", sequence)
            index = raw_index if isinstance(raw_index, int) and not isinstance(raw_index, bool) else sequence
            line_ref = f"p{page_number}:l{index}"
            text = getattr(cell, "text", "")
            text = text if isinstance(text, str) else ""
            confidence = getattr(cell, "confidence", None)
            bbox, origin = _cell_bbox(cell)
            line = {
                "lineRef": line_ref,
                "cellIndex": index,
                "text": text,
                "textSha256": _text_hash(text),
                "confidence": float(confidence) if _valid_confidence(confidence) else None,
                "fromOcr": getattr(cell, "from_ocr", False) is True,
                "bbox": bbox,
                "coordOrigin": origin,
            }
            page_entry["lines"].append(line)
            line_top_left = _top_left_bbox(bbox, origin, height)
            for pending in pending_items:
                if pending["pageNumber"] != page_number:
                    continue
                item_box = pending["bbox"]
                if not _contains(item_box, line_top_left):
                    continue
                candidates = pending.setdefault("candidates", [])
                candidates.append((line, text))
                line_owners.setdefault((page_number, line_ref), set()).add(pending["record"]["externalIndex"])

    for pending in pending_items:
        record = pending["record"]
        candidates = pending.get("candidates", [])
        if not candidates:
            continue
        own_refs = {line["lineRef"] for line, _ in candidates}
        if any(len(line_owners[(pending["pageNumber"], ref)]) != 1 for ref in own_refs):
            continue
        if any(line["bbox"] is None or line["coordOrigin"] is None for line, _ in candidates):
            continue
        if pending["type"] == "TABLE":
            # Every recovered table cell must correspond to a distinct OCR line;
            # substring matching could silently swap repeated cells.
            required = Counter(_normalized(text) for text in pending["requiredTexts"] if _normalized(text))
            actual = Counter(_normalized(cell_text) for _, cell_text in candidates if _normalized(cell_text))
            if not required or actual != required:
                continue
        else:
            composed = _normalized(" ".join(cell_text for _, cell_text in candidates))
            if composed != _normalized(pending["text"]):
                continue
        ocr_lines = [line for line, _ in candidates if line["fromOcr"]]
        native_lines = [line for line, _ in candidates if not line["fromOcr"]]
        if ocr_lines and any(line["confidence"] is None for line in ocr_lines):
            continue
        record["lineRefs"] = [line["lineRef"] for line, _ in candidates]
        if ocr_lines:
            minimum = min(line["confidence"] for line in ocr_lines)
            record.update({
                "source": "MIXED" if native_lines else "OCR",
                "minConfidence": minimum,
                "confidenceStatus": "BELOW_THRESHOLD" if minimum < review_threshold else "OK",
            })
        else:
            record.update({"source": "NATIVE", "confidenceStatus": "NOT_APPLICABLE"})

    for page_entry in page_entries.values():
        has_ocr_cells = any(line["fromOcr"] for line in page_entry["lines"])
        has_native_cells = any(not line["fromOcr"] for line in page_entry["lines"])
        page_entry["ocrAttempted"] = has_ocr_cells or (ocr_enabled and not has_native_cells)
        attributed = {ref for item in page_entry["items"] for ref in item["lineRefs"]}
        page_entry["unattributedLineRefs"] = [line["lineRef"] for line in page_entry["lines"] if line["lineRef"] not in attributed]

    return {
        "schemaVersion": SCHEMA_VERSION,
        "engine": engine,
        "engineVersion": _package_version("rapidocr"),
        "doclingVersion": _package_version("docling"),
        "scoreSemantics": "recognition-line-score",
        "reviewThreshold": float(review_threshold),
        "pages": [page_entries[number] for number in sorted(page_entries)],
    }


def _empty_page(page_number: int, page: Any, ocr_enabled: bool) -> dict[str, Any]:
    size = getattr(page, "size", None)
    return {
        "pageNumber": page_number,
        "ocrAttempted": ocr_enabled,
        "width": _finite_number(getattr(size, "width", None)),
        "height": _finite_number(getattr(size, "height", None)),
        "lines": [],
        "items": [],
        "unattributedLineRefs": [],
    }


def _item_text(item: Any, item_type: str) -> str | None:
    text = getattr(item, "text", None)
    if isinstance(text, str):
        return text
    if item_type == "TABLE":
        return _render_table_text(item)
    return None


def _table_grid(item: Any) -> tuple[list[list[str]], int] | None:
    data = getattr(item, "data", None)
    rows = getattr(data, "num_rows", None)
    cols = getattr(data, "num_cols", None)
    cells = getattr(data, "table_cells", None)
    if type(rows) is not int or type(cols) is not int or rows < 1 or cols < 1 or rows > 200 or cols > 100 or not cells:
        return None
    grid = [["" for _ in range(cols)] for _ in range(rows)]
    header_row_end = 0
    any_content = False
    for cell in cells:
        row = getattr(cell, "start_row_offset_idx", None)
        col = getattr(cell, "start_col_offset_idx", None)
        if type(row) is not int or type(col) is not int or row < 0 or col < 0 or row >= rows or col >= cols:
            continue
        row_span = getattr(cell, "row_span", None)
        end_row = getattr(cell, "end_row_offset_idx", None)
        if row_span is None and type(end_row) is int:
            row_span = end_row - row
        if type(row_span) is not int or row_span < 1:
            row_span = 1
        if getattr(cell, "column_header", False) is True and row == 0:
            header_row_end = max(header_row_end, row + row_span)
        if grid[row][col]:
            continue
        text = getattr(cell, "text", "")
        text = text.strip() if isinstance(text, str) else ""
        if text:
            any_content = True
        grid[row][col] = text
    return (grid, header_row_end) if any_content else None


def _render_table_text(item: Any) -> str | None:
    """Match knowledge-content-recovery.service.ts table materialization."""
    table = _table_grid(item)
    if table is None:
        return None
    grid, header_row_end = table
    rendered = ["| " + " | ".join(row) + " |" for row in grid]
    if header_row_end > 0:
        rendered.insert(header_row_end, "|" + " |".join([" ---"] * len(grid[0])) + " |")
    return "\n".join(rendered)


def render_docling_table_text(item: Any) -> str | None:
    """Public seam for the shared Python/TypeScript golden fixture."""
    return _render_table_text(item)


def _table_cell_texts(item: Any) -> list[str]:
    table = _table_grid(item)
    return [text for row in table[0] for text in row if text] if table is not None else []


def _item_bbox(provenance: Any) -> tuple[list[float] | None, str | None]:
    bbox = getattr(provenance, "bbox", None)
    return _bbox_values(bbox)


def _cell_bbox(cell: Any) -> tuple[list[float] | None, str | None]:
    rect = getattr(cell, "rect", None)
    converter = getattr(rect, "to_bounding_box", None)
    bbox = converter() if callable(converter) else rect
    return _bbox_values(bbox)


def _bbox_values(bbox: Any) -> tuple[list[float] | None, str | None]:
    if bbox is None:
        return None, None
    origin = getattr(bbox, "coord_origin", None)
    origin = getattr(origin, "value", origin)
    origin = origin.upper() if isinstance(origin, str) else None
    if isinstance(bbox, (list, tuple)) and len(bbox) == 4:
        values = list(bbox)
    elif isinstance(bbox, dict):
        values = [bbox.get(key) for key in ("l", "t", "r", "b")]
        raw_origin = bbox.get("coord_origin")
        origin = str(raw_origin).upper() if origin is None and raw_origin is not None else origin
    else:
        values = [getattr(bbox, key, None) for key in ("l", "t", "r", "b")]
    if not all(_finite_number(value) is not None for value in values):
        return None, origin
    return [float(value) for value in values], origin


def _top_left_bbox(bbox: list[float] | None, origin: str | None, page_height: float | None) -> list[float] | None:
    if bbox is None or origin not in {"TOPLEFT", "BOTTOMLEFT"}:
        return None
    if origin == "TOPLEFT":
        return bbox
    if page_height is None:
        return None
    left, top, right, bottom = bbox
    return [left, page_height - top, right, page_height - bottom]


def _contains(container: list[float] | None, line: list[float] | None) -> bool:
    if container is None or line is None:
        return False
    # Sub-point tolerance only absorbs serialization round-off; text composition
    # and single-owner checks still have to succeed.
    epsilon = 0.75
    return (container[0] - epsilon <= line[0] and container[1] - epsilon <= line[1]
            and container[2] + epsilon >= line[2] and container[3] + epsilon >= line[3])


def _page_number(provenance: Any) -> int | None:
    value = getattr(provenance, "page_no", None)
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 1 else None


def _page_height(page: Any) -> float | None:
    return _finite_number(getattr(getattr(page, "size", None), "height", None))


def _item_type(item: Any) -> str:
    label = getattr(item, "label", None)
    value = getattr(label, "value", label)
    if value is None:
        value = type(item).__name__
    return str(value).split(".")[-1].upper()


def _normalized(value: str) -> str:
    return " ".join(value.split())


def _text_hash(value: str | None) -> str | None:
    return sha256(value.encode("utf-8")).hexdigest() if isinstance(value, str) else None


def _valid_confidence(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and 0 <= value <= 1


def _finite_number(value: Any) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) else None


def _package_version(distribution: str) -> str | None:
    try:
        return importlib.metadata.version(distribution)
    except importlib.metadata.PackageNotFoundError:
        return None
