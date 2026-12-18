"""Exercise interval recovery with real Docling documents and a controlled converter."""
import base64
import hashlib
import json
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from PIL import Image
from docling_core.types.doc import DocItemLabel, DoclingDocument

from ocr_intervals import FileCheckpoints, IntervalError, IntervalResult, OCRIntervals, ObjectCheckpoints, interval_size
from run_mineru import normalize_content_list
from visual_asset_export import export_visual_assets


class OCRIntervalTests(unittest.TestCase):
    def test_large_slide_uses_one_page_without_changing_regular_pdf_batch_size(self):
        from docling_http_service import analyze_pdf_text_layer

        with tempfile.TemporaryDirectory() as directory, patch.dict("os.environ", {"DOCUMENT_PARSER_OCR_BATCH_PAGES": "4"}):
            source = Path(directory) / "slide.pdf"
            Image.new("RGB", (2560, 1440), "white").save(source, resolution=72)
            analysis = analyze_pdf_text_layer(source)
            self.assertEqual(analysis.largest_page_area_points, 2560 * 1440)
            self.assertEqual(interval_size(analysis.largest_page_area_points), 1)
            self.assertEqual(interval_size(612 * 792), 4)

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.input = self.root / "input.pdf"
        self.input.write_bytes(b"%PDF-test")
        self.checkpoints = FileCheckpoints(self.root / "checkpoints")
        self.calls = []

    def worker(self, path, start, end, *, force_backend_text, timeout):
        self.assertEqual(path, self.input)
        self.assertFalse(force_backend_text)
        self.assertGreater(timeout, 0)
        self.calls.append((start, end))
        document = DoclingDocument(name="test")
        from docling_core.types.doc import BoundingBox, ImageRef, ProvenanceItem, Size
        from docling_core.types.doc.document import TableCell, TableData
        for page in range(start, end + 1):
            document.add_page(page_no=page, size=Size(width=100, height=100))
            prov = ProvenanceItem(page_no=page, bbox=BoundingBox(l=10, t=10, r=20, b=20), charspan=(0, 5))
            document.add_text(label=DocItemLabel.TEXT, text=f"Página {page}", prov=prov)
            if page == 3:
                document.add_text(label=DocItemLabel.FORMULA, text=r"P V = n R T", prov=prov)
                picture = document.add_picture(image=ImageRef.from_pil(Image.new("RGB", (10, 10), "red"), dpi=72), prov=prov)
                caption = document.add_text(label=DocItemLabel.CAPTION, text="Figura", parent=picture, prov=prov)
                picture.captions.append(caption.get_ref())
                document.add_table(data=TableData(num_rows=1, num_cols=1, table_cells=[TableCell(
                    row_span=1, col_span=1, start_row_offset_idx=0, end_row_offset_idx=1, start_col_offset_idx=0,
                    end_col_offset_idx=1, text="conteúdo",
                )]), prov=prov)
        return document.model_dump_json(by_alias=True).encode()

    def convert(self, worker=None, revision="revision-one"):
        return OCRIntervals(checkpoints=self.checkpoints, scope=revision, batch_pages=2, worker=worker or self.worker).convert(
            self.input, page_count=4, force_backend_text=False
        ).document

    def test_retry_reuses_successful_range_and_leaves_no_partial(self):
        def interrupt(path, start, end, **settings):
            if start == 3:
                raise TimeoutError("simulated exit during conversion")
            return self.worker(path, start, end, **settings)

        with self.assertRaises(TimeoutError):
            self.convert(interrupt)
        document = self.convert()
        self.assertEqual(self.calls, [(1, 2), (3, 4)])
        self.assertEqual(list(document.pages), [1, 2, 3, 4])
        self.assertEqual(self.convert().export_to_dict(), document.export_to_dict())
        self.assertEqual(self.calls, [(1, 2), (3, 4)])

    def test_roundtrip_preserves_global_provenance_references_table_and_image(self):
        document = self.convert()
        layout = normalize_content_list(document)
        indexed_items = [item["externalIndex"] for page in layout["pages"] for item in page["elements"]]
        self.assertEqual(indexed_items, sorted(set(indexed_items)))
        formula = next(item for item in document.texts if item.label == DocItemLabel.FORMULA)
        self.assertEqual((formula.text, formula.prov[0].page_no), ("P V = n R T", 3))
        self.assertEqual(document.tables[0].prov[0].page_no, 3)
        self.assertEqual(document.tables[0].data.table_cells[0].text, "conteúdo")
        self.assertEqual(document.pictures[0].captions[0].resolve(document).text, "Figura")
        assets, warnings = export_visual_assets(document, hashlib.sha256(self.input.read_bytes()).hexdigest())
        self.assertEqual(warnings, [])
        self.assertEqual([a.page_number for a in assets], [3])
        self.assertTrue(assets[0].content.startswith(base64.b64decode("iVBORw0KGgo=")))
        self.assertIn("conteúdo", document.export_to_markdown())

    def test_parse_uses_global_classification_and_never_initializes_parent_converter(self):
        from docling_http_service import RealDoclingParser, classify_native_text_pages

        paths = []
        def intervals(path, analysis, *, review_threshold):
            paths.append(path.read_bytes())
            self.assertEqual((analysis.classification, analysis.page_count), ("MIXED", 4))
            return IntervalResult(self.convert())

        parser = RealDoclingParser(
            text_analyzer=lambda _: classify_native_text_pages(["texto " * 20, "", "", "texto " * 20]),
            converter_factory=lambda **_: self.fail("the parent must not start a second full-page conversion"),
            enable_ocr=True,
            ocr_intervals=intervals,
        )
        result = parser.parse("mixed.pdf", self.input.read_bytes())
        self.assertEqual(paths, [self.input.read_bytes()])
        self.assertEqual(result["textAnalysis"]["classification"], "MIXED")
        self.assertEqual([page["pageNumber"] for page in result["layout"]["pages"]], [1, 2, 3, 4])

    def test_native_fast_path_retains_nfkc_and_global_indices(self):
        from native_text_layout import build_native_layout
        from pdfminer.layout import LTPage, LTTextBoxHorizontal
        from unittest.mock import patch

        pages = []
        for number in (1, 2):
            page = LTPage(number, (0, 0, 612, 792))
            box = LTTextBoxHorizontal()
            box.set_bbox((0, 700, 500, 720))
            page.add(box)
            pages.append(page)

        with patch("pdfminer.high_level.extract_pages", return_value=pages), patch(
            "native_text_layout._container_text", return_value="ﬁ" + "texto " * 20,
        ):
            result = build_native_layout(self.input, 1, 2)
        self.assertEqual(result["markdown"].count("fi"), 2)
        self.assertNotIn("ﬁ", result["markdown"])
        self.assertEqual([p["elements"][0]["externalIndex"] for p in result["layout"]["pages"]], [0, 1])

    def test_confidence_links_to_final_global_item_index_even_after_replaying(self):
        from docling_core.types.doc import BoundingBox
        from docling_core.types.doc.page import BoundingRectangle, TextCell

        def worker(path, start, end, *, collect_ocr, **settings):
            self.assertTrue(collect_ocr)
            document = self.worker(path, start, end, **settings)
            pages = []
            for page in range(start, end + 1):
                text = f"Página {page}"
                cell = TextCell(
                    rect=BoundingRectangle.from_bounding_box(BoundingBox(l=10, t=10, r=20, b=20)),
                    text=text, orig=text, index=0, from_ocr=True, confidence=0.73,
                )
                pages.append({"pageNumber": page, "size": {"width": 100, "height": 100},
                              "cells": [cell.model_dump(mode="json")]})
            return json.dumps(pages).encode() + b"\n" + document

        converter = OCRIntervals(checkpoints=self.checkpoints, scope="evidence", batch_pages=2, worker=worker)
        parse = lambda: converter.convert(self.input, page_count=4, force_backend_text=False, review_threshold=0.85)
        result = parse()
        self.assertEqual(parse().confidence, result.confidence)
        self.assertEqual(self.calls, [(1, 2), (3, 4)])
        item = result.confidence["pages"][3]["items"][0]
        layout = normalize_content_list(result.document)
        self.assertEqual(item["externalIndex"], layout["pages"][3]["elements"][0]["externalIndex"])
        self.assertEqual(item["itemRef"], result.document.texts[-1].self_ref)
        self.assertEqual(item["lineRefs"], ["p4:l0"])
        self.assertEqual(item["minConfidence"], 0.73)
        self.assertEqual(item["confidenceStatus"], "BELOW_THRESHOLD")

    def test_checkpoint_namespace_changes_with_revision_and_pdf(self):
        self.convert()
        self.convert(revision="revision-two")
        self.input.write_bytes(b"%PDF-different")
        self.convert(revision="revision-two")
        self.assertEqual(self.calls, [(1, 2), (3, 4)] * 3)

    def test_missing_page_never_commits_a_checkpoint(self):
        def incomplete(path, start, end, **settings):
            return self.worker(path, start, end - 1, **settings)

        with self.assertRaisesRegex(IntervalError, "OCR_INTERVAL_PAGE_COVERAGE"):
            self.convert(incomplete)
        self.convert()
        self.assertEqual(self.calls, [(1, 1), (1, 2), (3, 4)])

    def test_local_concurrency_builds_each_interval_once(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event

        started = Event()
        release = Event()

        def slow_worker(*args, **settings):
            started.set()
            self.assertTrue(release.wait(timeout=5))
            return self.worker(*args, **settings)

        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.convert, worker=slow_worker)
            self.assertTrue(started.wait(timeout=5))
            second = pool.submit(self.convert)
            release.set()
            self.assertEqual(first.result().export_to_dict(), second.result().export_to_dict())

        self.assertEqual(self.calls, [(1, 2), (3, 4)])

    def test_create_only_race_preserves_the_first_object_in_its_namespace(self):
        class AlreadyExists(Exception):
            pass

        class ObjectStore:
            def __init__(self):
                self.objects = {}

            def get_output(self, key, limit):
                return self.objects.get(key)

            def create_output(self, key, contents, metadata, content_type):
                if key in self.objects:
                    raise AlreadyExists()
                self.objects[key] = (contents, metadata)

            def is_precondition_failed(self, error):
                return isinstance(error, AlreadyExists)

        store = ObjectStore()
        writer = ObjectCheckpoints(store, prefix="isolated")
        rival = ObjectCheckpoints(store, prefix="isolated")
        key = "checkpoints/sample/range"
        self.assertIsNone(writer.read(key))
        self.assertIsNone(rival.read(key))
        self.assertEqual(writer.commit(key, b"first"), b"first")
        self.assertEqual(rival.commit(key, b"second"), b"first")
        self.assertIsNone(ObjectCheckpoints(store, prefix="different").read(key))

    def test_corrupt_checkpoint_is_rejected_before_returning_output(self):
        self.convert()
        first = next((self.root / "checkpoints").rglob("1-2"))
        first.write_bytes(first.read_bytes() + b" ")
        with self.assertRaisesRegex(IntervalError, "OCR_CHECKPOINT_CORRUPT"):
            self.convert()
        self.assertEqual(self.calls, [(1, 2), (3, 4)])


if __name__ == "__main__":
    unittest.main()
