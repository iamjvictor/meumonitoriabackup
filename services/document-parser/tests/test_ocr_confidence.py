from __future__ import annotations

from hashlib import sha256
import json
import math
from pathlib import Path
import sys
import unittest
import tempfile
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

SCRIPT_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from ocr_confidence import build_ocr_confidence, render_docling_table_text
from knowledge_profile import KnowledgeProfile


def box(left, top, right, bottom, origin="TOPLEFT"):
    return SimpleNamespace(l=left, t=top, r=right, b=bottom, coord_origin=SimpleNamespace(value=origin))


def cell(index, text, confidence, bounds, *, from_ocr=True):
    rect = SimpleNamespace(to_bounding_box=lambda: box(*bounds))
    return SimpleNamespace(index=index, text=text, confidence=confidence, from_ocr=from_ocr, rect=rect)


def item(text, external_page, bounds, *, label="text", ref=None, data=None):
    # Test inputs use visual TOPLEFT ordering; Docling provenance is BOTTOMLEFT.
    left, top, right, bottom = bounds
    provenance = SimpleNamespace(page_no=external_page, bbox=box(left, bottom, right, top, origin="BOTTOMLEFT"))
    value = SimpleNamespace(text=text, label=label, prov=[provenance], self_ref=ref, data=data)
    return value


def conversion(pages, items):
    document = SimpleNamespace(iterate_items=lambda: iter([(entry, 0) for entry in items]))
    return SimpleNamespace(pages=pages), document


def page(number, cells, *, height=1000, parsed=True):
    parsed_page = SimpleNamespace(textline_cells=cells) if parsed else None
    return SimpleNamespace(page_no=number, size=SimpleNamespace(width=600.0, height=float(height)), parsed_page=parsed_page)


class OcrConfidenceExportTests(unittest.TestCase):
    def test_lowest_ocr_line_gates_item_and_native_text_gets_no_score(self):
        result, document = conversion(
            [page(1, [
                cell(0, "linha alta", 0.99, (10, 10, 200, 30)),
                cell(1, "linha baixa", 0.72, (10, 30, 200, 50)),
                cell(2, "texto nativo", 1.0, (10, 100, 200, 120), from_ocr=False),
            ])],
            [
                item("linha alta linha baixa", 1, (10, 950, 200, 990), ref="#/texts/0"),
                item("texto nativo", 1, (10, 880, 200, 900), ref="#/texts/1"),
            ],
        )
        sidecar = build_ocr_confidence(result, document, review_threshold=0.85)
        first, second = sidecar["pages"][0]["items"]
        self.assertEqual(first["source"], "OCR")
        self.assertEqual(first["minConfidence"], 0.72)
        self.assertEqual(first["confidenceStatus"], "BELOW_THRESHOLD")
        self.assertEqual(first["lineRefs"], ["p1:l0", "p1:l1"])
        self.assertGreater(sum(line["confidence"] for line in sidecar["pages"][0]["lines"][:2]) / 2, 0.85)
        self.assertEqual(second["source"], "NATIVE")
        self.assertIsNone(second["minConfidence"])
        self.assertEqual(second["confidenceStatus"], "NOT_APPLICABLE")

    def test_mixed_item_uses_only_ocr_scores_and_preserves_exact_text_hash(self):
        result, document = conversion(
            [page(1, [
                cell(0, "parte nativa", 1.0, (10, 10, 100, 30), from_ocr=False),
                cell(1, "parte OCR", 0.61, (100, 10, 200, 30)),
            ])],
            [item("parte nativa parte OCR", 1, (10, 970, 200, 990))],
        )
        entry = build_ocr_confidence(result, document)["pages"][0]["items"][0]
        self.assertEqual(entry["source"], "MIXED")
        self.assertEqual(entry["minConfidence"], 0.61)
        self.assertEqual(entry["textSha256"], sha256(b"parte nativa parte OCR").hexdigest())

    def test_table_uses_recovered_cell_text_and_lowest_line(self):
        cells = [
            SimpleNamespace(text="Disciplina", start_row_offset_idx=0, start_col_offset_idx=0, row_span=1, column_header=True),
            SimpleNamespace(text="Questões", start_row_offset_idx=0, start_col_offset_idx=1, row_span=1, column_header=True),
            SimpleNamespace(text="Português", start_row_offset_idx=1, start_col_offset_idx=0, row_span=1, column_header=False),
            SimpleNamespace(text="10", start_row_offset_idx=1, start_col_offset_idx=1, row_span=1, column_header=False),
        ]
        data = SimpleNamespace(num_rows=2, num_cols=2, table_cells=cells)
        table = item(None, 1, (10, 800, 300, 990), label="table", data=data)
        result, document = conversion(
            [page(1, [
                cell(0, "Disciplina", 0.99, (10, 10, 100, 30)),
                cell(1, "Questões", 0.98, (200, 10, 290, 30)),
                cell(2, "Português", 0.97, (10, 50, 100, 70)),
                cell(3, "10", 0.55, (200, 50, 290, 70)),
            ])],
            [table],
        )
        entry = build_ocr_confidence(result, document)["pages"][0]["items"][0]
        expected = "| Disciplina | Questões |\n| --- | --- |\n| Português | 10 |"
        self.assertEqual(entry["textSha256"], sha256(expected.encode()).hexdigest())
        self.assertEqual(entry["minConfidence"], 0.55)
        self.assertEqual(entry["confidenceStatus"], "BELOW_THRESHOLD")

    def test_missing_geometry_or_text_mismatch_stays_unknown(self):
        cases = [
            ([cell(0, "texto", 0.99, (10, 10, 100, 30))], item("outro", 1, (10, 970, 100, 990))),
            ([cell(0, "texto", 0.99, (10, 10, 100, 30))], SimpleNamespace(text="texto", label="text", prov=[SimpleNamespace(page_no=1, bbox=None)])),
        ]
        for cells, doc_item in cases:
            with self.subTest():
                result, document = conversion([page(1, cells)], [doc_item])
                entry = build_ocr_confidence(result, document)["pages"][0]["items"][0]
                self.assertEqual(entry["source"], "UNKNOWN")
                self.assertEqual(entry["confidenceStatus"], "UNATTRIBUTABLE")
                self.assertIsNone(entry["minConfidence"])

    def test_native_document_has_native_evidence_and_does_not_attempt_ocr(self):
        result, document = conversion(
            [page(1, [cell(0, "texto nativo", 1.0, (10, 10, 100, 30), from_ocr=False)])],
            [item("texto nativo", 1, (10, 970, 100, 990))],
        )
        page_entry = build_ocr_confidence(result, document, ocr_enabled=False)["pages"][0]
        self.assertFalse(page_entry["ocrAttempted"])
        self.assertEqual(page_entry["items"][0]["source"], "NATIVE")
        self.assertEqual(page_entry["items"][0]["lineRefs"], ["p1:l0"])

    def test_empty_final_text_is_not_attributed_to_ocr_lines(self):
        result, document = conversion(
            [page(1, [cell(0, "   ", 0.99, (10, 10, 100, 30))])],
            [item("   ", 1, (10, 970, 100, 990))],
        )
        entry = build_ocr_confidence(result, document)["pages"][0]["items"][0]
        self.assertEqual(entry["source"], "UNKNOWN")
        self.assertEqual(entry["lineRefs"], [])

    def test_table_requires_exact_cell_line_multiset(self):
        data = SimpleNamespace(num_rows=1, num_cols=2, table_cells=[
            SimpleNamespace(text="A", start_row_offset_idx=0, start_col_offset_idx=0, row_span=1, column_header=False),
            SimpleNamespace(text="B", start_row_offset_idx=0, start_col_offset_idx=1, row_span=1, column_header=False),
        ])
        table = item(None, 1, (10, 970, 300, 990), label="table", data=data)
        result, document = conversion(
            [page(1, [cell(0, "A", 0.99, (10, 10, 100, 30)), cell(1, "A", 0.98, (200, 10, 290, 30))])],
            [table],
        )
        entry = build_ocr_confidence(result, document)["pages"][0]["items"][0]
        self.assertEqual(entry["source"], "UNKNOWN")

    def test_shared_table_golden_matches_exact_text_and_hash(self):
        fixture_path = Path(__file__).resolve().parents[3] / "specs/2026-11-30-ocr-confidence-review/table-golden.json"
        fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
        for case in fixture["cases"]:
            with self.subTest(case=case["name"]):
                cells = [SimpleNamespace(
                    text=cell["text"], start_row_offset_idx=cell["startRow"], start_col_offset_idx=cell["startCol"],
                    end_row_offset_idx=cell.get("endRow"), row_span=cell.get("rowSpan"),
                    col_span=cell.get("colSpan"), column_header=cell["columnHeader"],
                ) for cell in case["cells"]]
                table = SimpleNamespace(data=SimpleNamespace(
                    num_rows=case["numRows"], num_cols=case["numCols"], table_cells=cells,
                ))
                rendered = render_docling_table_text(table)
                self.assertEqual(rendered, case["expectedText"])
                self.assertEqual(sha256(rendered.encode("utf-8")).hexdigest(), case["expectedSha256"])

    def test_overlapping_items_claiming_same_lines_are_not_disambiguated_by_order(self):
        result, document = conversion(
            [page(1, [cell(0, "repetido", 0.99, (10, 10, 100, 30))])],
            [item("repetido", 1, (10, 970, 100, 990)), item("repetido", 1, (10, 970, 100, 990))],
        )
        entries = build_ocr_confidence(result, document)["pages"][0]["items"]
        self.assertEqual([entry["source"] for entry in entries], ["UNKNOWN", "UNKNOWN"])

    def test_missing_confidence_or_parsed_page_fails_closed(self):
        for confidence, parsed in [(math.nan, True), (None, True), (0.9, False)]:
            with self.subTest(confidence=confidence, parsed=parsed):
                result, document = conversion(
                    [page(1, [cell(0, "texto", confidence, (10, 10, 100, 30))], parsed=parsed)],
                    [item("texto", 1, (10, 970, 100, 990))],
                )
                entry = build_ocr_confidence(result, document)["pages"][0]["items"][0]
                self.assertEqual(entry["source"], "UNKNOWN")

    def test_export_is_deterministic_and_records_unattributed_lines(self):
        result, document = conversion(
            [page(1, [cell(0, "corpo", 0.9, (10, 10, 100, 30)), cell(1, "rodapé", 0.8, (10, 900, 100, 920))])],
            [item("corpo", 1, (10, 970, 100, 990))],
        )
        first = build_ocr_confidence(result, document)
        second = build_ocr_confidence(result, document)
        self.assertEqual(json.dumps(first, sort_keys=True), json.dumps(second, sort_keys=True))
        self.assertEqual(first["pages"][0]["unattributedLineRefs"], ["p1:l1"])


class OcrConfidenceProfileTests(unittest.TestCase):
    def test_legacy_digest_is_unchanged_and_policy_changes_digest(self):
        legacy = KnowledgeProfile()
        enabled = KnowledgeProfile(ocr_confidence_policy="required-v1")
        self.assertEqual(legacy.digest(), "7aeb530ea42649d75fed380eea701fb7b5a7102cfd2e925faf02f9355fcd966d")
        self.assertNotEqual(enabled.digest(), legacy.digest())
        self.assertNotEqual(enabled.digest(), KnowledgeProfile(ocr_confidence_policy="required-v1", ocr_review_threshold=0.9).digest())

    def test_policy_and_threshold_are_validated(self):
        with self.assertRaises(ValueError):
            KnowledgeProfile(ocr_confidence_policy="unknown")
        for threshold in (-0.1, 1.1, math.nan):
            with self.assertRaises(ValueError):
                KnowledgeProfile(ocr_review_threshold=threshold)


class OcrConfidenceWrapperTests(unittest.TestCase):
    def test_parse_response_contains_additive_sidecar_only_when_policy_is_enabled(self):
        import docling_http_service as service

        result, document = conversion(
            [page(1, [cell(0, "texto escaneado", 0.73, (10, 10, 100, 30))])],
            [item("texto escaneado", 1, (10, 970, 100, 990))],
        )
        document.export_to_markdown = lambda: "texto escaneado"
        document.export_to_dict = lambda: {"schema_name": "DoclingDocument", "name": "fixture", "body": {}}
        result.document = document
        captured = []

        def factory(**kwargs):
            captured.append(kwargs)
            return SimpleNamespace(convert=lambda _path: result)

        parser = service.RealDoclingParser(
            converter_factory=factory,
            text_analyzer=lambda _path: service.classify_native_text_pages([""]),
            enable_ocr=True,
            ocr_confidence_policy="required-v1",
            boundary_logger=lambda _event, _payload: None,
        )
        response = parser.parse("fixture.pdf", b"%PDF-fixture")
        self.assertEqual(captured[0]["ocr_confidence_policy"], "required-v1")
        self.assertEqual(response["ocrConfidence"]["pages"][0]["items"][0]["minConfidence"], 0.73)
        self.assertEqual(response["ocrConfidence"]["pages"][0]["items"][0]["confidenceStatus"], "BELOW_THRESHOLD")

    def test_batch_writes_sidecar_and_declares_policy_in_manifest(self):
        from knowledge_batch_runner import _conversion_child
        import run_mineru as real_run_mineru

        profile = KnowledgeProfile(ocr_confidence_policy="required-v1")
        result, document = conversion(
            [page(1, [cell(0, "texto escaneado", 0.91, (10, 10, 100, 30))])],
            [item("texto escaneado", 1, (10, 970, 100, 990))],
        )
        document.export_to_markdown = lambda: "texto escaneado"
        document.export_to_dict = lambda: {"schema_name": "DoclingDocument", "name": "fixture", "body": {}}
        result.document = document
        result.status = SimpleNamespace(value="success")
        result.errors = []
        converter = SimpleNamespace(convert=lambda *_args, **_kwargs: result)
        fake_run_mineru = ModuleType("run_mineru")
        fake_run_mineru.get_document_converter = lambda **_kwargs: converter
        fake_run_mineru.normalize_content_list = real_run_mineru.normalize_content_list
        fake_assets = ModuleType("visual_asset_export")
        fake_assets.export_visual_assets = lambda *_args: ([], [])
        fake_assets.export_scanned_page_assets = lambda *_args, **_kwargs: ([], [])
        request = {
            "documentId": "00000000-0000-4000-8000-000000000001",
            "runId": "00000000-0000-4000-8000-000000000002",
            "contentHash": "a" * 64,
            "configurationHash": profile.digest(),
            "pageStart": 1,
            "pageEnd": 1,
            "profile": {"ocr_confidence_policy": "required-v1"},
        }
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "fixture.pdf"
            source.write_bytes(b"%PDF-fixture")
            request_path = root / "request.json"
            request_path.write_text(json.dumps(request), encoding="utf-8")
            output = root / "out"
            with patch.dict(sys.modules, {"run_mineru": fake_run_mineru, "visual_asset_export": fake_assets}):
                self.assertEqual(_conversion_child(source, request_path, output), 0)
            manifest = json.loads((output / "manifest.json").read_text(encoding="utf-8"))
            sidecar = json.loads((output / "ocr-confidence.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["ocrConfidencePolicy"], "required-v1")
        self.assertEqual(sidecar["pages"][0]["items"][0]["source"], "OCR")
        self.assertEqual(sidecar["pages"][0]["items"][0]["confidenceStatus"], "OK")

    def test_converter_retains_parsed_pages_only_for_required_policy(self):
        from docling.datamodel.base_models import InputFormat
        from run_mineru import get_document_converter

        legacy = get_document_converter(do_ocr=False, force_backend_text=True)
        enabled = get_document_converter(do_ocr=False, force_backend_text=True, ocr_confidence_policy="required-v1")
        self.assertFalse(legacy.format_to_options[InputFormat.PDF].pipeline_options.generate_parsed_pages)
        self.assertTrue(enabled.format_to_options[InputFormat.PDF].pipeline_options.generate_parsed_pages)


if __name__ == "__main__":
    unittest.main()
