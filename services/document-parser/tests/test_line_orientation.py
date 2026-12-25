from __future__ import annotations

from pathlib import Path
import sys
import unittest

SCRIPT_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import line_orientation
from line_orientation import choose_orientation


class ChooseOrientationTest(unittest.TestCase):
    def choose(self, labels, scores):
        originals = [f"line{index}" for index in range(len(labels))]
        rotated = [name + "-turned" if "180" in label and value > 0.9 else name for name, (label, value) in zip(originals, labels)]
        self.read = []

        def score(lines):
            self.read.append(list(lines))
            return [scores[line] for line in lines]

        return choose_orientation(originals, rotated, labels, 0.9, score)

    def test_upright_line_wrongly_flagged_keeps_its_position(self):
        # Real scores of page 37 of the book: noise 0.652 when turned, 0.995 when left alone.
        self.assertEqual(self.choose([("180", 0.97)], {"line0": 0.995, "line0-turned": 0.652}), ["line0"])

    def test_line_that_really_is_upside_down_is_still_turned(self):
        self.assertEqual(self.choose([("180", 0.99)], {"line0": 0.575, "line0-turned": 0.99}), ["line0-turned"])

    def test_each_line_is_decided_on_its_own_and_order_is_preserved(self):
        labels = [("0", 0.99), ("180", 0.95), ("180", 0.5), ("180", 0.99)]
        scores = {"line1": 0.9, "line1-turned": 0.6, "line3": 0.5, "line3-turned": 0.9}
        self.assertEqual(self.choose(labels, scores), ["line0", "line1", "line2", "line3-turned"])
        self.assertEqual(self.read, [["line1", "line3"], ["line1-turned", "line3-turned"]])

    def test_a_tie_does_not_turn_the_line(self):
        self.assertEqual(self.choose([("180", 0.99)], {"line0": 0.0, "line0-turned": 0.0}), ["line0"])

    def test_nothing_is_read_twice_without_suspects(self):
        self.assertEqual(self.choose([("0", 0.99), ("180", 0.9)], {}), ["line0", "line1"])
        self.assertEqual(self.read, [])


class RapidOcrPatchTest(unittest.TestCase):
    """Uses the installed RapidOCR with its bundled models: breaks if an upgrade changes the corrected step."""

    @classmethod
    def setUpClass(cls):
        import numpy as np
        from PIL import Image, ImageDraw, ImageFont
        from rapidocr import RapidOCR

        line_orientation.install()
        line_orientation.install()  # Installing twice must not wrap twice.
        cls.engine = RapidOCR(params={"Global.log_level": "error"})
        image = Image.new("RGB", (1200, 60), "white")
        ImageDraw.Draw(image).text((10, 10), "a entalpia total da reacao e a soma dos passos", fill="black", font=ImageFont.load_default(36))
        cls.line = np.array(image)

    def read(self, line, label):
        classifier = self.engine.text_cls
        import cv2

        class Always:
            cls_thresh = 0.9

            def __call__(self, images):
                turned = [cv2.rotate(image, cv2.ROTATE_180) if label == "180" else image for image in images]
                return type("Output", (), {"img_list": turned, "cls_res": [(label, 0.99)] * len(images), "elapse": 0.0})()

        self.engine.text_cls = Always()
        try:
            return self.engine(line, use_det=False, use_cls=True, use_rec=True).txts[0]
        finally:
            self.engine.text_cls = classifier

    def test_wrong_rotation_no_longer_reaches_the_text(self):
        self.assertIn("entalpia total", self.read(self.line, "180"))

    def test_upside_down_line_is_still_corrected(self):
        self.assertIn("entalpia total", self.read(self.line[::-1, ::-1].copy(), "180"))


if __name__ == "__main__":
    unittest.main()
