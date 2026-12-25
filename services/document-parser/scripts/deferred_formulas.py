"""Record the formulas a text-only batch left unread, so a later stage can read just their crops.

Every formula without text gets a stable identity and a visible marker. Nothing is dropped:
the layout keeps the element with empty text, which still blocks publication until it is read.
"""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import re
from typing import Any, Iterator

SCHEMA_VERSION = "deferred-formulas-v1"
_SENTINEL = re.compile(r"\${1,2}deferred-formula:(f-[0-9a-f]{32}(?:-\d+)?)\${1,2}")


def _region(content_hash: str, page: int, bbox: Any) -> tuple[list[float] | None, str | None, str]:
    values = [getattr(bbox, name, None) for name in ("l", "t", "r", "b")] if bbox is not None else []
    coordinates = [round(float(value), 3) for value in values] if values and None not in values else None
    origin = getattr(bbox, "coord_origin", None)
    origin = getattr(origin, "value", origin)
    origin = str(origin) if coordinates and origin is not None else None
    payload = json.dumps([content_hash.lower(), page, coordinates, origin], separators=(",", ":"))
    return coordinates, origin, hashlib.sha256(payload.encode()).hexdigest()


def collect(document: Any, content_hash: str) -> list[tuple[dict[str, Any], Any]]:
    """Unread formulas in reading order, each paired with its Docling item.

    `externalIndex` is the same index used by layout.json, so both describe the same element.
    """
    found: list[tuple[dict[str, Any], Any]] = []
    order: dict[int, int] = {}
    repeated: dict[str, int] = {}
    for external_index, entry in enumerate(document.iterate_items()):
        item = entry[0] if isinstance(entry, tuple) else entry
        label = getattr(item, "label", None)
        if str(getattr(label, "value", label)).lower() != "formula":
            continue
        provenance = next(iter(getattr(item, "prov", None) or []), None)
        page = getattr(provenance, "page_no", None)
        if not isinstance(page, int) or page < 1:
            # Without a page there is nothing to crop, and losing it silently is not an option.
            raise ValueError(f"Fórmula {external_index} sem página de origem")
        order[page] = order.get(page, 0) + 1
        if (getattr(item, "text", None) or "").strip():
            continue
        bbox, origin, region_hash = _region(content_hash, page, getattr(provenance, "bbox", None))
        repeated[region_hash] = repeated.get(region_hash, 0) + 1
        suffix = f"-{repeated[region_hash]}" if repeated[region_hash] > 1 else ""
        found.append(({
            "formulaId": f"f-{region_hash[:32]}{suffix}",
            "pageNumber": page,
            "orderOnPage": order[page],
            "externalIndex": external_index,
            "bbox": bbox,
            "coordOrigin": origin,
            "regionHash": region_hash,
            "ocrText": getattr(item, "orig", None) or None,
        }, item))
    return found


@contextmanager
def _sentinels(formulas: list[tuple[dict[str, Any], Any]]) -> Iterator[None]:
    originals = [(item, item.text) for _, item in formulas]
    try:
        for record, item in formulas:
            item.text = f"deferred-formula:{record['formulaId']}"
        yield
    finally:
        for item, text in originals:
            item.text = text


def export_markdown(document: Any, formulas: list[tuple[dict[str, Any], Any]]) -> str:
    """Docling markdown with one identified marker per unread formula, at its exact position."""
    with _sentinels(formulas):
        markdown = document.export_to_markdown()
    return _SENTINEL.sub(r"<!-- formula-deferred:\1 -->", markdown)


def mark_layout(layout: dict[str, Any], formulas: list[tuple[dict[str, Any], Any]]) -> None:
    identities = {record["externalIndex"]: record["formulaId"] for record, _ in formulas}
    for page in layout["pages"]:
        for element in page["elements"]:
            identity = identities.pop(element["externalIndex"], None)
            if identity is not None:
                element["formulaId"] = identity
    if identities:
        raise ValueError("Fórmula adiada sem elemento correspondente no layout")


def manifest_entry(formulas: list[tuple[dict[str, Any], Any]]) -> dict[str, Any]:
    return {"schemaVersion": SCHEMA_VERSION, "items": [record for record, _ in formulas]}
