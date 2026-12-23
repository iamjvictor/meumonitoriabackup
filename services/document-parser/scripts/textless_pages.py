"""Settle pages where the first conversion recognized no text at all.

Each one ends in exactly one state: proven blank, text recovered by a single
full-page OCR pass, picture without recognized text (kept and reported), or a
real failure. Nothing is ever promoted to success without saying so.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import gc
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable

from ocr_confidence import render_docling_table_text
from page_evidence import BLANK, CONTENT, inspect_pages

BLANK_PAGE = "BLANK"
RECOVERED = "RECOVERED"
NOT_RECOGNIZED = "NOT_RECOGNIZED"
FAILED_PAGE = "FAILED"
# Loose characters on a photo ("O", "O", "O") are OCR noise: page text needs one item with at least this many.
MIN_RECOGNIZED_ALPHANUMERICS = 3
# Same limit used to keep a full page image: with this much native text, an empty layout is a lost page.
NATIVE_TEXT_PAGE_CHARACTERS = 80


@dataclass
class TextlessPages:
    states: dict[int, str] = field(default_factory=dict)
    details: dict[int, str] = field(default_factory=dict)
    replaced_pages: dict[int, Any] = field(default_factory=dict)
    full_page_ocr: set[int] = field(default_factory=set)


def _item_pages(item: Any) -> list[int]:
    return [page for page in (getattr(prov, "page_no", None) for prov in getattr(item, "prov", None) or []) if isinstance(page, int)]


def _items(document: Any) -> list[Any]:
    return [entry[0] if isinstance(entry, tuple) else entry for entry in document.iterate_items()]


def _recognized_text(item: Any) -> str:
    text = getattr(item, "text", None)
    return (text if isinstance(text, str) else render_docling_table_text(item) or "").strip()


def _alphanumerics(text: str) -> int:
    return sum(character.isalnum() for character in text)


def recognized_characters(document: Any) -> dict[int, int]:
    """Letters and digits of the longest text of each page, including tables (their text lives in the cells)."""
    counts: dict[int, int] = {}
    for item in _items(document):
        pages = _item_pages(item)
        text = _recognized_text(item) if pages else ""
        if text:
            # Symbols alone still count as something read, so the page can never be called blank.
            counts[pages[0]] = max(counts.get(pages[0], 0), 1, _alphanumerics(text))
    return counts


def resolve_textless_pages(
    input_path: Path,
    document: Any,
    page_numbers: range,
    native_counts: dict[int, int | None],
    *,
    ocr_enabled: bool,
    full_page_converter: Callable[[], Any],
) -> TextlessPages:
    result = TextlessPages()
    recognized = recognized_characters(document)
    # Native text is exact, however short; a stray character read by OCR on a picture is not page text.
    candidates = [
        number for number in page_numbers
        if recognized.get(number, 0) < (1 if native_counts.get(number) else MIN_RECOGNIZED_ALPHANUMERICS)
    ]
    if not candidates:
        return result
    by_page: dict[int, list[Any]] = {}
    for item in _items(document):
        pages = _item_pages(item)
        if pages:
            by_page.setdefault(pages[0], []).append(item)

    retry = []
    blank_items = []
    for number, evidence in inspect_pages(input_path, candidates).items():
        items = by_page.get(number, [])
        spans_other_page = any(set(_item_pages(item)) != {number} for item in items)
        native = native_counts.get(number)
        if evidence.state == BLANK and native == 0 and not recognized.get(number) and not spans_other_page:
            result.states[number], result.details[number] = BLANK_PAGE, evidence.detail
            blank_items.extend(items)
        elif native is None or (evidence.state not in (BLANK, CONTENT) and not recognized.get(number)):
            result.states[number], result.details[number] = FAILED_PAGE, f"Página sem texto reconhecido e sem comprovação: {evidence.detail}."
        elif not items and native >= NATIVE_TEXT_PAGE_CHARACTERS:
            result.states[number], result.details[number] = FAILED_PAGE, "O texto nativo da página não apareceu na conversão."
        elif ocr_enabled:
            retry.append(number)
        elif items and native > 0:
            result.states[number] = NOT_RECOGNIZED
        else:
            result.states[number], result.details[number] = FAILED_PAGE, "Página sem texto nativo e com OCR desligado no perfil."

    if blank_items:
        # Layout models may call an empty scan a picture; a proven blank page carries no items.
        document.delete_items(node_items=blank_items)
    if retry:
        converter = full_page_converter()
        for number in retry:
            _retry_page(converter, input_path, document, number, result, [item for item in by_page.get(number, []) if _recognized_text(item)])
        del converter
        gc.collect()
    return result


def _retry_page(converter: Any, input_path: Path, document: Any, number: int, result: TextlessPages, replaced: list[Any]) -> None:
    conversion = converter.convert(input_path, raises_on_error=False, page_range=(number, number))
    status = getattr(getattr(conversion, "status", None), "value", getattr(conversion, "status", None))
    errors = [str(getattr(error, "error_message", error))[:1000] for error in getattr(conversion, "errors", None) or []]
    retried = getattr(conversion, "document", None)
    if status != "success" or errors or retried is None:
        result.states[number] = FAILED_PAGE
        result.details[number] = errors[0] if errors else "O OCR da página inteira falhou."
        return
    result.full_page_ocr.add(number)
    found = []
    # OCR lines inside a picture are its children and are skipped by the default traversal.
    for item, _level in retried.iterate_items(traverse_pictures=True):
        text = _recognized_text(item)
        if text and _item_pages(item)[:1] == [number]:
            found.append((text, item.prov[0]))
    if max((_alphanumerics(text) for text, _ in found), default=0) < MIN_RECOGNIZED_ALPHANUMERICS:
        result.states[number] = NOT_RECOGNIZED
        return
    _insert_in_page_order(document, number, found)
    if replaced:
        document.delete_items(node_items=replaced)
    result.states[number] = RECOVERED
    page = next((page for page in getattr(conversion, "pages", None) or [] if getattr(page, "page_no", None) == number), None)
    if page is not None:
        result.replaced_pages[number] = page


def _insert_in_page_order(document: Any, number: int, found: list[tuple[str, Any]]) -> None:
    from docling_core.types.doc import DocItemLabel, ProvenanceItem

    sibling, after = _insertion_point(document, number)
    for text, source in found:
        prov = ProvenanceItem(page_no=number, bbox=source.bbox, charspan=(0, len(text)))
        if sibling is None:
            sibling = document.add_text(label=DocItemLabel.TEXT, text=text, prov=prov)
        else:
            sibling = document.insert_text(sibling, DocItemLabel.TEXT, text, prov=prov, after=after)
        after = True


def _insertion_point(document: Any, number: int) -> tuple[Any | None, bool]:
    """Last top-level item up to this page, or the first one of a later page (insert before it)."""
    previous = None
    for item in _items(document):
        pages = _item_pages(item)
        if not pages:
            continue
        if pages[0] > number:
            return (previous, True) if previous is not None else (_top_level(document, item), False)
        previous = _top_level(document, item)
    return previous, True


def _top_level(document: Any, item: Any) -> Any:
    while item.parent is not None and item.parent.cref != document.body.self_ref:
        item = item.parent.resolve(document)
    return item


def merge_pages(result: Any, resolution: TextlessPages) -> Any:
    """ConversionResult pages with the ones re-read by full-page OCR swapped in (OCR confidence evidence)."""
    pages = [resolution.replaced_pages.get(getattr(page, "page_no", None), page) for page in getattr(result, "pages", None) or []]
    return SimpleNamespace(pages=pages)
