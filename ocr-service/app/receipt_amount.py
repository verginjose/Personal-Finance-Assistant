"""Exact monetary candidate extraction and reconciliation."""
from decimal import Decimal, InvalidOperation
import re
from receipt_text import clean_line

NUM_TOKEN = r"-?(?:[$₹€£¥]\s*)?-?(?:\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?"
# Not part of a longer alphanumeric token ("Acctxxxxxxx2276", "Order#8262").
NUMBER_RE = re.compile(r"(?<![A-Za-z0-9.])(" + NUM_TOKEN + r")(?![A-Za-z0-9.])")

TOTAL_STRONG_RE = re.compile(
    r"\b(grand\s+total|total\s+due|amount\s+due|amt\s+due|balance\s+due|"
    r"check\s+total|total\s+amount|net\s+total|total\s+payable)\b", re.I)
TAX_COMPONENT = r"\b(?:tax(?:able)?|[cis]?gst|utgst)\b"
# A bare "Tax" is ambiguous in value-first OCR ("0.62 / Tax / 10.90 / Total").
TAX_ONLY_LABEL_RE = re.compile(
    rf"(?:total\s+)?{TAX_COMPONENT}\s+(?:value|amount|amt|sales)\s*:?|"
    rf"total\s+{TAX_COMPONENT}\s*:?|(?:[cis]gst|utgst|taxable)\s*:?", re.I)
ROUNDED_AMOUNT_RE = re.compile(r"rounded\s+off\s+amount\s*:?\s*", re.I)
PAYMENT_PROOF_RE = re.compile(r"(?:rounded\s+off\s+amount|amount\s+paid|paid\s+amount)\b", re.I)
INCLUSIVE_TAX_RE = re.compile(
    r"[\[(]?\s*\b(?:incl\.?|including|inclusive(?:\s+of)?)\s+(?:gst|tax(?:es)?)\b\s*[\])]?", re.I)
AMOUNT_EXCLUDE_RE = re.compile(
    rf"(sub\s*-?\s*total|subtotal|savings|you\s+saved|{TAX_COMPONENT}|\bhst\b|"
    r"\bpst\b|\bvat\b|gratuity|\btip\b|\bchange\b|tendered?|\bcash\b|"
    r"balance\s+forward|discount|visa|mastercard|amex|debit|\bcredit\b|"
    r"\bqty\b|\bitem\b|\bprice\b)", re.I)

def _num_value(token):
    t = token.strip().replace(",", "").replace(" ", "")
    t = re.sub(r"[$₹€£¥]", "", t)
    try:
        return Decimal(t)
    except InvalidOperation:
        return None


# Recognize OCR label variants; monetary repairs below require arithmetic agreement.
TOTAL_LABEL_RE = re.compile(
    r"(?<![A-Za-z])(?:grand\s+total|tota[l1i]\s*due|amount\s+due|amt\s+due|"
    r"balance\s+due|check\s+total|total\s+amount|net\s+total|"
    r"total\s+payable|ant\s+due|take[- ]?out\s+total|total\s+paid|"
    r"total\s+to\s+pay|total\s+before\s+tip|payment|balance\s+due|tota[l1i]|totale|tota|totl|tl\.?)(?![A-Za-z])", re.I)
TIME_RE = re.compile(r"\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM|PH)?", re.I)
MONEY_ONLY_RE = re.compile(r"^\s*(" + NUM_TOKEN + r")\s*[A-Za-z]?\s*$")
NOTICE_RE = re.compile(
    r"\bsignature\s+(?:is\s+)?(?:not\s+)?required\b|\bno\s+signature\b|"
    r"pu[rf]chases?\s+under|\bsurvey\b|\b(?:win|giveaway)\b|"
    r"auth(?:orization)?\s*(?:code|:)|\b(?:minimum|maximum)\s+purchase", re.I)


def _labelled_money(lines, index, pattern):
    """Read a component only from its label or the immediately following line."""
    label = pattern.match(lines[index])
    if not label:
        return None
    suffix = lines[index][label.end():].strip(" :")
    end = index
    if not suffix and index + 1 < len(lines):
        end += 1
        suffix = lines[end]
    match = MONEY_ONLY_RE.fullmatch(re.sub(r"^INR\s*", "", suffix, flags=re.I))
    if match and "." in match.group(1):
        return _num_value(match.group(1)), end
    return None


SUBTOTAL_LABEL_RE = re.compile(r"sub\s*-?\s*total\b", re.I)
TAX_LABEL_RE = re.compile(r"(?:sales\s+)?tax\b", re.I)
TIP_LABEL_RE = re.compile(r"(?:gratuity|tip)(?:\s+amount)?\b", re.I)
TAXABLE_RE = re.compile(r"(?:total\s+)?taxable\s+(?:value|amount|amt)\b", re.I)
TAX_SUM_RE = re.compile(r"total\s+(?:tax|gst)(?:\s+(?:value|amount|amt))?\b", re.I)
GST_PART_RE = re.compile(
    r"(?:total\s+)?([cis]gst|utgst)\b(?:\s+amount)?(?:\s*@?\s*\d+(?:\.\d+)?\s*%)?", re.I)


def _tax_summary(lines):
    """Read one unambiguous summary, never summing aggregate and item taxes."""
    starts = [i for i, line in enumerate(lines) if TAXABLE_RE.match(line)]
    if len(starts) != 1:
        return None
    base = _labelled_money(lines, starts[0], TAXABLE_RE)
    if not base or not 0 < base[0] < 10_000_000:
        return None
    parts = {}
    cursor = base[1] + 1
    while cursor < min(len(lines), base[1] + 17):
        line = lines[cursor]
        if TAX_SUM_RE.match(line):
            total = _labelled_money(lines, cursor, TAX_SUM_RE)
            if total and 0 <= total[0] < 10_000_000:
                return base[0] + total[0], (base[0], total[0]), total[1]
            return None
        label = GST_PART_RE.match(line)
        if label:
            part = _labelled_money(lines, cursor, GST_PART_RE)
            key = label[1].lower()
            if parts is None or not part or key in parts or not 0 <= part[0] < 10_000_000:
                # Multi-column tax tables require a printed aggregate.
                parts = None
            else:
                parts[key] = part[0]
                cursor = part[1]
        elif re.match(r"tax\b.*\b(?:code|rate|amount)\b", line, re.I):
            parts = None
        else:
            break
        cursor += 1
    if parts and parts.keys() in ({"igst"}, {"cgst", "sgst"}, {"cgst", "utgst"}):
        tax = sum(parts.values())
        return base[0] + tax, (base[0], tax, *parts.values()), cursor - 1
    return None


def _reconcile_tax(lines, totals):
    summary = _tax_summary(lines)
    if not summary:
        return None
    expected, components, end = summary
    if expected >= 10_000_000:
        return None
    # Don't invent a total across fees, discounts or another document.
    if totals:
        (paid, _, index), value, evidence, _ = max(totals, key=lambda n: n[0])
        if value == expected or paid or value < 0 or index != end + 1:
            return None
        if value not in components:
            return value, evidence, "tax_summary_conflict"
    for i in range(end + 1, min(len(lines), end + 17)):
        if re.search(r"\b(?:discount|shipping|gratuity|tip|surcharge|fee|invoice)\b", lines[i], re.I):
            break
        payment = _labelled_money(lines, i, PAYMENT_PROOF_RE)
        if payment and payment[0] == expected and expected > 1:
            return expected, " | ".join(lines[i:payment[1] + 1]), "tax_summary_reconciled"
    if totals:
        return value, evidence, "tax_summary_conflict"
    if end + 2 == len(lines) and re.fullmatch(r"(?:grand\s+)?total\s*:?", lines[end + 1], re.I):
        return expected, " | ".join(lines[end:end + 2]), "tax_summary_calculated"
    return None


def _subtotal_with_tax(lines, total_index):
    # Reconstruct a missing total only from a contiguous final subtotal and tax
    # block. Unreadable fees/discounts must prevent this arithmetic fallback.
    for start in range(max(0, total_index - 6), total_index):
        subtotal = _labelled_money(lines, start, SUBTOTAL_LABEL_RE)
        if subtotal is None:
            continue
        amount, end = subtotal
        taxes = 0
        cursor = end + 1
        while cursor < total_index:
            tax = _labelled_money(lines, cursor, TAX_LABEL_RE)
            if tax is None:
                break
            value, end = tax
            amount += value
            taxes += 1
            cursor = end + 1
        if taxes and cursor == total_index:
            return round(amount, 2), " | ".join(lines[start:total_index + 1])
    return None


def extract_amount_exact(text):
    """Return (signed amount, evidence line, source), preferring final totals."""
    lines = [ln for ln in (clean_line(x) for x in text.splitlines()) if ln]
    # A detached tax value can sit immediately above an unreadable TOTAL.
    # Keep it for arithmetic, but never promote it to the bill on its own.
    tax_values = {i for i in range(1, len(lines)) if MONEY_ONLY_RE.fullmatch(lines[i])
                  and (TAX_ONLY_LABEL_RE.fullmatch(lines[i - 1])
                       or GST_PART_RE.fullmatch(lines[i - 1].rstrip(" :")))}

    def candidates(line):
        line = re.sub(r"\d+(?:\.\d+)?\s*%", " ", line)
        return [(m.group(1), value)
                for m in NUMBER_RE.finditer(TIME_RE.sub(" ", line))
                if (value := _num_value(m.group(1))) is not None and value.is_finite()]

    totals = []
    for i, line in enumerate(lines):
        # OCR often glues the clock suffix to TOTAL (09:38PMTOTAL).
        line = re.sub(r"(?i)(\d(?:[ap]m?|ph))(?=tota[l1i]\b)", r"\1 ", line)
        label = TOTAL_LABEL_RE.search(line)
        if not label:
            continue
        # "Total (incl. GST)" is a payment label. Keep the original for evidence.
        suffix = INCLUSIVE_TAX_RE.sub(" ", line[label.end():])
        if AMOUNT_EXCLUDE_RE.search(line[:label.end()] + " " + suffix) or re.search(r"total\s+items?", line, re.I):
            continue
        # A number before the label may belong to the preceding tax column.
        suffix = re.sub(r"\d+(?:\.\d+)?\s*%", " ", suffix)
        nums = candidates(suffix)
        decimals = [n for n in nums if "." in n[0]]
        # "Total D1-4" is a register annotation, not a four-dollar total.
        integer_suffix = re.sub(r"\b(?:INR|USD|EUR|GBP|CAD|MYR|AED)\b", "", suffix, flags=re.I).strip(" :")
        pick = decimals[-1] if decimals else (nums[-1] if nums and MONEY_ONLY_RE.fullmatch(integer_suffix) else None)
        evidence, source = line, "total_line"
        if pick is None and TOTAL_STRONG_RE.search(line) and i + 3 < len(lines):
            # OCR can read the round-off column before the final total value.
            # Cross only this specific label and its small adjustment, never
            # arbitrary text such as tender/change or another component label.
            if re.fullmatch(r"roun[dc]\s*[.-]?\s*off", lines[i + 1], re.I):
                adjustment = MONEY_ONLY_RE.fullmatch(lines[i + 2])
                final = MONEY_ONLY_RE.fullmatch(lines[i + 3])
                if adjustment and final:
                    delta, value = _num_value(adjustment[1]), _num_value(final[1])
                    if delta is not None and value is not None and abs(delta) <= 1 and value > abs(delta):
                        pick, evidence, source = ("", value), " | ".join(lines[i:i + 4]), "total_after_roundoff"
        if pick is None:
            nearby = []
            following_lines = lines[i + 1:i + 4]
            if following_lines and re.fullmatch(r"due", following_lines[0], re.I):
                following_lines = following_lines[1:]
            if following_lines and re.search(r"visa|mastercard|credit card", following_lines[0], re.I):
                following_lines = following_lines[1:]
            for following in following_lines:
                match = MONEY_ONLY_RE.fullmatch(following)
                if not match or "." not in match.group(1):
                    break  # do not cross a cash/tax/item label
                nearby.append((_num_value(match.group(1)), following))
            if nearby:
                value, evidence = nearby[0]
                # OCR may interleave subtotal/tax/total columns. Prefer a
                # value supported by addition, otherwise preserve reading order.
                prior = [v for previous in lines[max(0, i - 8):i]
                         for token, v in candidates(previous) if "." in token]
                pool = (prior + [v for v, _ in nearby])[-24:]  # Bound reconciliation work on noisy OCR.
                for candidate, candidate_line in nearby:
                    if any(abs(a + b - candidate) < Decimal("0.011")
                           for j, a in enumerate(pool) for b in pool[j + 1:]
                           if a > 0 and b > 0):
                        value, evidence = candidate, candidate_line
                        break
                    if any(abs(a + b + c - candidate) < Decimal("0.011")
                           for j, a in enumerate(pool) for k, b in enumerate(pool[j + 1:], j + 1)
                           for c in pool[k + 1:] if a > 0 and b > 0 and c > 0):
                        value, evidence = candidate, candidate_line
                        break
                # A short OCR fragment can separate an interleaved number
                # column from the actual currency-labelled total.
                for offset, following in enumerate(following_lines[1:], 1):
                    if all(MONEY_ONLY_RE.fullmatch(x) or (
                               re.fullmatch(r"[a-z]{1,3}", x)
                               and not AMOUNT_EXCLUDE_RE.search(x)
                               and not TOTAL_LABEL_RE.search(x))
                           for x in following_lines[:offset]):
                        match = MONEY_ONLY_RE.fullmatch(following)
                        if match and re.search(r"[$₹€£¥]", match.group(1)):
                            value, evidence = _num_value(match.group(1)), following
                            break
                pick, source = ("", value), "total_next_line"
            else:
                # OCR can also put the value immediately before its label.
                nums = [n for n in candidates(line[:label.start()]) if "." in n[0]]
                if nums:
                    pick = nums[-1]
                elif i and i - 1 not in tax_values and MONEY_ONLY_RE.fullmatch(lines[i - 1]):
                    nums = [n for n in candidates(lines[i - 1]) if "." in n[0]]
                    if nums:
                        previous = [(v, lines[j]) for j in range(max(0, i - 2), i)
                                    if j not in tax_values and MONEY_ONLY_RE.fullmatch(lines[j])
                                    for token, v in candidates(lines[j]) if "." in token]
                        value, evidence = max(previous, key=lambda n: abs(n[0]))
                        pick, source = ("", value), "total_previous_line"
            if pick is None and i and totals and re.fullmatch(r"\d{3,}", lines[i - 1]):
                # Handwritten totals sometimes lose their decimal in OCR. Only
                # restore cents when the prior total + a labelled tip agrees.
                previous_total = totals[-1]
                tip_start = previous_total[0][2] + 1
                tips = [value for j in range(tip_start, i - 1)
                        if (value := _labelled_money(lines, j, TIP_LABEL_RE)) is not None]
                if len(tips) == 1:
                    expected = round(previous_total[1] + tips[0][0], 2)
                    if expected > 0 and int(lines[i - 1]) == round(expected * 100):
                        pick, evidence, source = ("", expected), lines[i - 1], "total_reconciled_tip"
            if pick is None or pick[1] == 0:
                computed = _subtotal_with_tax(lines, i)
                if computed is not None:
                    value, evidence = computed
                    pick, source = ("", value), "subtotal_plus_tax"
        if pick and pick[1] is not None and 0 < abs(pick[1]) < 10_000_000:
            if TOTAL_STRONG_RE.search(line):
                nearby = [(value, candidate) for candidate in lines[max(0, i - 2):i + 9]
                          if MONEY_ONLY_RE.fullmatch(candidate)
                          for token, value in candidates(candidate) if "." in token]
                # Interleaved columns can put subtotal/tax below BALANCE DUE.
                for value, candidate in nearby:
                    if sum(abs(v - value) < Decimal("0.011") for v, _ in nearby) >= 2 and any(
                            a > 0 and b > 0 and abs(a + b - value) < Decimal("0.011")
                            for j, (a, _) in enumerate(nearby) for b, _ in nearby[j + 1:]):
                        pick, evidence, source = ("", value), candidate, "total_reconciled_components"
                        break
            strong = bool(TOTAL_STRONG_RE.search(line))
            # A paid/final total includes service charges or gratuity added later.
            paid = source == "total_reconciled_tip" or bool(re.search(r"total\s+paid", label.group(), re.I))
            totals.append(((paid, strong, i), pick[1], evidence, source))
    reconciled = _reconcile_tax(lines, totals)
    if reconciled:
        return reconciled
    if totals:
        _, value, line, source = max(totals, key=lambda n: n[0])
        return value, line, source

    # Some receipts label their tax-inclusive final value "Sub-Total".
    # Accept it only when a prior amount plus explicit tax reconciles exactly.
    for i in range(len(lines) - 1, -1, -1):
        if not SUBTOTAL_LABEL_RE.match(lines[i]):
            continue
        final = _labelled_money(lines, i, SUBTOTAL_LABEL_RE)
        if final is None:
            continue
        for j in range(max(0, i - 5), i):
            tax = _labelled_money(lines, j, re.compile(r"tax\s*(?:rate\s*)?(?:\d+(?:\.\d+)?%\s*)?", re.I))
            if tax is None:
                continue
            prior = [value for previous in lines[max(0, j - 3):j]
                     for token, value in candidates(previous) if "." in token]
            if any(abs(value + tax[0] - final[0]) < Decimal("0.011") for value in prior):
                return final[0], " | ".join(lines[max(0, j - 3):final[1] + 1]), "tax_inclusive_subtotal"

    best = None
    for i, line in enumerate(lines):
        if i in tax_values or AMOUNT_EXCLUDE_RE.search(line) or NOTICE_RE.search(line):
            continue
        # A standalone amount below a payment label is tender, not the bill.
        if i and re.search(r"cash|tender|change", lines[i - 1], re.I) and MONEY_ONLY_RE.fullmatch(line):
            continue
        for token, value in candidates(line):
            if re.search(r"\.\d{2}$", token.strip()) and value is not None and 0 < abs(value) < 10_000_000:
                # An explicitly labelled amount is better evidence than a large
                # unrelated price or reference number. All such fallbacks still
                # require review; preserve the largest candidate within a tier.
                labelled = bool(re.match(r"^\s*(?:amount|amt|paid)\s*[: ]", line, re.I))
                # A rounded payment may be split across lines. Never use a
                # small round-off adjustment as the only payment evidence.
                if (ROUNDED_AMOUNT_RE.fullmatch(line.removesuffix(token))
                        or (i and MONEY_ONLY_RE.fullmatch(line) and ROUNDED_AMOUNT_RE.fullmatch(lines[i - 1]))):
                    if abs(value) <= 1:
                        continue
                    labelled = True
                rank = (labelled, abs(value))
                if best is None or rank > best[0]:
                    best = (rank, value, line)
    if best:
        return best[1], best[2], "max_amount"
    return None, None, "none"


def extract_amount(text):
    """Compatibility adapter for existing benchmark and text-parser callers."""
    value, evidence, source = extract_amount_exact(text)
    return (float(value) if value is not None else None), evidence, source
