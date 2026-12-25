"""Remote formula reading: real crops, fake HTTP or fake reader, no model and no network."""
import io
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).resolve().parents[1] / "scripts"), str(Path(__file__).resolve().parent)]

import remote_formulas
from latex_compare import LatexError, canonical, clean, same_formula
from knowledge_profile import KnowledgeProfile, build_pipeline_options
from remote_formulas import ReadError, decide, read_formulas, read_image
from test_deferred_formulas import build_document, run_child
from test_formula_batch import REGIONS, FormulaBatchCase, item

ENV = {"OPENROUTER_API_KEY": "test-key"}


class LatexCompareTests(unittest.TestCase):
    def test_formatting_differences_are_the_same_formula(self):
        for first, second in (
            (r"\mathrm{H_2O(l) + CH_3NH_2(aq)}", r"\text{H}_{2}\text{O}(\text{l}) + \text{CH}_3\text{NH}_2\text{(aq)}"),
            (r"\Delta S_{\mathrm{fus}}^{\ \circ}", r"\Delta S^\circ_{\text{fus}}"),
            (r"\left( \dfrac{a}{b} \right)", r"(\frac ab)"),
            (r"x = 1 \tag{5}", r"x = 1 \qquad (5)"),
            (r"k_1' [A]", r"k_{1}^{\prime}[\mathrm{A}]"),
            (r"\text{reação}", r"\text{rea\c{c}\~ao}"),
            (r"\begin{aligned} a &= b \\ &= c \end{aligned}", r"a = b \\ = c"),
        ):
            with self.subTest(first=first):
                self.assertTrue(same_formula(first, second), (canonical(first), canonical(second)))

    def test_content_differences_are_never_hidden(self):
        for first, second in (
            (r"OH^-", r"OH^+"), (r"x^{12}", r"x^12"), (r"\frac{a}{b}c", r"\frac{a}{bc}"), (r"a = b", r"a \approx b"),
            (r"A \rightleftharpoons B", r"A \rightarrow B"), (r"\Delta G_f", r"\Delta G_r"), (r"nR\ln x", r"nR1\ln x"),
            (r"0,20", r"0.20"), (r"\sqrt{a}b", r"\sqrt{ab}"), (r"C_V", r"C_v"), (r"\text{produtos}", r"\text{productos}"),
        ):
            with self.subTest(first=first):
                self.assertFalse(same_formula(first, second))

    def test_broken_latex_is_rejected(self):
        for broken in (r"\frac{a}", r"x_{2", r"x}", r"x^", "x\\"):
            with self.subTest(broken=broken), self.assertRaises(LatexError):
                canonical(broken)

    def test_clean_removes_only_wrappers(self):
        self.assertEqual(clean("```latex\n$$x + 1$$\n```"), "x + 1")
        self.assertEqual(clean(r"\[x\]"), "x")
        self.assertEqual(clean(r"9.101 (a) \(\Delta G\)"), r"9.101 (a) \Delta G")
        self.assertEqual(clean(r"a \\(b)"), r"a \\(b)")
        self.assertEqual(clean("$a$ e $b$"), "$a$ e $b$")


class DecideTests(unittest.TestCase):
    def test_majority_wins_and_everything_else_goes_to_review(self):
        self.assertEqual(decide(["x_1", "x_{1}"]), ("x_1", None))
        self.assertEqual(decide(["x_1", "x_2", "x_{2}"]), ("x_2", None))
        self.assertEqual(decide(["x_1", "x_2", "x_3"]), ("x_1", "DIVERGENT"))
        self.assertEqual(decide(["x_1"]), ("x_1", "SINGLE_READING"))
        self.assertEqual(decide([r"a \neq b", "a = b", r"a \ne b"]), (r"a \neq b", "RELATION_SIGN"))
        self.assertEqual(decide(["x_{", "x_{"]), ("x_{", "INVALID_LATEX"))
        self.assertEqual(decide(["x_{", "x_1"]), ("x_1", "DIVERGENT"))
        self.assertEqual(decide(["[?] = 1", "[?] = 1"])[1], "ILLEGIBLE_SYMBOL")


@patch.dict(os.environ, ENV)
class ReadFormulasTests(FormulaBatchCase):
    def run_with(self, answers, names=("red",)):
        """answers: name -> one entry per reading; an exception instance is raised."""
        from PIL import Image
        from test_formula_batch import COLOURS
        calls, lock = {}, threading.Lock()

        def read(png, key, _deadline):
            self.assertEqual(key, "test-key")
            image = Image.open(io.BytesIO(png))
            pixel = image.getpixel((image.width // 2, image.height // 2))
            name = min(COLOURS, key=lambda k: sum(abs(a - b) for a, b in zip(COLOURS[k], pixel)))
            with lock:
                calls.setdefault(name, []).append(image.width)
                answer = answers[name][len(calls[name]) - 1]
            if isinstance(answer, Exception):
                raise answer
            return answer

        return read_formulas(self.pdf, [item(name) for name in names], read=read), calls

    def test_two_equal_readings_use_two_sizes_and_stop(self):
        (result,), calls = self.run_with({"red": ["x_1", "x_{1}"]})
        self.assertEqual((result["status"], result["text"], result["reviewReason"]), ("READ", "x_1", None))
        self.assertEqual(len(calls["red"]), 2)
        self.assertAlmostEqual(calls["red"][1] / calls["red"][0], 2, places=1)

    def test_third_reading_settles_a_difference(self):
        (result,), calls = self.run_with({"red": ["x_1", "x_2", "x_2"]})
        self.assertEqual((result["text"], result["reviewReason"], len(calls["red"])), ("x_2", None, 3))

    def test_three_different_readings_go_to_review(self):
        (result,), _ = self.run_with({"red": ["x_1", "x_2", "x_3"]})
        self.assertEqual((result["status"], result["reviewReason"], result["readings"]), ("READ", "DIVERGENT", ["x_1", "x_2", "x_3"]))

    def test_failed_reading_is_replaced_and_total_failure_is_reported(self):
        results, _ = self.run_with({
            "red": [ReadError("HTTP_503"), "y", "y"], "green": [ReadError("HTTP_402")] * 3, "blue": ["z", ReadError("DEADLINE"), ReadError("DEADLINE")],
        }, ("red", "green", "blue"))
        self.assertEqual([(r["status"], r["text"], r["reason"], r["reviewReason"]) for r in results],
                         [("READ", "y", None, None), ("UNREAD", None, "HTTP_402", None), ("READ", "z", None, "SINGLE_READING")])

    def test_unusable_region_does_not_stop_the_others(self):
        broken = item("green", bbox=None)
        results = read_formulas(self.pdf, [broken, item("red")], read=lambda *_: "x")
        self.assertEqual([(r["status"], r["reason"]) for r in results], [("UNREAD", "INVALID_BBOX"), ("READ", None)])
        self.assertIsNone(results[0]["image"])

    def test_no_formula_needs_no_credential(self):
        with patch.dict(os.environ, {"OPENROUTER_API_KEY": ""}):
            self.assertEqual(read_formulas(self.pdf, []), [])
            with self.assertRaisesRegex(RuntimeError, "OPENROUTER_API_KEY"):
                read_formulas(self.pdf, [item("red")])


class RequestTests(unittest.TestCase):
    def call(self, *responses, budget=60):
        seen, queue = [], list(responses)

        def urlopen(request, timeout):
            seen.append(request)
            response = queue.pop(0)
            if isinstance(response, Exception):
                raise response
            return io.BytesIO(json.dumps(response).encode())

        with patch.object(remote_formulas.urllib.request, "urlopen", urlopen), patch.object(remote_formulas.time, "sleep"):
            try:
                return read_image(b"png", "test-key", remote_formulas.time.monotonic() + budget), seen
            except ReadError as error:
                return error.reason, seen

    @staticmethod
    def answer(text, finish="stop"):
        return {"choices": [{"finish_reason": finish, "message": {"content": text}}]}

    @staticmethod
    def http(code):
        return urllib.error.HTTPError("u", code, "x", {}, io.BytesIO(b"{}"))

    def test_request_keeps_the_privacy_and_reasoning_settings(self):
        text, (request,) = self.call(self.answer("$x$"))
        body = json.loads(request.data)
        self.assertEqual(text, "x")
        self.assertEqual(body["model"], "deepseek/deepseek-v4.1-flash")
        self.assertEqual(body["provider"], {"zdr": True, "data_collection": "deny"})
        self.assertEqual((body["reasoning"], body["temperature"]), ({"effort": "none"}, 0))

    def test_only_transient_failures_are_retried(self):
        for responses, expected, calls in (
            ((self.http(503), {"error": {}}, self.answer("x")), "x", 3),
            ((TimeoutError(), self.answer("x")), "x", 2),
            ((self.http(429),) * 3, "HTTP_429", 3),
            ((self.http(402),), "HTTP_402", 1),
            ((self.answer("x + x", "length"),), "TRUNCATED", 1),
            ((self.answer(""),) * 3, "EMPTY_TEXT", 3),
        ):
            with self.subTest(expected=expected):
                result, seen = self.call(*responses)
                self.assertEqual((result, len(seen)), (expected, calls))
        self.assertEqual(self.call(budget=0), ("DEADLINE", []))


class BatchIntegrationTests(unittest.TestCase):
    def run_stage(self, *outcomes):
        def fake(_path, records):
            return [{"record": record, "image": b"png-" + str(index).encode(), "durationMs": 1, "failures": [], "readings": [text] if text else [],
                     "text": text, "status": "READ" if text else "UNREAD", "reason": None if text else "HTTP_402", "reviewReason": review}
                    for index, (record, (text, review)) in enumerate(zip(records, outcomes, strict=True))]
        with patch.dict(os.environ, ENV), patch.object(remote_formulas, "read_formulas", fake):
            return run_child(build_document(), formula_stage="openrouter-v1")

    def test_read_text_reaches_every_export_and_counts(self):
        manifest, layout, markdown, exported = self.run_stage((r"PV = nRT", None), (r"K_c", "DIVERGENT"))
        self.assertEqual(manifest["deferredFormulas"]["items"], [])
        self.assertNotIn("formula-deferred", markdown)
        self.assertIn("$$PV = nRT$$", markdown)
        self.assertEqual([t["text"] for t in exported["texts"] if t["label"] == "formula"], ["PV = nRT", "K_c"])
        formulas = [e for p in layout["pages"] for e in p["elements"] if e["type"] == "FORMULA"]
        self.assertEqual([e["text"] for e in formulas], ["PV = nRT", "K_c"])
        first, second = manifest["formulaReadings"]["items"]
        self.assertEqual([first["externalIndex"], second["externalIndex"]], [e["externalIndex"] for e in formulas])
        self.assertEqual((first["candidates"], second["reviewReason"], second["candidates"]), ([], "DIVERGENT", ["K_c"]))
        self.assertEqual(manifest["pages"][0]["characterCount"], sum(len(e["text"] or "") for e in layout["pages"][0]["elements"]))

    def test_unread_formula_keeps_its_marker_and_blocks_publication(self):
        manifest, layout, markdown, _ = self.run_stage(("PV = nRT", None), (None, None))
        (pending,) = manifest["deferredFormulas"]["items"]
        self.assertEqual(markdown.count("formula-deferred:"), 1)
        element = next(e for p in layout["pages"] for e in p["elements"] if e.get("formulaId"))
        self.assertEqual((element["formulaId"], element["text"]), (pending["formulaId"], ""))
        self.assertEqual(manifest["formulaReadings"]["items"][1]["reason"], "HTTP_402")

    def test_missing_credential_stops_before_converting(self):
        with patch.dict(os.environ, {"OPENROUTER_API_KEY": ""}), self.assertRaisesRegex(RuntimeError, "OPENROUTER_API_KEY"):
            run_child(build_document(), formula_stage="openrouter-v1")

    def test_crops_are_written_where_the_manifest_points(self):
        record = {"formulaId": "f-" + "a" * 32, "pageNumber": 1, "externalIndex": 3, "bbox": None, "coordOrigin": None}
        result = {"record": record, "image": b"png", "status": "READ", "reason": None, "reviewReason": None, "failures": [], "readings": ["x"], "durationMs": 1}
        with tempfile.TemporaryDirectory() as temp:
            entry = remote_formulas.write_evidence(Path(temp), [result])["items"][0]
            self.assertEqual((Path(temp) / entry["imagePath"]).read_bytes(), b"png")

    def test_profile_skips_the_local_model(self):
        profile = KnowledgeProfile(formula_stage="openrouter-v1")
        self.assertFalse(build_pipeline_options(profile).do_formula_enrichment)
        self.assertEqual(len({KnowledgeProfile().digest(), KnowledgeProfile(formula_stage="deferred-v1").digest(), profile.digest()}), 3)


del FormulaBatchCase

if __name__ == "__main__":
    unittest.main()
