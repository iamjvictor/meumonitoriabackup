"""Make the OCR read every line of the page exactly once.

Repeated lines: Docling groups the page into connected shapes and sends the rectangle around each shape to the OCR. Rectangles
around L-shaped groups may overlap: lines in the shared area are read twice, sometimes cut at the border, and the
sentence shows up repeated in the text. Overlapping rectangles are merged before anything is read.

Lost lines: RapidOCR discards detected lines below a confidence limit, and book lines with a subscript (taller, and
touching the next line) fall below its default. The limit is lowered; what is not text is still discarded later,
when the line cannot be read.
"""
from __future__ import annotations

from typing import Any

_INSTALLED = "_reads_each_line_once"
LINE_CONFIDENCE = 0.3  # RapidOCR's default is 0.5.


def install() -> None:
    """Patch Docling and RapidOCR once per process. Raises if a library no longer has the step being corrected."""
    from docling.models.base_ocr_model import BaseOcrModel
    from rapidocr import RapidOCR

    if getattr(BaseOcrModel, _INSTALLED, False):
        return
    find_regions = BaseOcrModel.get_ocr_rects

    def get_ocr_rects(self: Any, page: Any) -> list[Any]:
        return merge_overlapping(find_regions(self, page))

    BaseOcrModel.get_ocr_rects = get_ocr_rects
    read = RapidOCR.__call__

    def read_faint_lines(self: Any, *args: Any, **options: Any) -> Any:
        return read(self, *args, **{"box_thresh": LINE_CONFIDENCE, **options})

    RapidOCR.__call__ = read_faint_lines
    setattr(BaseOcrModel, _INSTALLED, True)


def merge_overlapping(regions: list[Any]) -> list[Any]:
    """Join overlapping rectangles until all are apart. Keeps the order of the first rectangle of each group."""
    merged: list[Any] = []
    for region in regions:
        position = None
        # A grown rectangle may reach others that were apart from it before.
        while (hit := next((index for index, other in enumerate(merged) if _overlap(region, other)), None)) is not None:
            other = merged.pop(hit)
            position = hit if position is None else min(position, hit)
            region = region.model_copy(update={
                "l": min(region.l, other.l), "t": min(region.t, other.t),
                "r": max(region.r, other.r), "b": max(region.b, other.b),
            })
        merged.insert(len(merged) if position is None else position, region)
    return merged


def _overlap(first: Any, second: Any) -> bool:
    # OCR regions always come from Docling with a top-left origin.
    return first.l < second.r and second.l < first.r and first.t < second.b and second.t < first.b
