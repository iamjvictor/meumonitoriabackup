"""Keep the printed number of list items ("6.11", "a)") in their text.

Docling stores it apart from the text, and the knowledge base is built from the text only: without this, book
exercises are published without the number students use to ask for them.
"""
from __future__ import annotations

from typing import Any


def restore(document: Any) -> int:
    """Move the number back to the start of the text, so every export of the document agrees. Returns how many."""
    restored = 0
    for item in getattr(document, "texts", None) or []:
        marker = getattr(item, "marker", None)
        if not getattr(item, "enumerated", False) or not isinstance(marker, str) or not marker.strip():
            continue
        item.text = f"{marker.strip()} {item.text}".strip()
        item.marker = ""
        restored += 1
    return restored
