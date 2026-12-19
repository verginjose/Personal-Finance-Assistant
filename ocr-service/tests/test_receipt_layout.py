import json
from decimal import Decimal
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
from receipt_layout import reconstruct_receipt, combine_pages
from receipt_amount import extract_amount_exact
from receipt_parser import parse_document, classify_expense, currency_for_amount
from document_parser import parse_file_text
from category_search import CategorySearch


def box(text, x, y, width=80, confidence=.99):
    return {"text": text, "confidence": confidence,
            "bbox": [[x, y], [x + width, y], [x + width, y + 12], [x, y + 12]]}


def ocr(*lines):
    return {"full_text": "\n".join(line["text"] for line in lines), "lines": list(lines)}


class ReceiptLayoutTests(unittest.TestCase):
    def test_tax_inclusive_total_beats_mrp_and_preserves_evidence(self):
        for label in ("Total (incl. GST)", "Grand Total inclusive of GST", "Total including tax"):
            text = reconstruct_receipt(ocr(box("MRP 250.00", 0, 10),
                                           box(label, 0, 30), box("126.00", 240, 30)))
            doc = parse_file_text(text)
            self.assertEqual(doc["evidence"]["amount_line"], label + " 126.00")
            self.assertEqual(doc["amount"], 126.0)
            self.assertNotIn("amount", doc["reviewFields"])
        self.assertIsNone(extract_amount_exact("Total excluding GST 120.00")[0])
        self.assertEqual(extract_amount_exact("Total 126.00 (incl GST)\nMRP 250.00")[0], Decimal("126.00"))

    def test_tax_summary_requires_printed_support_to_replace_a_subtotal(self):
        summary = ("Total Taxable Value 120.00\nTAX CODE RATE TAX AMOUNT\n"
                   "CGST A 120.00 2.50% 3.00\nSGST B 120.00 2.50% 3.00\n"
                   "Total Tax Value 6.00\nTotal 120.00")
        conflict = parse_file_text(summary)
        self.assertEqual(conflict["amount"], 120.0)
        self.assertIn("amount_tax_mismatch", conflict["warnings"])
        self.assertIn("amount", conflict["reviewFields"])
        corrected = parse_file_text(summary + "\nTender\nRounded off Amount\n126.00")
        self.assertEqual(corrected["evidence"]["amount_decimal"], "126.00")
        self.assertEqual(corrected["evidence"]["amount_source"], "tax_summary_reconciled")
        self.assertIn("amount", corrected["reviewFields"])
        split = parse_file_text("Taxable Amount 120.00\nCGST 3.00\nSGST 3.00\n"
                                "Total 3.00\nAmount Paid INR 126.00")
        self.assertEqual(split["amount"], 126.0)
        self.assertIn("amount", split["reviewFields"])

    def test_missing_total_is_calculated_only_for_complete_tax_summaries(self):
        for taxes in ("CGST 0.01\nSGST 0.01", "CGST\n0.01\nUTGST\n0.01",
                      "IGST 0.02", "CGST 0.01\nSGST 0.01\nTotal GST 0.02",
                      "CGST @ 10%\n0.01\nSGST @ 10%\n0.01"):
            with self.subTest(taxes=taxes):
                doc = parse_file_text("Taxable Amount\n0.10\n" + taxes + "\nGrand Total")
                self.assertEqual(doc["evidence"]["amount_decimal"], "0.12")
                self.assertEqual(doc["evidence"]["amount_source"], "tax_summary_calculated")
                self.assertIn("amount", doc["reviewFields"])
        for taxes in ("CGST 3.00", "CGST 3.00\nCGST 3.00\nSGST 3.00",
                      "Total GST 6.00\nDiscount", "Taxable Amount 100.00\nTotal Tax 5.00"):
            self.assertIsNone(extract_amount_exact("Taxable Amount 120.00\n" + taxes + "\nTotal")[0])

    def test_tax_mismatch_preserves_printed_amount_and_flags_review(self):
        summary = "Taxable Amount INR 100.00\nCGST @ 2.5% 2.50\nSGST @ 2.5% 2.50\n"
        doc = parse_file_text(summary + "Total 115.00\nRounded off Amount 105.00")
        self.assertEqual(doc["amount"], 115.0)
        self.assertIn("amount", doc["reviewFields"])
        self.assertIn("amount_tax_mismatch", doc["warnings"])
        adjusted = parse_file_text(summary + "Shipping 10.00\nTotal 115.00")
        self.assertNotIn("amount", adjusted["reviewFields"])

    def test_gstin_number_is_currency_evidence_only_with_a_valid_format(self):
        for label in ("GSTIN No.", "GSTIN NO:", "GSTIN:"):
            doc = parse_file_text("Shop\n" + label + " 27AABCT1234F1Z5\nTotal 100.00")
            self.assertEqual(doc["currency"], "INR")
            self.assertEqual(doc["evidence"]["currency_source"], "tax_identifier")
            self.assertNotIn("currency", doc["reviewFields"])
        self.assertIn("currency", parse_file_text("Shop\nGSTIN No. 123\nTotal 100.00")["reviewFields"])

    def test_tax_summary_read_after_total_does_not_override_payment(self):
        result = ocr(box("Total", 0, 90), box("126.00", 240, 90),
                     box("Total Taxable Value", 0, 30), box("120.00", 240, 30),
                     box("Total CGST", 0, 50), box("3.00", 240, 50),
                     box("Total SGST", 0, 70), box("3.00", 240, 70))
        text = reconstruct_receipt(result)
        self.assertIn("Total Taxable Value 120.00", text)
        self.assertEqual(extract_amount_exact(text),
                         (Decimal("126.00"), "Total 126.00", "total_line"))

    def test_tax_components_alone_are_not_a_bill(self):
        for label in ("Total Taxable Value", "Taxable Amount", "CGST", "Total IGST", "Total Tax Value"):
            for separator in (" ", "\n"):
                with self.subTest(label=label, separator=separator):
                    text = label + separator + "120.00\nTotal"
                    self.assertIsNone(extract_amount_exact(text)[0])

    def test_rounded_payment_is_reviewed_when_total_is_unreadable(self):
        for separator in (" ", "\n"):
            text = ("Store\nMRP 250.00\nTotal Taxable Value 120.00\n"
                    "Total Tax Value 6.00\nRounded off Amount" + separator)
            doc = parse_file_text(text + "126.00")
            self.assertEqual(doc["amount"], 126.0)
            self.assertIn("amount", doc["reviewFields"])
            self.assertIsNone(extract_amount_exact("Rounded off Amount" + separator + "0.12")[0])
            self.assertEqual(extract_amount_exact(text + "126.00\nTotal 125.99")[0], Decimal("125.99"))

    def test_columns_are_joined_without_reordering_unrelated_text(self):
        result = ocr(box("Acme Cafe", 0, 0),
                     box("Idly", 0, 30), box("Dosa", 0, 50),
                     box("Total", 0, 70), box("40.00", 200, 30),
                     box("60.00", 200, 50), box("100.00", 200, 70))
        text = reconstruct_receipt(result)
        self.assertEqual(text, "Acme Cafe\nIdly 40.00\nDosa 60.00\nTotal 100.00")
        doc = parse_file_text(text)
        self.assertEqual(doc["amount"], 100.0)
        self.assertEqual(doc["evidence"]["layout_merged_rows"], 3)
        self.assertIn("Idly", doc["evidence"]["items"])

    def test_low_confidence_amount_requires_review(self):
        result = ocr(box("Acme Cafe", 0, 0), box("Total 80.00", 0, 40, confidence=.5))
        doc = parse_file_text(reconstruct_receipt(result))
        self.assertIn("amount", doc["reviewFields"])
        self.assertIn("amount_low_ocr_confidence", doc["warnings"])

    def test_low_confidence_cell_does_not_merge(self):
        result = ocr(box("Total", 0, 40), box("80.00", 200, 40, confidence=.5))
        text = reconstruct_receipt(result)
        self.assertEqual(text, result["full_text"])
        self.assertEqual(text.merged_rows, 0)
        self.assertIn("80.00", text.uncertain_lines)
        self.assertIn("amount", parse_file_text(text)["reviewFields"])

    def test_misaligned_or_invalid_coordinates_do_not_invent_a_row(self):
        result = ocr(box("Total", 0, 40), box("80.00", 200, 60))
        self.assertEqual(reconstruct_receipt(result), result["full_text"])
        result["lines"][1]["bbox"] = [[0, 0]]
        self.assertEqual(reconstruct_receipt(result), result["full_text"])

    def test_scanned_pages_keep_review_metadata(self):
        text = reconstruct_receipt(ocr(box("Total 80.00", 0, 40, confidence=.5)))
        combined = combine_pages(["Acme Cafe", text])
        self.assertIn("amount", parse_file_text(combined)["reviewFields"])

    def test_decimal_reconciliation_and_indian_grouping(self):
        self.assertEqual(extract_amount_exact("Subtotal 0.10\nTax 0.20\nTotal")[0], Decimal("0.30"))
        self.assertEqual(extract_amount_exact("Grand Total INR 1,23,456.78")[0], Decimal("123456.78"))
        doc, evidence, _ = parse_document("Total INR 0.30")
        self.assertEqual(evidence["amount_decimal"], "0.30")
        self.assertEqual(doc["amount"], .30)  # legacy adapter remains numeric

    def test_weak_amount_label_is_ranked_but_reviewed(self):
        doc = parse_file_text("Acme Cafe\nReference 9999.99\nAmount 20.00")
        self.assertEqual(doc["amount"], 20.0)
        self.assertIn("amount", doc["reviewFields"])

    def test_explicit_currency_on_total_beats_other_currency_mentions(self):
        self.assertEqual(currency_for_amount("USD account\nGrand Total EUR 12.50",
                                             "Grand Total EUR 12.50"),
                         ("EUR", "explicit_code", False))
        doc = parse_file_text("Acme Cafe\nUSD and EUR accepted\nGrand Total 12.50")
        self.assertIn("currency_conflict", doc["warnings"])
        self.assertIn("currency", doc["reviewFields"])

    def test_merchant_evidence_beats_incidental_product_category(self):
        self.assertEqual(classify_expense("Acme Supermarket Coffee",
                                         vendor="Acme Supermarket", items=["Coffee"]),
                         "GROCERIES")

    def test_character_ngram_fallback_has_margin_and_exclusion(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "examples.json"
            path.write_text(json.dumps([
                {"id": "a", "category": "ELECTRONICS", "text": "electrosonics"},
                {"id": "b", "category": "GROCERIES", "text": "vegetables"},
            ]))
            search = CategorySearch(path, {"ELECTRONICS", "GROCERIES"})
            category, evidence = search.search("electrosomics")
            self.assertEqual(category, "ELECTRONICS")
            self.assertEqual(evidence["backend"], "tfidf_char_trigram")
            self.assertIsNone(search.search("electrosomics", exclude_id="a")[0])
            self.assertIsNone(search.search("zzzzzz")[0])


if __name__ == "__main__":
    unittest.main()
