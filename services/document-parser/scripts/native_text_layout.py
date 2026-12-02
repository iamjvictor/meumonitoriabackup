"""Native-text fast path with layout ordering, formulas and figures.

For TEXT-classified PDFs the characters are already present; the heavy Docling
layout pipeline is the dominant cost even when its OCR would never run. This
module rebuilds the consumer contract (docling-layout-v1 layout, Markdown and a
document export) directly from positioned native text using pdfminer's layout
analysis:

* Reading order is derived from positions, not from the raw content stream,
  so two-column pages read left column then right column, top to bottom.
* Formulas typeset in the Adobe Symbol font (often inside pdfminer LTFigure
  containers) are extracted character by character in positional order and
  mapped to Unicode via symbol_font_map; nothing is dropped or skipped.
* Embedded images (LTImage) become PICTURE elements with their bounding box,
  preserving the presence and position of figures without guessing content.

It never guesses content: characters with no published mapping stay in the
text unchanged and are counted as `unmapped_glyphs`. A page whose native text
is too sparse (for example a header on an otherwise scanned page) makes the
whole interval ineligible: the caller keeps the Docling/OCR fallback. No
document content is logged; only counts and timings.
"""
from __future__ import annotations

import unicodedata
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "docling-layout-v1"
# Same spirit as the HTTP analyzer thresholds: a page below this many native
# characters is not readable text for the fast path.
MIN_NATIVE_CHARS_PER_PAGE = 80

try:  # pragma: no cover - exercised as a flat script inside the job image
    from symbol_font_map import map_private_char
except ImportError:  # pragma: no cover
    from .symbol_font_map import map_private_char  # type: ignore[no-redef]

_LINE_TOLERANCE = 2.0


class _Accounting:
    __slots__ = ("mapped_glyphs", "unmapped_glyphs", "figure_chars", "picture_count", "raw_chars", "normalized_chars")

    def __init__(self) -> None:
        self.mapped_glyphs = 0
        self.unmapped_glyphs = 0
        self.figure_chars = 0
        self.picture_count = 0
        self.raw_chars = 0
        self.normalized_chars = 0

    def normalize_nfkc(self, text: str) -> str:
        """Expand typographic ligatures and compatibility forms (NFKC).

        NFKC never deletes content: ligatures such as U+FB01 grow to "fi",
        combining sequences compose to single accented characters. Both char
        counts are kept so the caller can prove no character was lost — the
        normalized text must account for every raw character (composed or
        expanded), which the counts expose honestly instead of guessing.
        """
        self.raw_chars += len(text)
        normalized = unicodedata.normalize("NFKC", text)
        self.normalized_chars += len(normalized)
        return normalized


def _iter_chars(obj: Any):
    """Yield every LTChar below obj, descending into figures and containers."""
    from pdfminer.layout import LTChar, LTFigure, LTTextContainer

    for item in obj:
        if isinstance(item, (LTFigure, LTTextContainer)):
            yield from _iter_chars(item)
        elif isinstance(item, LTChar):
            yield item


def _map_char(char: Any, accounting: _Accounting) -> str:
    text = char.get_text()
    if len(text) == 1 and 0xE000 <= ord(text) <= 0xF8FF:
        mapped = map_private_char(char.fontname, text)
        if mapped is not None:
            accounting.mapped_glyphs += 1
            return mapped
        accounting.unmapped_glyphs += 1
    return text


def _container_text(container: Any, accounting: _Accounting) -> str:
    return "".join(_map_char(c, accounting) for c in _iter_chars(container))


def _figure_text(figure: Any, accounting: _Accounting) -> str:
    """Extract formula text from an LTFigure in positional reading order."""
    chars = list(_iter_chars(figure))
    if not chars:
        return ""
    lines: dict[int, list[Any]] = {}
    for c in chars:
        lines.setdefault(round(c.y0 / _LINE_TOLERANCE), []).append(c)
    parts: list[str] = []
    for key in sorted(lines, reverse=True):
        line = sorted(lines[key], key=lambda c: c.x0)
        parts.append("".join(_map_char(c, accounting) for c in line))
    text = "".join(parts)
    accounting.figure_chars += len(text)
    return text


def _is_two_column(chars: list[Any], page_width: float) -> bool:
    """Detect a two-column body by bimodal char x-centers with a central gap."""
    if len(chars) < 200:
        return False
    left = right = middle = 0
    for box in chars[:: max(1, len(chars) // 600)]:
        center = (box.x0 + box.x1) / 2.0
        if center < page_width * 0.45:
            left += 1
        elif center > page_width * 0.55:
            right += 1
        else:
            middle += 1
    total = left + right + middle
    return total >= 100 and left / total > 0.3 and right / total > 0.3 and middle / total < 0.12


def _order_boxes(boxes: list[dict[str, Any]], chars: list[Any], page_width: float) -> list[dict[str, Any]]:
    """Column-aware reading order: left column, then right, each top to bottom."""
    if _is_two_column(chars, page_width):
        midline = page_width / 2.0
        left = [b for b in boxes if (b["x0"] + b["x1"]) / 2.0 <= midline]
        right = [b for b in boxes if (b["x0"] + b["x1"]) / 2.0 > midline]
        return sorted(left, key=lambda b: (-b["y1"], b["x0"])) + sorted(right, key=lambda b: (-b["y1"], b["x0"]))
    return sorted(boxes, key=lambda b: (-b["y1"], b["x0"]))


def build_native_layout(input_path: Path, start: int, end: int) -> dict[str, Any]:
    """Return layout, markdown, document export and accounting for the interval.

    Raises ValueError when any page in the interval is not readable native
    text, so the caller keeps the Docling/OCR fallback for those documents.
    """
    from pdfminer.high_level import extract_pages
    from pdfminer.layout import LAParams, LTFigure, LTImage, LTTextContainer

    accounting = _Accounting()
    pages: list[dict[str, Any]] = []
    markdown_parts: list[str] = []
    texts: list[dict[str, Any]] = []
    pictures: list[dict[str, Any]] = []
    page_sizes: dict[str, Any] = {}
    per_page: dict[int, int] = {}
    external_index = 0

    for number, page in enumerate(extract_pages(str(input_path), laparams=LAParams()), start=1):
        if number < start:
            continue
        if number > end:
            break
        width, height = float(page.width), float(page.height)
        page_sizes[str(number)] = {"size": {"width": width, "height": height}, "page_no": number}

        boxes: list[dict[str, Any]] = []
        page_chars: list[Any] = []
        page_has_picture = False
        for item in page:
            if isinstance(item, LTTextContainer):
                page_chars.extend(_iter_chars(item))
                text = _container_text(item, accounting)
                if text.strip():
                    boxes.append({"kind": "TEXT", "text": text, "x0": item.x0, "x1": item.x1, "y0": item.y0, "y1": item.y1})
            elif isinstance(item, LTFigure):
                page_chars.extend(_iter_chars(item))
                text = _figure_text(item, accounting)
                if text.strip():
                    boxes.append({"kind": "TEXT", "text": text, "x0": item.x0, "x1": item.x1, "y0": item.y0, "y1": item.y1})
            elif isinstance(item, LTImage):
                page_has_picture = True
                boxes.append({"kind": "PICTURE", "text": "", "x0": item.x0, "x1": item.x1, "y0": item.y0, "y1": item.y1})

        native_text_chars = sum(len(b["text"]) for b in boxes if b["kind"] == "TEXT")
        if native_text_chars < MIN_NATIVE_CHARS_PER_PAGE and not page_has_picture:
            raise ValueError(f"page {number} below native text threshold")

        elements: list[dict[str, Any]] = []
        for index, box in enumerate(_order_boxes(boxes, page_chars, width), start=external_index):
            bbox = [round(box["x0"], 2), round(box["y0"], 2), round(box["x1"], 2), round(box["y1"], 2)]
            if box["kind"] == "PICTURE":
                accounting.picture_count += 1
                pictures.append({
                    "self_ref": f"#/pictures/{len(pictures)}",
                    "parent": None, "children": [], "label": "picture",
                    "prov": [{"page_no": number, "bbox": {"l": bbox[0], "t": bbox[3], "r": bbox[2], "b": bbox[1], "coord_origin": "BOTTOMLEFT"}}],
                })
                elements.append({"externalIndex": index, "level": None, "type": "PICTURE", "text": "", "bbox": bbox})
                continue
            text = accounting.normalize_nfkc(box["text"])
            elements.append({"externalIndex": index, "level": None, "type": "TEXT", "text": text, "bbox": bbox})
            texts.append({
                "self_ref": f"#/texts/{len(texts)}",
                "parent": None, "children": [], "label": "text",
                "prov": [{"page_no": number, "bbox": {"l": bbox[0], "t": bbox[3], "r": bbox[2], "b": bbox[1], "coord_origin": "BOTTOMLEFT"}}],
                "text": text,
            })
            markdown_parts.append(text)

        external_index += len(elements)
        pages.append({"pageNumber": number, "elements": elements})
        per_page[number] = native_text_chars

    layout = {"schemaVersion": SCHEMA_VERSION, "pages": pages, "warnings": []}
    markdown = "\n\n".join(part for part in markdown_parts if part.strip())
    document_export = {
        "schema_name": "DoclingDocument",
        "version": "1.0.0",
        "name": "native-text",
        "origin": {"mimetype": "application/pdf", "binary_hash": 0, "filename": input_path.name},
        "texts": texts,
        "tables": [],
        "pictures": pictures,
        "pages": page_sizes,
    }
    return {
        "layout": layout,
        "markdown": markdown,
        "document": document_export,
        "per_page": per_page,
        "mapped_glyphs": accounting.mapped_glyphs,
        "unmapped_glyphs": accounting.unmapped_glyphs,
        "picture_count": accounting.picture_count,
        "nfkc_raw_chars": accounting.raw_chars,
        "nfkc_normalized_chars": accounting.normalized_chars,
    }
