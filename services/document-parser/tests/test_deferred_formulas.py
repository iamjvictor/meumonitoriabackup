"""Text-only batches: unread formulas are identified, marked in place and never dropped (no models loaded)."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from docling_core.types.doc import BoundingBox, CoordOrigin, DocItemLabel, DoclingDocument, ProvenanceItem, Size

import run_mineru
from deferred_formulas import collect, export_markdown
from knowledge_batch_runner import _conversion_child
from knowledge_profile import KnowledgeProfile, build_pipeline_options

HASH = "a" * 64


def build_document(*, formulas=True, read=False):
    document = DoclingDocument(name="livro")
    for page in (1, 2):
        document.add_page(page_no=page, size=Size(width=600, height=800))

    def add(label, text, page, top, orig=None):
        bbox = BoundingBox(l=50, t=top, r=300, b=top - 20, coord_origin=CoordOrigin.BOTTOMLEFT)
        document.add_text(label=label, text=text, orig=orig if orig is not None else text,
                          prov=ProvenanceItem(page_no=page, bbox=bbox, charspan=(0, len(text))))

    add(DocItemLabel.TEXT, "Antes da primeira.", 1, 700)
    if formulas:
        add(DocItemLabel.FORMULA, "P V" if read else "", 1, 650, "P V = n R T")
    add(DocItemLabel.TEXT, "Entre as duas.", 1, 600)
    if formulas:
        # Docling prints no marker at all when OCR saw nothing inside the formula.
        add(DocItemLabel.FORMULA, "K_c" if read else "", 1, 550, "")
    add(DocItemLabel.TEXT, "Segunda página sem fórmula.", 2, 700)
    return document


def run_child(document, **profile):
    seen = []

    class Converter:
        def convert(self, *_args, **_kwargs):
            return SimpleNamespace(status=SimpleNamespace(value="success"), errors=[], document=document, pages=[])

    fake = ModuleType("run_mineru")
    fake.get_document_converter = lambda **kwargs: seen.append(kwargs["knowledge_profile"]) or Converter()
    fake.normalize_content_list = run_mineru.normalize_content_list
    assets = ModuleType("visual_asset_export")
    assets.export_visual_assets = lambda *_a: ([], [])
    assets.export_scanned_page_assets = lambda *_a, **_k: ([], [])
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        (root / "in.pdf").write_bytes(b"%PDF-fixture")
        (root / "request.json").write_text(json.dumps({"contentHash": HASH, "pageStart": 1, "pageEnd": 2, "profile": profile}))
        with patch.dict(sys.modules, {"run_mineru": fake, "visual_asset_export": assets}):
            _conversion_child(root / "in.pdf", root / "request.json", root / "out")
        out = root / "out"
        return (json.loads((out / "manifest.json").read_text()), json.loads((out / "layout.json").read_text()),
                (out / "document.md").read_text(), json.loads((out / "document.json").read_text()))


class DeferredFormulaTests(unittest.TestCase):
    def test_batch_records_every_formula_in_order_and_marks_its_position(self):
        manifest, layout, markdown, exported = run_child(build_document(), formula_stage="deferred-v1")
        items = manifest["deferredFormulas"]["items"]
        self.assertEqual([(i["pageNumber"], i["orderOnPage"], i["ocrText"]) for i in items], [(1, 1, "P V = n R T"), (1, 2, None)])
        self.assertEqual((items[0]["bbox"], items[0]["coordOrigin"]), ([50.0, 650.0, 300.0, 630.0], "BOTTOMLEFT"))
        first, second = (f"<!-- formula-deferred:{i['formulaId']} -->" for i in items)
        self.assertEqual(markdown.split("\n\n"), ["Antes da primeira.", first, "Entre as duas.", second, "Segunda página sem fórmula."])
        elements = {e["externalIndex"]: e for p in layout["pages"] for e in p["elements"]}
        for item in items:
            element = elements[item["externalIndex"]]
            # Empty text keeps the existing publication gate closed until the formula is read.
            self.assertEqual((element["type"], element["text"], element["formulaId"]), ("FORMULA", "", item["formulaId"]))
        self.assertEqual([t["text"] for t in exported["texts"] if t["label"] == "formula"], ["", ""])

    def test_identity_is_stable_and_bound_to_file_and_region(self):
        first = [record for record, _ in collect(build_document(), HASH)]
        self.assertEqual(first, [record for record, _ in collect(build_document(), HASH)])
        self.assertEqual(len({record["formulaId"] for record in first}), 2)
        self.assertNotEqual(first[0]["formulaId"], collect(build_document(), "b" * 64)[0][0]["formulaId"])

    def test_same_region_twice_keeps_two_identities(self):
        document = build_document()
        formulas = [item for item in document.texts if item.label == DocItemLabel.FORMULA]
        formulas[1].prov[0].bbox = formulas[0].prov[0].bbox.model_copy()
        found = collect(document, HASH)
        self.assertEqual(found[1][0]["formulaId"], found[0][0]["formulaId"] + "-2")
        self.assertEqual(export_markdown(document, found).count("formula-deferred:"), 2)

    def test_no_formula_and_already_read_formula_leave_nothing_pending(self):
        for document in (build_document(formulas=False), build_document(read=True)):
            expected = document.export_to_markdown()
            manifest, _, markdown, _ = run_child(document, formula_stage="deferred-v1")
            self.assertEqual(manifest["deferredFormulas"]["items"], [])
            self.assertEqual(markdown, expected)

    def test_formula_without_page_fails_instead_of_disappearing(self):
        document = build_document()
        next(item for item in document.texts if item.label == DocItemLabel.FORMULA).prov = []
        with self.assertRaisesRegex(ValueError, "sem página"):
            collect(document, HASH)

    def test_disabled_option_keeps_current_output(self):
        manifest, layout, markdown, _ = run_child(build_document())
        self.assertNotIn("deferredFormulas", manifest)
        self.assertFalse(any("formulaId" in e for p in layout["pages"] for e in p["elements"]))
        self.assertEqual(markdown, build_document().export_to_markdown())

    def test_profile_option_is_off_by_default_and_changes_the_digest_only_when_on(self):
        default, deferred = KnowledgeProfile(), KnowledgeProfile(formula_stage="deferred-v1")
        self.assertEqual(default.digest(), "7aeb530ea42649d75fed380eea701fb7b5a7102cfd2e925faf02f9355fcd966d")
        self.assertNotEqual(default.digest(), deferred.digest())
        self.assertTrue(build_pipeline_options(default).do_formula_enrichment)
        options = build_pipeline_options(deferred)
        self.assertFalse(options.do_formula_enrichment)
        self.assertTrue(options.do_ocr and options.do_table_structure)
        with patch.dict("os.environ", {"KNOWLEDGE_FORMULA_STAGE": "deferred-v1"}):
            self.assertEqual(KnowledgeProfile.from_env(), deferred)
        for invalid in ({"formula_stage": "x"}, {"formula_stage": "deferred-v1", "do_formula_enrichment": False}):
            with self.assertRaises(ValueError):
                KnowledgeProfile(**invalid)


if __name__ == "__main__":
    unittest.main()
