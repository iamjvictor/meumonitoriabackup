from __future__ import annotations

from pathlib import Path
import sys
import unittest

SCRIPT_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import list_numbers


class RestoreListNumbersTest(unittest.TestCase):
    def test_numbers_return_to_the_text_once_and_bullets_stay_out(self):
        from docling_core.types.doc import DoclingDocument

        document = DoclingDocument(name="book")
        group = document.add_list_group()
        document.add_list_item("Calcule o trabalho.", enumerated=True, marker="6.13", parent=group)
        document.add_list_item("Os sistemas", enumerated=False, marker="•", parent=group)
        document.add_list_item("5 Calcular a energia", enumerated=False, marker="", parent=group)
        document.add_text(label="text", text="Fim.")

        self.assertEqual(list_numbers.restore(document), 1)
        self.assertEqual(list_numbers.restore(document), 0)
        self.assertEqual([item.text for item in document.texts],
                         ["6.13 Calcule o trabalho.", "Os sistemas", "5 Calcular a energia", "Fim."])
        self.assertEqual(document.export_to_markdown().count("6.13"), 1)

    def test_document_without_lists(self):
        self.assertEqual(list_numbers.restore(object()), 0)


if __name__ == "__main__":
    unittest.main()
