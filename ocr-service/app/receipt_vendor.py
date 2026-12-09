"""Merchant header candidate extraction."""
import re
from receipt_text import clean_line
from receipt_amount import NOTICE_RE
from receipt_date import extract_date

BUSINESS_RE = re.compile(
    r"restaurant|ristorante|grill|caf[eé]|coffee|pizzer|tavern|bistro|diner|"
    r"kitchen|bar\b|house|hotel|market|store|cuisine|food|teriyaki|buffet|"
    r"steakhouse|bakery|shop|lounge|pub\b|bar\s+&|eatery", re.I)

GENERIC_HEADER = re.compile(
    r"^(receipt|invoice|duplicate|copy|bill|billa|customer|order|table|tab|server|"
    r"station|guests?|date|time|thank|welcome|tel|phone|store|sale|cash|change|"
    r"subtotal|sub\s+total|total|tax|gst|hst|pst|vat|visa|mastercard|debit|"
    r"credit|card|amount|item|qty|price|ks#|settled|dine\s*in|take\s*-?out|"
    r"bar\s+tab|survey|approval|cashier|manager|drive\s*thru|check|seat|please|"
    r"party|employee|servers?|sales?|tickets?|your\s+guest|guest\s+number|seller|supplier|client|name|closed|purchase|to\s+go)\b",
    re.I)
# A bare "RESTAURANT" line is a label, not a vendor name.
GENERIC_WORD_RE = re.compile(
    r"^(restaurant|family\s+restaurant|ristorante|caf[eé]|bar|grill|kitchen|diner|bistro|"
    r"shop|store|market|bakery|tavern|dining\s+room|pizzer[i]?a|pasta|food)\s*$", re.I)
BARE_PRICE_RE = re.compile(r"^[$₹€£¥]?\s*\d+[.,]\d{2}\s*[A-Za-z]?$")
ADDRESS_RE = re.compile(
    r"\b\d+\s+(?:[\w.'-]+\s+){0,4}(st|street|rd|road|ave|avenue|blvd|boulevard|hwy|highway|"
    r"dr|drive|ln|lane|way|pkwy|parkway|pl|place|ct|court|cir|circle|ter|"
    r"terrace|trl|trail)\b", re.I)
PHONE_RE = re.compile(r"(\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}|\d{3}[-.]\d{4})")

def _titleish(value):
    value = re.sub(r"\s+", " ", value).strip(" *_=~-|.,:;\t<>[]")
    value = re.sub(r"\s*#\s*\d{2,6}\s*$", "", value)   # "Denny's #8129"
    value = re.sub(r"(?i)^e1\s+", "El ", value)        # OCR: El -> E1
    letters = [c for c in value if c.isalpha()]
    upper_ratio = (sum(c.isupper() for c in letters) / len(letters)
                   if letters else 0)
    if upper_ratio >= 0.7 or value.islower():
        value = " ".join(
            w.capitalize() if not w.startswith(("Mc", "O'")) else w
            for w in value.split())
    return value


def extract_vendor(text):
    lines = [ln for ln in (clean_line(x) for x in text.splitlines()) if ln]
    # Named merchant domains/loyalty footers can recover a missing logo.
    domain = re.search(r"(?:www\.)?([a-z][a-z'-]+restaurant)\.(?:com|net)\b", text, re.I)
    if domain:
        return _titleish(re.sub(r"restaurant$", " Restaurant", domain[1], flags=re.I))
    loyalty = re.search(r"\b([A-Z][a-z]+\s+[A-Z][a-z]+'s)\s+Loyalty\s+Program", text)
    if loyalty:
        return loyalty[1]

    candidates = []
    for i, line in enumerate(lines[:20]):
        core = re.sub(r"\s*#\s*\d{2,6}\s*$", "", line)  # store number suffix
        core = re.sub(r"(?<=[A-Za-z])\d{3,}.*$", "", core).strip()
        core = re.sub(r"^\d{1,2}\s+(?=[A-Za-z])", "", core)
        low = core.lower()
        if i > 2 and re.fullmatch(r"qty|item|amt|description|price", low):
            break
        letters = sum(c.isalpha() for c in core)
        if letters < 3 or len(core) > 60:
            continue
        if len(set(low.replace(" ", ""))) < 3:
            continue  # "xxxxxxxxxxx", "--------"
        if re.match(r"^#?\d+\s+(pickup|takeout)\b", low):
            continue
        if GENERIC_HEADER.match(low) or GENERIC_WORD_RE.match(low) or NOTICE_RE.search(low):
            continue
        if re.sub(r"\s+", "", low).startswith('welcome'):
            continue
        if len(core.split()) == 1 and i + 1 < len(lines) and ADDRESS_RE.search(lines[i + 1]) and re.search(r"\b" + re.escape(core) + r"\b", lines[i + 1], re.I):
            continue
        if re.fullmatch(r"to\s+go|bar\s+[a-z]|[a-z]{2}\s+dining\s+rm", low):
            continue
        if ADDRESS_RE.search(core) or PHONE_RE.search(core):
            continue
        if re.search(r"\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\b", core, re.I):
            continue
        if "www." in low or re.search(r"\.(com|net|org|con|co|io)\b", low):
            continue  # website, not the vendor name
        if extract_date(core)[0]:
            continue
        if BUSINESS_RE.search(core):
            core = re.sub(r"(?i)(?<=[A-Za-z])\d{4,}.*$", "", core).strip()
        if core[:1].isdigit() or re.search(r"\d{4,}", core):
            continue
        if re.match(r"^.*\s[$₹€£¥]?\d+[.,]\d{2}\s*[A-Za-z]?$", core):
            break  # reached the item block; the vendor is above it
        if i + 1 < len(lines) and BARE_PRICE_RE.match(lines[i + 1]):
            break  # the next line is an item price; vendor is above
        candidates.append(core)

    if not candidates:
        return None

    # Preserve the first plausible printed merchant header.
    best = min(enumerate(candidates), key=lambda pair: pair[0])
    # A cropped header may begin with an Indian street address. Do not
    # promote a numbered/comma-separated locality into a merchant name.
    if re.search(r"(?:,|\d).*(?:nagar|salai)[,.\s]*$", best[1], re.I):
        return None
    return _titleish(best[1])


