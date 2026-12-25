"""Paragraphs with math: real crops, fake reader, no network."""
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).resolve().parents[1] / "scripts"), str(Path(__file__).resolve().parent)]

import inline_math
from inline_math import candidates, decide, facts, problem, read_paragraphs, tidy
from remote_formulas import ReadError
from test_formula_batch import FormulaBatchCase, item

OCR = "a energia média de cada grau de liberdade de uma molécula a uma temperatura T é igual a kT. Nessa expressão simples"
GOOD = r"a energia média de cada grau de liberdade de uma molécula a uma temperatura $T$ é igual a $\frac{1}{2}kT$. Nessa expressão simples"


def paragraph(text, label="text", *regions):
    from docling_core.types.doc import BoundingBox, CoordOrigin

    prov = []
    for region in regions or (item("red"),):
        l, t, r, b = region["bbox"]
        prov.append(SimpleNamespace(page_no=region["pageNumber"], bbox=BoundingBox(l=l, t=t, r=r, b=b, coord_origin=CoordOrigin(region["coordOrigin"]))))
    return SimpleNamespace(label=label, text=text, prov=prov, self_ref="#/texts/0")


class DecideTests(unittest.TestCase):
    def test_lost_fraction_returns_when_two_readings_agree(self):
        self.assertEqual(decide(OCR, [GOOD, GOOD.replace("$T$", "T")]), (GOOD, None))

    def test_readings_that_disagree_on_a_number_never_replace_the_text(self):
        self.assertEqual(decide(OCR, [GOOD, GOOD.replace("{1}{2}", "{3}{2}")]), (None, "DIVERGENT"))
        self.assertEqual(decide(OCR, [GOOD]), (None, "SINGLE_READING"))
        self.assertEqual(decide(OCR, [GOOD.replace("{1}{2}", "{3}{2}"), GOOD, GOOD]), (GOOD, None))

    def test_invented_translated_or_summarized_text_is_refused(self):
        for reading in ("the average energy of each degree of freedom is $\\frac{1}{2}kT$", "a energia é $\\frac{1}{2}kT$", ""):
            with self.subTest(reading=reading):
                self.assertEqual(decide(OCR, [reading, reading]), (None, "WORDS_DIFFER"))

    def test_line_lost_by_the_ocr_needs_two_readings_with_the_same_words(self):
        longer = GOOD + ", qualquer nitrogênio presente é liberado como $N_2$, a menos que especifiquemos"
        self.assertEqual(decide(OCR, [longer, longer]), (longer, None))
        self.assertEqual(decide(OCR, [longer, GOOD + ", qualquer oxigênio ausente aparece como $N_2$, exceto quando informado"]), (None, "WORDS_ADDED"))
        self.assertEqual(decide("Trabalho = força", [longer, longer]), (None, "WORDS_DIFFER"))

    def test_unusable_answers_are_refused(self):
        self.assertEqual(problem(OCR, GOOD.replace("kT", "[?]")), "ILLEGIBLE_SYMBOL")
        self.assertEqual(problem(OCR, GOOD + " $"), "INVALID_LATEX")
        self.assertEqual(problem(OCR, GOOD.replace("{2}", "{2")), "INVALID_LATEX")

    def test_facts_ignore_formatting_and_keep_content(self):
        self.assertEqual(facts(r"$2,48 \text{ kJ·mol}^{-1}$ a $25^\circ$C"), facts(r"$2,48$ $\mathrm{kJ\cdot mol^{-1}}$ a $25^{\circ}\text{C}$"))
        for other in (r"$2,43$ kJ", r"$-2,48$ kJ", r"$\frac{2}{48}$ kJ"):
            with self.subTest(other=other):
                self.assertNotEqual(facts(r"$2,48$ kJ"), facts(other))

    def test_tidy_removes_only_wrappers(self):
        self.assertEqual(tidy("```\n**6.11** Calor\n\\(x\\) e $$y$$\n```"), "6.11 Calor $x$ e $y$")
        self.assertEqual(tidy("uma subs- tância não-metal, de 3 - 2 mol"), "uma substância não-metal, de 3 - 2 mol")


class ReadParagraphsTests(FormulaBatchCase):
    def run_with(self, items, answers):
        calls, queue = [], list(answers)

        def read(png, _key, _deadline):
            calls.append(png)
            answer = queue.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

        with patch.dict(os.environ, {"OPENROUTER_API_KEY": "test-key"}):
            return read_paragraphs(self.pdf, items, read=read), calls

    def test_only_paragraphs_with_math_are_sent(self):
        items = [paragraph(OCR), paragraph("Sadi Carnot ajudou a estabelecer as bases da termodinâmica."), paragraph("kT"),
                 paragraph(OCR, "formula"), paragraph("6.5 Calcule a energia de 2 mol de gás", "list_item"),
                 paragraph("uma relação quantitativa simples entre Cp e Cy para um gás"), paragraph("6.9 As transferências de calor. Os gases e a vida")]
        self.assertEqual(candidates(SimpleNamespace(texts=items)), [items[0], items[4], items[5]])

    def test_accepted_reading_replaces_the_text_and_refused_keeps_the_ocr(self):
        accepted, refused = paragraph(OCR), paragraph(OCR)
        (first,), calls = self.run_with([accepted], [GOOD, GOOD])
        self.assertEqual(len(calls), 2)
        (second,), _ = self.run_with([refused], [ReadError("HTTP_503")] * 3)
        summary = inline_math.apply([first, second])
        self.assertEqual((accepted.text, refused.text), (GOOD, OCR))
        self.assertEqual((summary["replaced"], [entry["reason"] for entry in summary["kept"]]), (1, ["HTTP_503"]))

    def test_paragraph_split_in_two_regions_is_joined(self):
        head, tail = GOOD[:40] + "molé-", "cula" + GOOD[40:]
        whole = GOOD[:40] + "molécula" + GOOD[40:]
        (result,), calls = self.run_with([paragraph(OCR[:40] + "molécula" + OCR[40:], "text", item("red"), item("green"))], [head, tail] * 2)
        self.assertEqual((result["text"], len(calls)), (whole, 4))

    def test_nothing_to_read_needs_no_credential(self):
        self.assertEqual(read_paragraphs(self.pdf, []), [])


if __name__ == "__main__":
    unittest.main()
