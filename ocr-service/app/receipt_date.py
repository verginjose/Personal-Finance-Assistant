"""Receipt dates and explicit regional date-order evidence."""
import datetime as dt
import re

MONTH_NAMES = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}
MONTH_ALT = (r"January|February|March|April|May|June|July|August|September|"
             r"October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|"
             r"Oct|Nov|Dec")

FISCAL_INDIA_RE = re.compile(
    r"\bGSTIN(?:\s+No\.?)?\s*:?\s*\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]\b", re.I)


def infer_date_order(text):
    explicit = re.search(r"\b(?:date\s*format|format)\s*:?\s*(DMY|MDY|DD/MM/YYYY|MM/DD/YYYY)\b", text, re.I)
    if explicit:
        return ("dmy" if explicit[1].upper().startswith("D") else "mdy"), "printed_format"
    if FISCAL_INDIA_RE.search(text):
        return "dmy", "tax_identifier"
    if re.search(r"\bVAT\s*:?\s*GB\s*\d{9}\b", text, re.I):
        return "dmy", "tax_identifier"
    return None, "unknown"


def _expand_year(y):
    y = int(y)
    if y < 100:
        return 2000 + y if y < 70 else 1900 + y
    return y


def _mk_date(y, m, d):
    try:
        return dt.date(y, m, d)
    except ValueError:
        return None


def _ok_year(y):
    return 1990 <= y <= dt.date.today().year + 1


# A year may touch a clock (Jun281705:36P / 08/09/19428PM).
# Require a complete clock suffix before accepting a shorter year.
DATE_YEAR = (r"(?:199\d|20\d{2}|\d{2})(?="
             r"\d{1,2}[:.]\d{2}|\d{1,4}\s*(?:AM|PM)\b|[^\d:]|$)")


def extract_date(text, order="auto"):
    if order == "auto":
        order = infer_date_order(text)[0] or "auto"
    # Common character confusions, restricted to a month followed by a day.
    normalized = re.sub(r"\bJu[1I](?=\d)", "Jul", text, flags=re.I)
    normalized = re.sub(r"\bApri1(?=\s*\d)", "April", normalized, flags=re.I)
    normalized = re.sub(r"\b0ct(?=\d)", "Oct", normalized, flags=re.I)
    result, match = _extract_date(normalized, order)
    if match and match in normalized:
        start = normalized.index(match)
        match = text[start:start + len(match)]
    return result, match


def _extract_date(text, order="auto"):
    """Return (iso_date, matched_text) or (None, None)."""
    # Some OCR output breaks decimals with spaces: "69. 25".
    t = re.sub(r"(?<=\d)\.\s+(?=\d)", ".", text)

    for m in re.finditer(r"\b((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d{1,2}[-/])", t):
        y = int(m.group(1))
        if _ok_year(y):
            d = _mk_date(y, int(m.group(2)), int(m.group(3)))
            if d:
                return d.isoformat(), m.group(0)

    # "Jun 24 20:49:53 2018" — a time between the day and the year.  Must be
    # tried before the general form, which would read "20" as the year.
    for m in re.finditer(
            r"\b(" + MONTH_ALT + r")\.?(?![A-Za-z])\s*(\d{1,2})\s+"
            r"\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?\s+(\d{4})", t, re.I):
        y = int(m.group(3))
        if not _ok_year(y):
            continue
        month = MONTH_NAMES[m.group(1)[:3].lower()]
        d = _mk_date(y, month, int(m.group(2)))
        if d:
            return d.isoformat(), m.group(0)

    # "Apr 25, 2015", "Jun 26.15", "Feb23'19", "Date:Apr 012019" (no space
    # between day and year). Separator can be comma, dot or apostrophe.
    # (?![A-Za-z]) keeps "MART" from matching "Mar".
    for m in re.finditer(
            r"\b(" + MONTH_ALT + r")\.?(?![A-Za-z])\s*(\d{1,2})(?:st|nd|rd|th)?"
            r"\s*[,.'’]?\s*(" + DATE_YEAR + r")", t, re.I):
        y = _expand_year(m.group(3))
        if not _ok_year(y):
            continue
        month = MONTH_NAMES[m.group(1)[:3].lower()]
        d = _mk_date(y, month, int(m.group(2)))
        if d:
            return d.isoformat(), m.group(0)

    # "15 Nov 2015", "04-Nov-20189:07" (hyphens, year glued to the time).
    for m in re.finditer(
            r"\b(\d{1,2})(?:st|nd|rd|th)?\s*[-/.]?\s*(" + MONTH_ALT + r")"
            r"\.?(?![A-Za-z])\s*[-/.,]?\s*(" + DATE_YEAR + r")", t, re.I):
        y = _expand_year(m.group(3))
        if not _ok_year(y):
            continue
        month = MONTH_NAMES[m.group(2)[:3].lower()]
        d = _mk_date(y, month, int(m.group(1)))
        if d:
            return d.isoformat(), m.group(0)

    # No word boundaries: OCR often glues the date to neighbouring text,
    # e.g. "16:4304/25/15" or "5/26/201612:53:10PM".
    for pattern in (r"(\d{1,2})[/.-](\d{1,2})[/.-](" + DATE_YEAR + r")",
                    # OCR drops the second separator: "02-082015".
                    r"(\d{1,2})[/.-](\d{1,2})((?:19|20)\d{2})"):
        for m in re.finditer(pattern, t):
            a, b, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
            y = _expand_year(y)
            if not _ok_year(y):
                continue
            if a > 12 and b <= 12:
                day, month = a, b
            elif b > 12 and a <= 12:
                month, day = a, b
            elif order == "dmy":
                day, month = a, b
            else:  # Standalone callers retain month-first; documents flag ambiguity.
                month, day = a, b
            d = _mk_date(y, month, day)
            if d:
                return d.isoformat(), m.group(0)

    return None, None


