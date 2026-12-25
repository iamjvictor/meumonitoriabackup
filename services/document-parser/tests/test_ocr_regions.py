from __future__ import annotations

from pathlib import Path
import sys
import unittest

SCRIPT_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import ocr_regions


def box(l, t, r, b):
    from docling_core.types.doc import BoundingBox, CoordOrigin

    return BoundingBox(l=l, t=t, r=r, b=b, coord_origin=CoordOrigin.TOPLEFT)


class MergeOverlappingTest(unittest.TestCase):
    def merge(self, *boxes):
        return [region.as_tuple() for region in ocr_regions.merge_overlapping([box(*item) for item in boxes])]

    def test_regions_apart_or_only_touching_are_left_alone(self):
        self.assertEqual(self.merge((0, 0, 10, 10), (10, 0, 20, 10), (0, 30, 10, 40)),
                         [(0, 0, 10, 10), (10, 0, 20, 10), (0, 30, 10, 40)])

    def test_overlapping_regions_become_one(self):
        self.assertEqual(self.merge((0, 0, 50, 5), (0, 10, 10, 60), (5, 40, 50, 90)), [(0, 0, 50, 5), (0, 10, 50, 90)])

    def test_a_grown_region_absorbs_what_it_now_covers(self):
        self.assertEqual(self.merge((0, 0, 10, 10), (0, 90, 100, 100), (40, 40, 50, 50), (5, 5, 60, 95)), [(0, 0, 100, 100)])

    def test_no_regions(self):
        self.assertEqual(self.merge(), [])


class DoclingPatchTest(unittest.TestCase):
    def test_docling_uses_the_merged_regions(self):
        from types import SimpleNamespace

        from docling.models.base_ocr_model import BaseOcrModel, OcrMode

        ocr_regions.install()
        installed = BaseOcrModel.get_ocr_rects
        ocr_regions.install()  # Installing twice must not wrap twice.
        self.assertIs(BaseOcrModel.get_ocr_rects, installed)

        # Two groups that do not touch, but whose rectangles overlap: an L and a block inside its corner.
        clusters = [SimpleNamespace(bbox=box(*item)) for item in ((0, 0, 40, 300), (0, 260, 300, 300), (100, 100, 300, 200))]
        page = SimpleNamespace(size=SimpleNamespace(width=400, height=400),
                               predictions=SimpleNamespace(layout=SimpleNamespace(clusters=clusters)))
        reader = type("Reader", (BaseOcrModel,), {"__call__": None, "get_options_type": None})
        model = reader.__new__(reader)
        model.options = SimpleNamespace(mode=OcrMode.LAYOUT_REGIONS)
        self.assertEqual(len(model._find_layout_ocr_rects(page)), 2)
        self.assertEqual(len(model.get_ocr_rects(page)), 1)

    def test_rapidocr_receives_the_lower_limit_unless_told_otherwise(self):
        from rapidocr import RapidOCR

        ocr_regions.install()
        reader = RapidOCR(params={"Global.log_level": "error"})
        import numpy as np

        blank = np.full((64, 64, 3), 255, dtype=np.uint8)
        reader(blank)
        self.assertEqual(reader.text_det.postprocess_op.box_thresh, ocr_regions.LINE_CONFIDENCE)
        reader(blank, box_thresh=0.5)
        self.assertEqual(reader.text_det.postprocess_op.box_thresh, 0.5)


if __name__ == "__main__":
    unittest.main()
