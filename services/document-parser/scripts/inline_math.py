"""Read again, with the vision model, the paragraphs that carry math inside the sentence.

The OCR drops small fractions, subscripts and arrows in running text ("is equal to ½kT" becomes "is equal to kT"),
which changes the content without any sign of error. The model reads the same region of the page and the OCR text
stays as the referee: a reading is accepted only when two readings agree on every number and operator and their words
match the OCR, or contain all of it (the OCR may also lose a line or mix two columns). Otherwise the OCR text is kept. No paragraph is ever lost or published empty because of this step.
"""
from __future__ import annotations

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from difflib import SequenceMatcher
import io
from pathlib import Path
import re
import threading
import time
from typing import Any, Callable
import unicodedata

from latex_compare import LatexError, canonical
from remote_formulas import MODEL, WORKERS, ReadError, api_key, read_image

SCHEMA_VERSION = "inline-math-v1"
LABELS = {"text", "list_item", "caption", "footnote", "section_header", "paragraph"}
# Shorter pieces are labels inside figures: too little text for the OCR to referee.
MIN_CHARACTERS = 25
WORD_AGREEMENT = 0.93
# With fewer words, containing them all proves nothing.
MIN_WORDS = 10
SCALES = (1.8, 2.4, 1.5)
# Points around the paragraph: enough for a subscript, too little for the next line.
MARGIN = 2.0
BUDGET_SECONDS = 240.0
PROMPT = (
    "Transcribe the text in this image exactly as printed, in its original language, as one single paragraph. Do not correct, "
    "complete, translate, summarize or explain anything, even if it looks wrong. Write every mathematical or chemical expression, "
    "including short ones inside a sentence such as fractions, symbols with subscripts or superscripts, units with exponents and "
    "reactions, as LaTeX between single dollar signs. Join words hyphenated at line breaks. Ignore lines cut by the image borders. "
    "If a symbol is unreadable write [?]. Return only the transcription, without Markdown."
)
_MATH = re.compile(
    r"[=×÷√±≈≤≥∆Δ∑Σ→⇌↓¿°℃·]|\bmol\b|[A-Z][a-z]?[0-9₀-₉]|\((?:g|s|l|aq)\)|\d\s?[/^]\s?\d|\b(?:kT|RT|PV|kJ)\b"
    # A loose symbol in the middle of a sentence ("between Cp and Cv", "at temperature T").
    r"|(?<![.!?:)\]—] )(?<!^)(?<![\w.'’-])(?:[B-DF-HJ-NP-Z]|[B-DF-HJ-NP-TV-Z][a-z])(?![\w.'’-])"
)


def candidates(document: Any) -> list[Any]:
    found = []
    for item in getattr(document, "texts", None) or []:
        label = getattr(item, "label", None)
        text = getattr(item, "text", None)
        if (getattr(label, "value", label) in LABELS and isinstance(text, str) and len(text.strip()) >= MIN_CHARACTERS
                and _MATH.search(text) and getattr(item, "prov", None)):
            found.append(item)
    return found


def tidy(text: str) -> str:
    """Remove only the wrappers the model adds; the transcription itself is never touched."""
    text = re.sub(r"^```\w*\s*|\s*```$", "", text.strip())
    text = re.sub(r"\\[()]", "$", text).replace("**", "").replace("$$", "$")
    text = re.sub(r"\s+", " ", text).strip()
    # The model is told to join hyphenated words, but sometimes keeps the line break: "subs- tância".
    return re.sub(r"(?<=[^\W\d_])- (?=[a-zà-ÿ])", "", text)


def _plain(text: str) -> str:
    text = "".join(char for char in unicodedata.normalize("NFKD", text) if not unicodedata.combining(char))
    return re.sub(r"\\[a-zA-Z]+", " ", text).lower()


def _words(text: str) -> list[str]:
    """Only real words: symbols are precisely what the OCR gets wrong."""
    return re.findall(r"[a-z]{4,}", _plain(text))


def same_words(first: str, second: str, agreement: float = WORD_AGREEMENT) -> bool:
    first, second = "".join(_words(first)), "".join(_words(second))
    if not first or not second:
        return first == second
    return SequenceMatcher(None, first, second, autojunk=False).ratio() >= agreement


def contains_words(reading: str, ocr: str) -> bool:
    """Whether nothing the OCR read is missing from the reading, whatever the order."""
    expected = Counter(_words(ocr))
    missing = expected - Counter(_words(reading))
    return expected.total() >= MIN_WORDS and missing.total() <= expected.total() * (1 - WORD_AGREEMENT)


def facts(reading: str) -> str:
    """Every number, operator and fraction in order: what two readings must agree on."""
    text = canonical(unicodedata.normalize("NFKC", reading))
    return "".join(re.findall(r"frac|sqrt|\d|[=≈≠<>≤≥+\-→⇌×Δ/^_]", re.sub(r"(?<=\D)-(?=\D)", "", text)))


def problem(ocr: str, reading: str) -> str | None:
    if "[?]" in reading:
        return "ILLEGIBLE_SYMBOL"
    if len(re.findall(r"(?<!\\)\$", reading)) % 2:
        return "INVALID_LATEX"
    try:
        facts(reading)
    except LatexError:
        return "INVALID_LATEX"
    if same_words(ocr, reading):
        return None
    return "WORDS_ADDED" if contains_words(reading, ocr) else "WORDS_DIFFER"


def decide(ocr: str, readings: list[str]) -> tuple[str | None, str | None]:
    """The accepted reading, or why the OCR text stays."""
    problems = [problem(ocr, reading) for reading in readings]
    valid = [reading for reading, reason in zip(readings, problems) if reason is None]
    agreed = next((key for key, count in Counter(map(facts, valid)).most_common(1) if count > 1), None)
    if agreed is not None:
        return next(reading for reading in valid if facts(reading) == agreed), None
    # Words the OCR did not read need more proof: two readings with the same facts and practically the same words.
    longer = [reading for reading, reason in zip(readings, problems) if reason == "WORDS_ADDED"]
    for position, reading in enumerate(longer):
        if any(facts(reading) == facts(other) and same_words(reading, other, 0.99) for other in longer[position + 1:]):
            return reading, None
    return None, "DIVERGENT" if len(valid) > 1 else next((reason for reason in problems if reason), "SINGLE_READING")


def _join(parts: list[str]) -> str:
    """A paragraph may continue in another column or page, sometimes in the middle of a word."""
    text = parts[0]
    for part in parts[1:]:
        text = text[:-1] + part if re.search(r"[^\W\d_]-$", text) and part[:1].islower() else f"{text} {part}"
    return text


def read_paragraphs(
    input_path: Path, items: list[Any], *,
    read: Callable[[bytes, str, float], str] | None = None, budget_seconds: float = BUDGET_SECONDS,
) -> list[dict[str, Any]]:
    """One result per item, in the same order; `text` is None when the OCR text must be kept."""
    from pypdfium2 import PdfDocument

    from formula_batch import CropError, crop_formula

    if not items:
        return []
    if read is None:
        def read(png: bytes, key: str, deadline: float) -> str:
            return read_image(png, key, deadline, prompt=PROMPT, tidy=tidy)
    key = api_key()
    deadline = time.monotonic() + budget_seconds
    pdf_lock = threading.Lock()  # PDFium is not thread safe.
    pdf = PdfDocument(str(input_path))

    def transcribe(item: Any, scale: float) -> str:
        parts = []
        for provenance in item.prov:
            bbox = provenance.bbox
            region = {"pageNumber": provenance.page_no, "bbox": [bbox.l, bbox.t, bbox.r, bbox.b], "coordOrigin": bbox.coord_origin.value}
            try:
                with pdf_lock:
                    image = crop_formula(pdf, region, scale=scale, margin=MARGIN)
            except CropError as error:
                raise ReadError(error.reason) from None
            except Exception:
                raise ReadError("RENDER_ERROR") from None
            output = io.BytesIO()
            image.save(output, "PNG")
            parts.append(read(output.getvalue(), key, deadline))
        return _join(parts)

    def one(item: Any) -> dict[str, Any]:
        readings, failures = [], []
        text, reason = None, None
        for position, scale in enumerate(SCALES):
            if position == 2 and text is not None:
                break  # Two readings already agree; the third only settles a difference or replaces a bad one.
            try:
                readings.append(transcribe(item, scale))
            except ReadError as error:
                failures.append(error.reason)
            if readings:
                text, reason = decide(item.text, readings)
        return {"item": item, "text": text, "reason": None if text is not None else reason or failures[0], "readings": readings}

    try:
        with ThreadPoolExecutor(max_workers=min(WORKERS, len(items))) as pool:
            return list(pool.map(one, items))
    finally:
        pdf.close()


def apply(results: list[dict[str, Any]]) -> dict[str, Any]:
    """Replace the accepted paragraphs and return the summary for the manifest."""
    for result in results:
        if result["text"] is not None:
            result["item"].text = result["text"]
    kept = [result for result in results if result["text"] is None]
    return {
        "schemaVersion": SCHEMA_VERSION, "model": MODEL, "replaced": len(results) - len(kept),
        "kept": [{"itemRef": result["item"].self_ref, "pageNumber": result["item"].prov[0].page_no, "reason": result["reason"]} for result in kept],
    }
