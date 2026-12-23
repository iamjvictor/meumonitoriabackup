"""Blank, picture-only and broken pages: each must end in its own state. All PDFs are synthetic."""
from __future__ import annotations

import io
import json
import os
from pathlib import Path
import random
import sys
import tempfile
import unittest
import zlib

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

try:
    import numpy as np
    from PIL import Image, ImageDraw, ImageFont
    import pypdfium2  # noqa: F401
    DEPENDENCIES = True
except ImportError:
    DEPENDENCIES = False

DPI = 200
SIZE = (int(8.27 * DPI), int(11.69 * DPI))


def paper(level=245, noise=18, blend=0.12, seed=7):
    """Scanned sheet with the same noise as the synthetic 310-page book."""
    rng = np.random.default_rng(seed)
    base = np.full((SIZE[1], SIZE[0]), float(level))
    grain = np.clip(rng.normal(128, noise, base.shape), 0, 255)
    return Image.fromarray(np.clip(base * (1 - blend) + grain * blend, 0, 255).astype("uint8"))


def write_text(image, text, points, contrast, xy=(400, 500)):
    level = int(np.median(np.asarray(image)))
    ImageDraw.Draw(image).text(xy, text, fill=max(0, level - contrast), font=ImageFont.load_default(size=points * DPI / 72))
    return image


def photo(seed=3):
    """Textured picture without letters."""
    rng = random.Random(seed)
    image = Image.new("L", SIZE, 90)
    draw = ImageDraw.Draw(image)
    for _ in range(60):
        x, y, radius = rng.randrange(SIZE[0]), rng.randrange(SIZE[1]), rng.randrange(60, 320)
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=rng.randrange(40, 230))
    return image


def jpeg(image, quality=90):
    buffer = io.BytesIO()
    image.save(buffer, "JPEG", quality=quality)
    return buffer.getvalue(), image.size


def scan(image):
    return {"image": jpeg(image), "content": b"q 595 0 0 842 0 0 cm /Im1 Do Q"}


def native(*lines, size=11):
    body = "".join(f"({line}) Tj T* " for line in lines)
    return {"content": f"BT /F1 {size} Tf 56 780 Td 15 TL {body}ET".encode("latin-1")}


def build_pdf(path, pages):
    objects = [b"", b"", b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"]

    def add(body):
        objects.append(body)
        return len(objects)

    kids = []
    for page in pages:
        resources = b"/Font << /F1 3 0 R >>"
        if page.get("image"):
            data, (width, height) = page["image"]
            number = add(b"<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n" % (width, height, len(data)) + data + b"\nendstream")
            resources += b" /XObject << /Im1 %d 0 R >>" % number
        contents = b""
        if page.get("content") is not None:
            extra = b" /Filter /FlateDecode" if page.get("flate") else b""
            contents = b" /Contents %d 0 R" % add(b"<< /Length %d%s >>\nstream\n" % (len(page["content"]), extra) + page["content"] + b"\nendstream")
        kids.append(add(b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << " + resources + b" >>" + contents + page.get("extra", b"") + b" >>"))
    objects[0] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objects[1] = b"<< /Type /Pages /Count %d /Kids [%s] >>" % (len(kids), b" ".join(b"%d 0 R" % kid for kid in kids))
    output, offsets = bytearray(b"%PDF-1.7\n"), []
    for index, body in enumerate(objects, start=1):
        offsets.append(len(output))
        output += b"%d 0 obj\n" % index + body + b"\nendobj\n"
    start = len(output)
    output += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1) + b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    output += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, start)
    Path(path).write_bytes(output)


@unittest.skipUnless(DEPENDENCIES, "numpy, Pillow e pypdfium2 são necessários")
class PageEvidenceTests(unittest.TestCase):
    def evidence(self, page):
        from page_evidence import inspect_pages
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "page.pdf"
            build_pdf(path, [page])
            return inspect_pages(path, [1])[1]

    def assertState(self, page, state):
        evidence = self.evidence(page)
        self.assertEqual(evidence.state, state, evidence.detail)
        return evidence

    def test_page_without_any_object_is_blank_from_pdf_content(self):
        for page in ({}, {"content": b""}, {"content": b"q 1 0 0 1 0 0 cm /GS0 gs Q"}, {"content": zlib.compress(b"q Q"), "flate": True}):
            self.assertIn("pdf-content", self.assertState(page, "BLANK").detail)

    def test_corrupted_content_is_never_blank(self):
        whole = zlib.compress(b"BT /F1 12 Tf 56 700 Td (Texto perdido) Tj ET" * 20)
        self.assertState({"content": whole[:20], "flate": True}, "UNKNOWN")
        self.assertState({"content": b"isto nao e flate", "flate": True}, "UNKNOWN")
        self.assertState({"extra": b" /Contents 999 0 R"}, "UNKNOWN")

    def test_corrupted_image_is_never_blank(self):
        data, size = jpeg(paper())
        for broken in (b"nao e jpeg", data[:len(data) // 2]):
            self.assertState({"image": (broken, size), "content": b"q 595 0 0 842 0 0 cm /Im1 Do Q"}, "UNKNOWN")

    def test_scanned_blank_tolerates_scanner_noise(self):
        for name, image in {
            "limpa": Image.new("L", SIZE, 255), "ruido do livro": paper(), "ruido forte": paper(noise=40), "papel cinza": paper(level=215),
        }.items():
            with self.subTest(name):
                self.assertIn("rendered-image", self.assertState(scan(image), "BLANK").detail)

    def test_scanned_blank_tolerates_uneven_light_and_a_few_dust_specks(self):
        ramp = np.linspace(-12, 12, SIZE[0])[None, :]
        image = Image.fromarray(np.clip(np.asarray(paper(level=235), dtype=float) + ramp, 0, 255).astype("uint8"))
        draw = ImageDraw.Draw(image)
        for x, y in ((300, 900), (1200, 400), (700, 1900)):
            draw.rectangle((x, y, x + 1, y + 1), fill=120)
        self.assertState(scan(image), "BLANK")

    def test_light_small_or_number_only_text_is_never_blank(self):
        cases = {
            "texto claro": write_text(paper(), "Texto muito claro no papel", 11, 25),
            "texto quase apagado": write_text(paper(), "Texto quase apagado", 11, 15),
            "texto pequeno": write_text(paper(), "nota de rodape em letra miuda", 5, 90),
            "so o numero da pagina": write_text(paper(), "7", 8, 200, (820, 2240)),
            "numero pequeno e claro": write_text(paper(), "155", 7, 60, (820, 2240)),
            "titulo claro e grande": write_text(paper(), "I", 200, 14),
            "ruido alto demais para comprovar": paper(noise=110, blend=0.3),
            "folha escura": Image.new("L", SIZE, 60),
        }
        for name, image in cases.items():
            with self.subTest(name):
                self.assertState(scan(image), "CONTENT")

    def test_vector_drawing_annotation_and_native_text_are_content(self):
        self.assertState({"content": b"0.5 w 100 100 m 300 300 l S"}, "CONTENT")
        self.assertState(native("7", size=6), "CONTENT")
        self.assertState({"content": b"", "extra": b" /Annots [<< /Type /Annot /Subtype /Square /Rect [100 100 200 200] /C [1 0 0] >>]"}, "CONTENT")

    def test_unreadable_file_proves_nothing(self):
        from page_evidence import inspect_pages
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "broken.pdf"
            path.write_bytes(b"%PDF-fixture")
            self.assertEqual({evidence.state for evidence in inspect_pages(path, [1, 2]).values()}, {"UNKNOWN"})


PARAGRAPH = (
    "A celula e a menor unidade viva do organismo e realiza trocas com o meio.",
    "A membrana controla a entrada de agua, sais minerais e nutrientes na celula.",
    "O nucleo guarda o material genetico e comanda a producao de proteinas.",
)


def scanned_text(number):
    image = paper(seed=number)
    for index, line in enumerate(PARAGRAPH * 3):
        write_text(image, line, 11, 220, (150, 300 + index * 48))
    return scan(image)


@unittest.skipUnless(DEPENDENCIES and os.getenv("RUN_REAL_DOCLING") == "1", "RUN_REAL_DOCLING=1 roda o conversor de verdade")
class RealConversionTests(unittest.TestCase):
    """The production entry point with real Docling models, without mocks."""

    def convert(self, pages, start=1, end=None, **profile_fields):
        from knowledge_batch_runner import _file_sha256, run_batch
        from knowledge_profile import KnowledgeProfile
        profile = {"batch_pages": 10, **profile_fields}
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "book.pdf"
            build_pdf(path, pages)
            result = run_batch({
                "documentId": "00000000-0000-4000-8000-000000000001", "runId": "00000000-0000-4000-8000-000000000002",
                "contentHash": _file_sha256(path), "configurationHash": KnowledgeProfile(**profile).digest(),
                "pageStart": start, "pageEnd": end or len(pages), "profile": profile,
            }, path, Path(temp) / "out")
            layout = json.loads((Path(temp) / "out" / "layout.json").read_text(encoding="utf-8"))
        manifest = result["manifest"]
        print(json.dumps({key: manifest[key] for key in ("status", "conversionMs", "textlessPagesMs", "fullPageOcrPages", "peakRssBytes")}), file=sys.stderr)
        # Same consistency the publisher enforces.
        elements = {page["pageNumber"]: page["elements"] for page in layout["pages"]}
        for page in manifest["pages"]:
            self.assertEqual(page["layoutItemCount"], len(elements.get(page["pageNumber"], [])))
            self.assertEqual(page["characterCount"], sum(len(item["text"] or "") for item in elements.get(page["pageNumber"], [])))
        return manifest, {page["pageNumber"]: page for page in manifest["pages"]}, elements

    def test_each_kind_of_page_gets_its_own_state(self):
        manifest, pages, elements = self.convert([
            native(*PARAGRAPH), {}, scan(paper()), scan(photo()), scanned_text(5),
            scan(write_text(paper(), "7", 9, 200, (820, 2240))), native(*PARAGRAPH), {"content": b""},
        ])
        states = {number: (page["status"], page.get("textRecognition")) for number, page in pages.items()}
        print(states, file=sys.stderr)
        self.assertEqual(manifest["status"], "COMPLETED")
        for number in (1, 5, 7):
            self.assertEqual(states[number], ("CONVERTED", None))
        for number in (2, 3, 8):
            self.assertEqual(pages[number]["status"], "VERIFIED_BLANK")
            self.assertTrue(pages[number]["blankEvidence"])
            self.assertEqual([pages[number][key] for key in ("characterCount", "layoutItemCount", "imageCount")], [0, 0, 0])
            self.assertFalse([asset for asset in manifest["visualAssets"] if asset["page_number"] == number])
        for number in (4, 6):
            self.assertEqual(states[number], ("CONVERTED", "NOT_RECOGNIZED"))
            self.assertGreater(pages[number]["imageCount"], 0)
        self.assertEqual(manifest["fullPageOcrPages"], [4, 6])
        print({number: [item["text"] for item in elements.get(number, [])] for number in (4, 6)}, file=sys.stderr)

    def test_whole_blank_batch_and_blank_page_at_the_batch_edge(self):
        manifest, pages, _ = self.convert([{} for _ in range(5)] + [scan(paper(seed=n)) for n in range(5)])
        self.assertEqual(manifest["status"], "COMPLETED")
        self.assertEqual({page["status"] for page in pages.values()}, {"VERIFIED_BLANK"})
        book = [native(*PARAGRAPH), native(*PARAGRAPH), {}, native(*PARAGRAPH)]
        for start, end, blank in ((1, 3, 3), (3, 4, 3), (3, 3, 3)):
            with self.subTest(start=start, end=end):
                manifest, pages, _ = self.convert(book, start, end)
                self.assertEqual([number for number, page in pages.items() if page["status"] == "VERIFIED_BLANK"], [blank])
                self.assertEqual(manifest["status"], "COMPLETED")

    def test_real_conversion_error_stays_failed(self):
        data, size = jpeg(paper())
        manifest, pages, _ = self.convert([
            native(*PARAGRAPH), {"image": (data[:len(data) // 2], size), "content": b"q 595 0 0 842 0 0 cm /Im1 Do Q"},
            {"content": zlib.compress(b"BT ET" * 50)[:9], "flate": True},
        ])
        self.assertEqual([page["status"] for page in pages.values()][1:], ["FAILED", "FAILED"])
        self.assertEqual(manifest["status"], "PARTIAL")

    def test_text_over_a_picture_is_recovered_and_keeps_page_order(self):
        # Docling takes the whole diagram as one picture; its labels are children of that picture.
        image = paper()
        draw = ImageDraw.Draw(image)
        for index, label in enumerate(("NUCLEO", "MEMBRANA", "RIBOSSOMO", "CITOPLASMA")):
            x, y = 250 + (index % 2) * 650, 600 + (index // 2) * 600
            draw.ellipse((x, y, x + 500, y + 380), outline=40, width=6, fill=170)
            draw.text((x + 90, y + 160), label, fill=5, font=ImageFont.load_default(size=44))
        manifest, pages, elements = self.convert([native(*PARAGRAPH), scan(image), native(*PARAGRAPH)], ocr_confidence_policy="required-v1")
        text = " ".join(item["text"] or "" for item in elements[2])
        print(pages[2], text, file=sys.stderr)
        self.assertEqual((pages[2]["status"], pages[2].get("textRecognition")), ("CONVERTED", "RECOVERED_FULL_PAGE_OCR"))
        for label in ("MEMBRANA", "RIBOSSOMO", "CITOPLASMA"):
            self.assertIn(label, text)
        order = [(item["externalIndex"], number) for number, items in elements.items() for item in items]
        self.assertEqual([number for _, number in sorted(order)], sorted(number for _, number in order))


if __name__ == "__main__":
    unittest.main()
