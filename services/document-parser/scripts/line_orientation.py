"""Stop RapidOCR from turning upright text lines upside down.

Before reading a line, RapidOCR squeezes its whole crop into 192x48 px and asks a small classifier whether it is
upside down. Long book lines become unrecognizable at that size, and a wrong answer rotates a perfectly good line
by 180 degrees: the text comes out as noise. The classifier is still useful for vertical labels (chart axes), so
instead of disabling it, every line it wants to rotate is read both ways and the more confident reading wins.
"""
from __future__ import annotations

import logging
from typing import Any

_log = logging.getLogger(__name__)
_INSTALLED = "_verifies_line_orientation"


def install() -> None:
    """Patch RapidOCR once per process. Raises if the library no longer has the step being corrected."""
    from rapidocr import RapidOCR

    if getattr(RapidOCR, _INSTALLED, False):
        return
    classify = RapidOCR.cls_and_rotate

    def cls_and_rotate(self: Any, img: list[Any]) -> tuple[list[Any], Any]:
        rotated, result = classify(self, img)
        images = choose_orientation(
            img, rotated, result.cls_res, self.text_cls.cls_thresh, lambda lines: _scores(self, lines),
        )
        result.img_list = images
        return images, result

    RapidOCR.cls_and_rotate = cls_and_rotate
    setattr(RapidOCR, _INSTALLED, True)


def choose_orientation(originals: list[Any], rotated: list[Any], labels: Any, threshold: float, score: Any) -> list[Any]:
    """Keep the classifier's rotation only where it reads strictly better than the original line."""
    suspects = [
        index for index, (label, confidence) in enumerate(labels or [])
        if "180" in label and confidence > threshold
    ]
    images = list(rotated)
    if not suspects:
        return images
    upright = score([originals[index] for index in suspects])
    turned = score([rotated[index] for index in suspects])
    kept = 0
    for index, original_score, rotated_score in zip(suspects, upright, turned, strict=True):
        if original_score >= rotated_score:
            images[index] = originals[index]
            kept += 1
    _log.info("Orientação de linhas conferida: %d suspeitas, %d mantidas na posição original", len(suspects), kept)
    return images


def _scores(reader: Any, lines: list[Any]) -> list[float]:
    from rapidocr.main import RapidOCRError

    try:
        result = reader.recognize_txt(lines)
    except RapidOCRError:  # Nothing recognized in any of these lines.
        return [0.0] * len(lines)
    return [float(value) if text.strip() else 0.0 for text, value in zip(result.txts, result.scores, strict=True)]
