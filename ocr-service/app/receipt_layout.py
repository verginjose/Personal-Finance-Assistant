"""Conservative row reconstruction from the existing OCR result; no inference."""
import math
import re

from receipt_amount import MONEY_ONLY_RE, TOTAL_LABEL_RE, AMOUNT_EXCLUDE_RE, TAX_COMPONENT


class ReceiptText(str):
    def __new__(cls, value, *, merged_rows=0, uncertain_lines=()):
        obj = super().__new__(cls, value)
        obj.merged_rows = merged_rows
        obj.uncertain_lines = tuple(uncertain_lines)
        return obj


def combine_pages(texts):
    return ReceiptText("\n".join(texts),
                       merged_rows=sum(getattr(t, "merged_rows", 0) for t in texts),
                       uncertain_lines=[line for t in texts for line in getattr(t, "uncertain_lines", ())])


def _box(line):
    try:
        points = line["bbox"]
        if len(points) != 4 or any(len(p) != 2 for p in points):
            return None
        xs, ys = zip(*[(float(x), float(y)) for x, y in points])
        confidence = float(line["confidence"])
        if not all(math.isfinite(n) for n in (*xs, *ys, confidence)):
            return None
        left, right, top, bottom = min(xs), max(xs), min(ys), max(ys)
        if right <= left or bottom <= top or not 0 <= confidence <= 1:
            return None
        return left, top, right, bottom, confidence
    except (KeyError, TypeError, ValueError, OverflowError):
        return None


def _same_row(a, b):
    _, top, _, bottom, _ = a
    _, other_top, _, other_bottom, _ = b
    height = min(bottom - top, other_bottom - other_top)
    overlap = min(bottom, other_bottom) - max(top, other_top)
    return overlap >= .65 * height and abs(top + bottom - other_top - other_bottom) <= .9 * height


def reconstruct_receipt(result, min_confidence=.85):
    """Merge only reliable, nonoverlapping label/price rows; otherwise retain OCR order."""
    original = result.get("full_text", "")
    lines = result.get("lines") or []
    if not lines or len(lines) > 2000:
        return original
    cells = []
    uncertain = []
    for index, line in enumerate(lines):
        if not isinstance(line, dict) or not isinstance(line.get("text"), str):
            return original
        value = line["text"].strip()
        if not value:
            continue
        box = _box(line)
        if box is None:
            return original
        if box[-1] < min_confidence:
            uncertain.append(value)
        cells.append((index, value, box))
    # If OCR supplies a different text representation, do not silently discard it.
    if "\n".join(line["text"] for line in lines).strip() != original.strip():
        return ReceiptText(original, uncertain_lines=uncertain)
    rows = []
    for cell in sorted(cells, key=lambda c: (c[2][1], c[2][0])):
        matching = next((row for row in reversed(rows[-8:])
                         if all(_same_row(cell[2], other[2]) for other in row)), None)
        if matching is None:
            rows.append([cell])
        else:
            matching.append(cell)
    consumed, merged = set(), {}
    for row in rows:
        if len(row) < 2 or len(row) > 8:
            continue
        ordered = sorted(row, key=lambda c: c[2][0])
        if any(c[2][-1] < min_confidence for c in ordered):
            continue
        if any(a[2][2] > b[2][0] for a, b in zip(ordered, ordered[1:])):
            continue
        label = ordered[0][1]
        price = ordered[-1][1]
        # Do not join unrelated headers, phone numbers, or purely numeric columns.
        # Single-token prices must show cents, a currency symbol or an explicit total.
        if not re.search(r"[A-Za-z]", label) or not MONEY_ONLY_RE.fullmatch(price):
            continue
        if not (TOTAL_LABEL_RE.search(label) or re.search(r"[.$₹€£¥]", price)):
            continue
        if AMOUNT_EXCLUDE_RE.search(label) and not re.search(
                rf"{TAX_COMPONENT}|\b(?:subtotal|discount|tip)\b", label, re.I):
            continue
        first = min(c[0] for c in ordered)
        merged[first] = " ".join(c[1] for c in ordered)
        consumed.update(c[0] for c in ordered)
    if not merged:
        return ReceiptText(original, uncertain_lines=uncertain)
    text = "\n".join(merged.get(i, line["text"]) for i, line in enumerate(lines)
                     if i not in consumed or i in merged)
    return ReceiptText(text, merged_rows=len(merged), uncertain_lines=uncertain)
