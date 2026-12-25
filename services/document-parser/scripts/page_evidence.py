"""Prove, from the PDF itself, whether a page without recognized text is really blank.

Three answers only. BLANK needs positive proof; CONTENT means something is drawn on
the page (or blankness could not be shown within the conservative limits); UNKNOWN
means the page could not be read reliably and must stay a conversion failure.
No page text or image is ever returned or logged, only counters.
"""
from __future__ import annotations

from dataclasses import dataclass
import io
from pathlib import Path
import re
from typing import Any, Iterable
import zlib

BLANK = "BLANK"
CONTENT = "CONTENT"
UNKNOWN = "UNKNOWN"

RENDER_DPI = 200
MIN_RENDER_DPI = 120
MAX_RENDER_SIDE = 4096
# Paper must be light. A uniformly dark page is artwork (or a failed scan), not a blank sheet.
MIN_PAPER_LEVEL = 170
# Smallest difference from the paper, in 0-255 grey levels after a 3x3 mean, that counts as ink.
MIN_INK_CONTRAST = 5.0
# Above this, scanner noise could hide faint text, so blankness is no longer provable.
MAX_INK_CONTRAST = 12.0
NOISE_SIGMAS = 6.0
# A dust speck is at most ~0.8 mm and there are only a few. The digits of a 4 pt page number are taller.
MAX_SPECK_MM = 0.8
MAX_SPECKS = 8

_IGNORED_ANNOTATIONS = {2, 16}  # FPDF_ANNOT_LINK, FPDF_ANNOT_POPUP: no ink on the page
# Operators that only change state or build a path without painting it.
_STATE_OPERATORS = {
    "q", "Q", "cm", "w", "J", "j", "M", "d", "ri", "i", "gs", "g", "G", "rg", "RG", "k", "K",
    "cs", "CS", "sc", "scn", "SC", "SCN", "BT", "ET", "Tf", "Td", "TD", "Tm", "T*", "TL", "Tc",
    "Tw", "Tz", "Ts", "Tr", "BMC", "BDC", "EMC", "MP", "DP", "W", "W*", "n", "m", "l", "c", "v",
    "y", "h", "re", "BX", "EX", "true", "false", "null",
}


@dataclass(frozen=True)
class PageEvidence:
    state: str
    detail: str


def inspect_pages(input_path: Path, page_numbers: Iterable[int]) -> dict[int, PageEvidence]:
    numbers = sorted(set(page_numbers))
    result = {number: PageEvidence(UNKNOWN, "a página não pôde ser lida no PDF") for number in numbers}
    if not numbers:
        return result
    document = None
    try:
        from pypdfium2 import PdfDocument
        document = PdfDocument(str(input_path))
        for number in numbers:
            try:
                page = document[number - 1]
                try:
                    result[number] = _inspect_page(input_path, page, number)
                finally:
                    page.close()
            except Exception as error:
                result[number] = PageEvidence(UNKNOWN, f"falha ao examinar a página ({type(error).__name__})")
    except Exception as error:
        reason = PageEvidence(UNKNOWN, f"falha ao abrir o PDF ({type(error).__name__})")
        result = {number: reason for number in numbers}
    finally:
        if document is not None:
            document.close()
    return result


def _inspect_page(input_path: Path, page: Any, number: int) -> PageEvidence:
    import pypdfium2.raw as pdfium

    for index in range(pdfium.FPDFPage_GetAnnotCount(page)):
        annotation = pdfium.FPDFPage_GetAnnot(page, index)
        if not annotation:
            return PageEvidence(UNKNOWN, "anotação ilegível")
        try:
            if pdfium.FPDFAnnot_GetSubtype(annotation) not in _IGNORED_ANNOTATIONS:
                return PageEvidence(CONTENT, "anotação visível")
        finally:
            pdfium.FPDFPage_CloseAnnot(annotation)

    text_page = page.get_textpage()
    try:
        if (text_page.get_text_range() or "").strip():
            return PageEvidence(CONTENT, "texto nativo")
    finally:
        text_page.close()

    objects = list(page.get_objects(max_depth=15))
    # PDFium shows a broken content stream as "no objects", so an empty page is
    # only proven together with a readable stream that paints nothing.
    stream_state = _content_stream_state(input_path, number)
    if stream_state == UNKNOWN:
        return PageEvidence(UNKNOWN, "conteúdo da página corrompido ou ilegível")
    if not objects:
        if stream_state == BLANK:
            return PageEvidence(BLANK, "pdf-content-v1: sem texto, imagem, desenho ou anotação")
        # Something is painted, but PDFium did not expose it: never guess.
        return PageEvidence(UNKNOWN, "conteúdo não interpretado")

    for item in objects:
        if item.type == pdfium.FPDF_PAGEOBJ_IMAGE and not _image_is_readable(item):
            return PageEvidence(UNKNOWN, "imagem corrompida ou em formato ilegível")
    return _inspect_render(page)


def _content_stream_state(input_path: Path, number: int) -> str:
    """BLANK: nothing painted. CONTENT: painting operators. UNKNOWN: unreadable stream."""
    from pdfminer.pdfdocument import PDFDocument
    from pdfminer.pdfpage import PDFPage
    from pdfminer.pdfparser import PDFParser
    from pdfminer.pdftypes import PDFStream, resolve1

    with input_path.open("rb") as handle:
        document = PDFDocument(PDFParser(handle))
        page = next((page for index, page in enumerate(PDFPage.create_pages(document), start=1) if index == number), None)
        if page is None:
            return UNKNOWN
        raw = resolve1(page.attrs.get("Contents"))
        if raw is None:
            # Declared but dangling is a damaged file, not an empty page.
            return UNKNOWN if "Contents" in page.attrs else BLANK
        streams = [resolve1(item) for item in raw] if isinstance(raw, list) else [raw]
        content = []
        for stream in streams:
            if not isinstance(stream, PDFStream):
                return UNKNOWN
            data = _strict_stream_bytes(stream)
            if data is None:
                return CONTENT if _decodes(stream) else UNKNOWN
            content.append(data)
    return BLANK if _paints_nothing(b"\n".join(content)) else CONTENT


def _strict_stream_bytes(stream: Any) -> bytes | None:
    """Decode plain or Flate data and fail (None) on anything else, including truncated data."""
    filters = [getattr(name, "name", str(name)) for name, _params in stream.get_filters()]
    data = stream.get_rawdata()
    if data is None or getattr(stream, "decipher", None):
        return None
    if not filters:
        return data
    if filters not in (["FlateDecode"], ["Fl"]) or any(params and int(params.get("Predictor", 1)) != 1 for _name, params in stream.get_filters()):
        return None
    try:
        inflater = zlib.decompressobj()
        decoded = inflater.decompress(data)
        return decoded if inflater.eof else None
    except zlib.error:
        return None


def _decodes(stream: Any) -> bool:
    names = {getattr(name, "name", str(name)) for name, _params in stream.get_filters()}
    if names <= {"FlateDecode", "Fl"} and not getattr(stream, "decipher", None):
        return False
    try:
        return bool(stream.get_data())
    except Exception:
        return False


def _paints_nothing(content: bytes) -> bool:
    text = content.decode("latin-1")
    text = re.sub(r"%[^\r\n]*", " ", text)
    if re.search(r"\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>", text):
        # Strings appear in marked content too; staying conservative costs only a render.
        return False
    text = re.sub(r"/[^\s/\[\]<>()]*|[\[\]<>]", " ", text)
    return all(token in _STATE_OPERATORS or re.fullmatch(r"[+-]?(?:\d+\.?\d*|\.\d+)", token) for token in text.split())


def _image_is_readable(item: Any) -> bool:
    """A picture PDFium cannot decode is painted as nothing and would look like blank paper."""
    from PIL import Image, ImageFile

    try:
        filters = item.get_filters()
        if filters and filters[-1] == "DCTDecode":
            tolerant = ImageFile.LOAD_TRUNCATED_IMAGES
            ImageFile.LOAD_TRUNCATED_IMAGES = False
            try:
                with Image.open(io.BytesIO(bytes(item.get_data(decode_simple=True)))) as image:
                    image.load()
            finally:
                ImageFile.LOAD_TRUNCATED_IMAGES = tolerant
        bitmap = item.get_bitmap(render=False)
        try:
            return bitmap.width > 0 and bitmap.height > 0
        finally:
            bitmap.close()
    except Exception:
        return False


def _inspect_render(page: Any) -> PageEvidence:
    import numpy as np

    width, height = page.get_size()
    dpi = min(RENDER_DPI, 72 * MAX_RENDER_SIDE / max(width, height))
    if dpi < MIN_RENDER_DPI:
        return PageEvidence(CONTENT, "página grande demais para comprovar que está em branco")
    bitmap = page.render(scale=dpi / 72)
    try:
        pixels = np.asarray(bitmap.to_pil().convert("RGB"))
    finally:
        bitmap.close()
    return inspect_pixels(pixels, dpi)


def inspect_pixels(pixels: Any, dpi: float) -> PageEvidence:
    """Look for anything that differs from evenly lit paper. `pixels` is height x width x 3."""
    import numpy as np

    channels = [pixels[:, :, 0]]
    if not (np.array_equal(pixels[:, :, 0], pixels[:, :, 1]) and np.array_equal(pixels[:, :, 1], pixels[:, :, 2])):
        channels += [pixels[:, :, 1], pixels[:, :, 2]]
    specks = 0
    contrast = 0.0
    for channel in channels:
        state, channel_specks, threshold = _inspect_channel(channel, dpi)
        if state != BLANK:
            return PageEvidence(CONTENT, "marcas visíveis na imagem da página")
        specks, contrast = max(specks, channel_specks), max(contrast, threshold)
    return PageEvidence(BLANK, f"rendered-image-v1: {round(dpi)} dpi, contraste mínimo {contrast:.1f}, pontos de sujeira {specks}")


def _inspect_channel(channel: Any, dpi: float) -> tuple[str, int, float]:
    import numpy as np
    from scipy.ndimage import find_objects, label, uniform_filter

    smooth = uniform_filter(channel.astype(np.float32), size=3, mode="nearest")
    paper = _paper_plane(smooth)
    if float(paper.min()) < MIN_PAPER_LEVEL:
        return CONTENT, 0, 0.0
    difference = smooth - paper
    sigma = 1.4826 * float(np.median(np.abs(difference - np.median(difference))))
    threshold = max(MIN_INK_CONTRAST, NOISE_SIGMAS * sigma)
    if threshold > MAX_INK_CONTRAST:
        return CONTENT, 0, threshold
    regions, count = label(np.abs(difference) > threshold, structure=np.ones((3, 3), dtype=int))
    if count == 0:
        return BLANK, 0, threshold
    if count > MAX_SPECKS:
        return CONTENT, count, threshold
    limit = MAX_SPECK_MM / 25.4 * dpi
    if any(max(rows.stop - rows.start, columns.stop - columns.start) > limit for rows, columns in find_objects(regions)):
        return CONTENT, count, threshold
    return BLANK, count, threshold


def _paper_plane(smooth: Any) -> Any:
    """Fit evenly graded lighting to block medians; ink and local shadows stay in the difference."""
    import numpy as np

    height, width = smooth.shape
    size = max(1, min(32, height, width))
    rows, columns = height // size, width // size
    blocks = smooth[:rows * size, :columns * size].reshape(rows, size, columns, size).transpose(0, 2, 1, 3).reshape(rows, columns, -1)
    medians = np.median(blocks, axis=2)
    y, x = np.mgrid[0:rows, 0:columns] * size + size / 2
    design = np.column_stack([np.ones(medians.size), x.ravel(), y.ravel()])
    base, slope_x, slope_y = np.linalg.lstsq(design, medians.ravel(), rcond=None)[0]
    return (base + slope_x * np.arange(width, dtype=np.float32)[None, :]
            + slope_y * np.arange(height, dtype=np.float32)[:, None]).astype(np.float32)
