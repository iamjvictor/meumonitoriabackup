"""Formula stage: real PDF crops and a real child process, with a reader that answers by crop colour (no model)."""
import hashlib
import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))

from PIL import Image, ImageDraw
from docling_core.types.doc import BoundingBox, CoordOrigin
from pypdfium2 import PdfDocument

import formula_batch
from formula_batch import CROP_EXPANSION, CROP_SCALE, CropError, FormulaSettings, crop_formula, read_formulas, run_formula_batch
from knowledge_batch_runner import BatchCancelledError
from ocr_intervals import FileCheckpoints, IntervalError, ObjectCheckpoints

WIDTH, HEIGHT = 600, 800
COLOURS = {"red": (255, 0, 0), "green": (0, 255, 0), "blue": (0, 0, 255), "black": (0, 0, 0)}
# name -> (page, left, top, right, bottom), measured from the top of the page.
REGIONS = {"red": (1, 50, 100, 250, 140), "green": (1, 300, 600, 500, 640), "blue": (2, 50, 100, 250, 140), "black": (2, 0, 760, 120, 800)}

# Stands in for the model inside the child. The plan says what happens for each colour.
CHILD = """
import json, os, signal, sys, time
from pathlib import Path
sys.path.insert(0, {scripts!r})
import formula_batch
COLOURS = {colours!r}
root = Path({root!r})

def factory(settings):
    with (root / "loads.log").open("a") as log:
        log.write("load\\n")
    plan = json.loads((root / "plan.json").read_text())
    if plan.get("load") == "error":
        raise RuntimeError("model does not load")

    def read(image):
        pixel = image.getpixel((image.width // 2, image.height // 2))
        name = min(COLOURS, key=lambda key: sum(abs(a - b) for a, b in zip(COLOURS[key], pixel)))
        with (root / "calls.log").open("a") as log:
            log.write(name + "\\n")
        action = plan.get(name)
        if action == "kill":
            os.kill(os.getpid(), signal.SIGKILL)
        if action == "exit":
            os._exit(3)
        if action == "hang":
            time.sleep(60)
        if action == "error":
            raise RuntimeError("model error")
        if action == "empty":
            return "", 1
        if action == "truncated":
            return "x + x + x", settings.max_new_tokens
        return "tex-" + name, 7

    return read

raise SystemExit(formula_batch._child(*map(Path, sys.argv[1:4]), reader_factory=factory))
"""


def item(name, origin="TOPLEFT", **changes):
    page, left, top, right, bottom = REGIONS[name]
    if origin == "BOTTOMLEFT":
        top, bottom = HEIGHT - top, HEIGHT - bottom
    return {"formulaId": "f-" + hashlib.md5(name.encode()).hexdigest(), "pageNumber": page,
            "bbox": [float(v) for v in (left, top, right, bottom)], "coordOrigin": origin, **changes}


class MemoryObjects:
    """Create-only object store; `race` publishes another writer's result just before ours."""

    def __init__(self):
        self.stored, self.race = {}, None

    def get_output(self, key, _limit):
        return (self.stored[key], {}) if key in self.stored else None

    def create_output(self, key, contents, _metadata, _content_type):
        if self.race is not None:
            self.stored.setdefault(key, self.race(key, contents))
        if key in self.stored:
            raise FileExistsError(key)
        self.stored[key] = contents

    def is_precondition_failed(self, error):
        return isinstance(error, FileExistsError)


class FormulaBatchCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        pages = [Image.new("RGB", (WIDTH, HEIGHT), "white") for _ in range(2)]
        for name, (page, *box) in REGIONS.items():
            ImageDraw.Draw(pages[page - 1]).rectangle(box, fill=COLOURS[name])
        self.pdf = self.root / "livro.pdf"
        pages[0].save(self.pdf, save_all=True, append_images=pages[1:], resolution=72)
        self.hash = hashlib.sha256(self.pdf.read_bytes()).hexdigest()
        self.checkpoints = FileCheckpoints(self.root / "store")
        self.script = self.root / "child.py"
        self.script.write_text(CHILD.format(scripts=str(SCRIPTS), colours=COLOURS, root=str(self.root)))
        self.plan()

    def plan(self, **actions):
        (self.root / "plan.json").write_text(json.dumps(actions))

    def log(self, name="calls"):
        path = self.root / f"{name}.log"
        lines = path.read_text().split() if path.exists() else []
        path.unlink(missing_ok=True)
        return lines

    def run_batch(self, items, *, checkpoints=None, timeout=60, **options):
        return run_formula_batch(
            self.pdf, self.hash, items, checkpoints or self.checkpoints, timeout_seconds=timeout,
            command=lambda *paths: [sys.executable, str(self.script), *map(str, paths)], **options)

    def outcome(self, result):
        return [(r["formulaId"], r["status"], r["text"], r["reason"]) for r in result["items"]]

    def read(self, name):
        return (item(name)["formulaId"], "READ", f"tex-{name}", None)


class RunTests(FormulaBatchCase):
    def test_each_formula_gets_the_text_of_its_own_crop_in_the_requested_order(self):
        names = ["blue", "red", "black", "green"]
        result = self.run_batch([item(n, o) for n, o in zip(names, ("TOPLEFT", "BOTTOMLEFT") * 2)])
        self.assertEqual(self.outcome(result), [self.read(n) for n in names])
        self.assertEqual((result["status"], result["pending"], result["stopCode"], result["reusedCount"]), ("COMPLETED", [], None, 0))
        self.assertEqual((self.log(), self.log("loads")), (names, ["load"]))

    def test_same_region_with_two_identities_keeps_both(self):
        first = item("red")
        second = {**first, "formulaId": first["formulaId"] + "-2"}
        result = self.run_batch([first, second])
        self.assertEqual([r["formulaId"] for r in result["items"]], [first["formulaId"], second["formulaId"]])
        self.assertEqual([r["text"] for r in result["items"]], ["tex-red"] * 2)

    def test_repeating_returns_the_same_result_without_starting_a_process(self):
        items = [item("red"), item("blue")]
        first = self.run_batch(items)
        with patch.object(formula_batch.subprocess, "Popen", side_effect=AssertionError("não deveria abrir processo")):
            second = self.run_batch(items)
        self.assertEqual((second["items"], second["status"], second["reusedCount"]), (first["items"], "COMPLETED", 2))

    def test_no_formulas_is_complete_and_starts_nothing(self):
        result = self.run_batch([])
        self.assertEqual((result["status"], result["items"], self.log("loads")), ("COMPLETED", [], []))

    def test_dead_child_keeps_what_is_done_and_resumes_from_the_interrupted_formula(self):
        items = [item(n) for n in ("red", "green", "blue")]
        for action, code in (("kill", "BATCH_PROCESS_KILLED"), ("exit", "BATCH_PROCESS_FAILED")):
            with self.subTest(action):
                store = FileCheckpoints(self.root / action)
                self.plan(green=action)
                partial = self.run_batch(items, checkpoints=store)
                self.assertEqual(self.outcome(partial), [self.read("red")])
                self.assertEqual((partial["status"], partial["stopCode"]), ("PARTIAL", code))
                self.assertEqual(partial["pending"], [items[1]["formulaId"], items[2]["formulaId"]])
                self.assertEqual(partial["interruptedFormulaId"], items[1]["formulaId"])
                self.log()
                self.plan()
                resumed = self.run_batch(items, checkpoints=store)
                self.assertEqual(self.outcome(resumed), [self.read(n) for n in ("red", "green", "blue")])
                self.assertEqual((resumed["status"], resumed["reusedCount"], self.log()), ("COMPLETED", 1, ["green", "blue"]))

    def test_model_that_does_not_load_leaves_everything_pending(self):
        self.plan(load="error")
        result = self.run_batch([item("red"), item("blue")])
        self.assertEqual((result["items"], len(result["pending"]), result["stopCode"]), ([], 2, "BATCH_PROCESS_FAILED"))

    def wait_for_call(self, name):
        limit = time.monotonic() + 30
        path = self.root / "calls.log"
        while time.monotonic() < limit:
            if path.exists() and name in path.read_text().split():
                return
            time.sleep(0.02)

    def test_deadline_ends_the_child_and_the_next_call_continues(self):
        self.plan(green="hang")
        items = [item("red"), item("green")]
        # The clock only passes the deadline once the second formula is running, however slow the machine is.
        real, start = time.monotonic, time.monotonic()
        calls = self.root / "calls.log"

        def clock():
            hanging = calls.exists() and "green" in calls.read_text().split()
            return real() + (10_000 if hanging else 0)

        with patch.object(formula_batch.time, "monotonic", clock):
            partial = self.run_batch(items, timeout=1_000)
        self.assertLess(real() - start, 40)
        self.assertEqual((self.outcome(partial), partial["status"], partial["stopCode"]), ([self.read("red")], "PARTIAL", "BATCH_TIMEOUT"))
        self.log()
        self.plan()
        self.assertEqual(self.outcome(self.run_batch(items)), [self.read("red"), self.read("green")])
        self.assertEqual(self.log(), ["green"])

    def test_cancellation_raises_after_saving_and_ends_the_child(self):
        self.plan(green="hang")
        items, cancel, processes = [item("red"), item("green")], threading.Event(), []
        popen = formula_batch.subprocess.Popen

        def start(*args, **kwargs):
            processes.append(popen(*args, **kwargs))
            return processes[-1]

        watcher = threading.Thread(target=lambda: (self.wait_for_call("green"), cancel.set()))
        watcher.start()
        with patch.object(formula_batch.subprocess, "Popen", start), self.assertRaises(BatchCancelledError):
            self.run_batch(items, cancel_event=cancel)
        watcher.join()
        self.assertIsNotNone(processes[0].returncode)
        self.log()
        self.plan()
        self.assertEqual(self.run_batch(items)["reusedCount"], 1)
        self.assertEqual(self.log(), ["green"])

    def test_every_failure_is_reported_with_its_reason_and_the_rest_is_read(self):
        self.plan(red="empty", green="truncated", blue="error")
        items = [item(n) for n in ("red", "green", "blue", "black")]
        result = self.run_batch(items)
        self.assertEqual(self.outcome(result), [
            (items[0]["formulaId"], "FAILED", None, "EMPTY_TEXT"), (items[1]["formulaId"], "FAILED", None, "TRUNCATED"),
            (items[2]["formulaId"], "FAILED", None, "MODEL_ERROR"), self.read("black")])
        self.assertEqual(result["status"], "COMPLETED")
        # Only the model error may be transient, so only it runs again.
        self.log()
        self.plan()
        again = self.run_batch(items)
        self.assertEqual((self.log(), again["items"][2]["text"], again["reusedCount"]), (["blue"], "tex-blue", 3))

    def test_invalid_positions_fail_alone(self):
        def broken(index, **changes):
            return item("red", formulaId=f"f-{index:032x}", **changes)

        items = [
            broken(1, bbox=None), broken(2, bbox=[1, 2, 3]), broken(3, bbox=[1, float("nan"), 3, 4]), broken(4, coordOrigin=None),
            broken(5, bbox=[250, 100, 50, 140]), broken(6, bbox=[50, 140, 250, 100]), broken(7, bbox=[5000, 100, 5200, 140]),
            broken(8, pageNumber=0), broken(9, pageNumber=3), item("blue"),
        ]
        result = self.run_batch(items)
        self.assertEqual([r["reason"] for r in result["items"]], ["INVALID_BBOX"] * 6 + ["EMPTY_CROP"] + ["INVALID_PAGE"] * 2 + [None])
        self.assertEqual((self.outcome(result)[-1], self.log()), (self.read("blue"), ["blue"]))

    def test_page_that_cannot_be_opened_fails_alone(self):
        class BrokenPage:
            def __init__(self, path):
                self.pdf = PdfDocument(path)

            def __len__(self):
                return len(self.pdf)

            def __getitem__(self, index):
                if index == 0:
                    raise RuntimeError("Failed to load page.")
                return self.pdf[index]

            def close(self):
                self.pdf.close()

        with patch("pypdfium2.PdfDocument", BrokenPage):
            results = list(read_formulas(self.pdf, [item("red"), item("blue")], FormulaSettings(), reader_factory=lambda _: lambda _image: ("ok", 1)))
        self.assertEqual([(r["status"], r["reason"]) for r in results], [("FAILED", "RENDER_ERROR"), ("READ", None)])

    def test_another_region_or_setting_does_not_reuse_the_text(self):
        self.run_batch([item("red")])
        moved = item("blue", formulaId=item("red")["formulaId"])
        result = self.run_batch([moved])
        self.assertEqual((result["items"][0]["text"], result["reusedCount"]), ("tex-blue", 0))
        self.assertEqual(self.run_batch([item("red")], settings=FormulaSettings(dtype="float32"))["reusedCount"], 0)
        self.assertEqual(self.run_batch([item("red")], settings=FormulaSettings(num_threads=1))["reusedCount"], 1)

    def test_damaged_checkpoint_is_refused(self):
        self.run_batch([item("red")])
        saved = next(p for p in (self.root / "store").rglob("f-*") if p.suffix != ".lock")
        saved.write_bytes(saved.read_bytes().replace(b"tex-red", b"tex-bad"))
        with self.assertRaisesRegex(IntervalError, "CORRUPT"):
            self.run_batch([item("red")])

    def test_object_store_resumes_and_the_first_writer_wins(self):
        objects = MemoryObjects()
        store = ObjectCheckpoints(objects, prefix="livro")

        def other_writer(key, contents):
            key = key.removeprefix("livro/")
            body = contents.partition(b"\n")[2].replace(b"tex-red", b"tex-first")
            return formula_batch._digest(key, body) + b"\n" + body

        objects.race = other_writer
        self.assertEqual(self.run_batch([item("red")], checkpoints=store)["items"][0]["text"], "tex-first")
        objects.race = None
        result = self.run_batch([item("red"), item("blue")], checkpoints=store)
        self.assertEqual(([r["text"] for r in result["items"]], result["reusedCount"]), (["tex-first", "tex-blue"], 1))

    def test_invalid_request_is_refused_before_any_work(self):
        red = item("red")
        for items, message in (([red, red], "repetido"), ([{**red, "formulaId": "../x"}], "formulaId"),
                               ([{**red, "pageNumber": "1"}], "pageNumber"), ({}, "lista")):
            with self.subTest(message), self.assertRaisesRegex(ValueError, message):
                self.run_batch(items)
        for content_hash in ("abc", "0" * 64):
            with self.assertRaisesRegex(ValueError, "hash|Hash"):
                run_formula_batch(self.pdf, content_hash, [red], self.checkpoints, timeout_seconds=5)
        for options in ({"dtype": "int8"}, {"max_new_tokens": 0}, {"num_threads": True}):
            with self.subTest(options), self.assertRaises(ValueError):
                FormulaSettings(**options)
        self.assertEqual(self.log("loads"), [])


class CropTests(FormulaBatchCase):
    def test_crop_is_the_one_docling_gives_its_own_model_in_both_origins(self):
        from docling.backend.pypdfium2_backend import PyPdfiumDocumentBackend
        from docling.datamodel.base_models import InputFormat
        from docling.datamodel.document import InputDocument

        document = InputDocument(path_or_stream=self.pdf, format=InputFormat.PDF, backend=PyPdfiumDocumentBackend)
        pdf = PdfDocument(str(self.pdf))
        self.addCleanup(pdf.close)
        for name in ("red", "green", "blue"):
            for origin in ("TOPLEFT", "BOTTOMLEFT"):
                with self.subTest(name, origin=origin):
                    formula = item(name, origin)
                    left, top, right, bottom = formula["bbox"]
                    box = BoundingBox(l=left, t=top, r=right, b=bottom, coord_origin=CoordOrigin(origin))
                    page = document._backend.load_page(formula["pageNumber"] - 1)
                    expected = page.get_page_image(scale=CROP_SCALE, cropbox=box.expand_by_scale(CROP_EXPANSION, CROP_EXPANSION))
                    page.unload()
                    actual = crop_formula(pdf, formula)
                    self.assertEqual((actual.size, actual.tobytes()), (expected.size, expected.convert("RGB").tobytes()))

    def test_crop_at_the_corner_stays_inside_the_page(self):
        pdf = PdfDocument(str(self.pdf))
        self.addCleanup(pdf.close)
        image = crop_formula(pdf, item("black"))
        # 120x40 at the bottom-left corner: the margin only grows to the right and up.
        self.assertEqual(image.size, (round(120 * (1 + CROP_EXPANSION) * CROP_SCALE), round(40 * (1 + CROP_EXPANSION) * CROP_SCALE)))
        with self.assertRaises(CropError):
            crop_formula(pdf, item("black", pageNumber=9))


if __name__ == "__main__":
    unittest.main()
