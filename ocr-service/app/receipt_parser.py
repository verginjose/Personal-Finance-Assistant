"""Shared deterministic receipt extraction; no network or model calls."""
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import datetime as dt
import re
from accounting import MOVEMENT_CATEGORIES, INVESTMENT_CATEGORIES
from receipt_text import clean_line
from receipt_amount import (extract_amount, extract_amount_exact, _num_value, TOTAL_LABEL_RE,
                            NOTICE_RE, NUM_TOKEN, NUMBER_RE, TOTAL_STRONG_RE, AMOUNT_EXCLUDE_RE,
                            MONEY_ONLY_RE, TIME_RE)
from receipt_date import extract_date, infer_date_order, FISCAL_INDIA_RE, MONTH_NAMES, MONTH_ALT
from receipt_vendor import (extract_vendor, GENERIC_HEADER, GENERIC_WORD_RE, ADDRESS_RE,
                            PHONE_RE, BARE_PRICE_RE, BUSINESS_RE)

# ── Vendor / category knowledge ──────────────────────────────────────────────
# Ordered rules retain precedence for unstructured accounting hints; ordinary receipts use evidence scoring.
CATEGORY_RULES = [
    ("FURNITURE", r"\bfurniture\b|\bsofa\b|\bwardrobe\b|\bdining\s+table\b"),
    ("HOUSEHOLD_SUPPLIES", r"household\s+supplies|cleaning\s+supplies|laundry\s+detergent|dishwashing\s+liquid"),
    ("DOMESTIC_HELP", r"domestic\s+help|housekeep(?:ing|er)|maid\s+(?:salary|service)|cleaning\s+service"),
    ("SOCIETY_MAINTENANCE", r"society\s+(?:maintenance|charges)|apartment\s+maintenance|housing\s+association|hoa\s+dues"),
    ("BANK_CHARGES", r"bank\s+(?:charges?|fees?)|account\s+maintenance\s+fee|overdraft\s+fee|wire\s+transfer\s+fee"),
    ("CARD_FEES", r"card\s+(?:annual|joining|renewal)\s+fee|credit\s+card\s+fee"),
    ("LOAN_INTEREST", r"loan\s+interest|interest\s+(?:charged|on\s+loan)|finance\s+charge"),
    ("CLOUD_STORAGE", r"cloud\s+storage|icloud\s*(?:plus|\+|storage)|google\s+one|dropbox|onedrive\s+storage"),
    ("SOFTWARE_SUBSCRIPTIONS", r"software\s+subscription|adobe|microsoft\s*365|office\s*365|github\s+(?:pro|copilot)|notion\s+(?:plus|subscription)"),
    ("PROFESSIONAL_MEMBERSHIPS", r"professional\s+(?:membership|association)|membership\s+dues|bar\s+association"),
    ("CREDIT_CARD_PAYMENT", r"credit\s+card\s+(?:bill\s+)?(?:payment|repayment)|card\s+bill\s+payment"),
    ("OWN_ACCOUNT_TRANSFER", r"(?:own|self)\s+(?:account\s+)?transfer|transfer\s+between\s+(?:my|own)\s+accounts"),
    ("BORROWING", r"loan\s+(?:disbursal|disbursement|proceeds)|borrowed\s+(?:money|funds)"),
    ("LENDING", r"loan\s+to\s+(?:friend|family)|money\s+lent"),
    ("LOAN_PRINCIPAL", r"loan\s+principal|principal\s+repayment"),
    ("INVESTMENT_WITHDRAWAL", r"investment\s+withdrawal|returned\s+capital|redemption\s+of\s+principal"),
    ("FIXED_DEPOSIT", r"fixed\s+deposit\s+(?:opening|contribution|placement)|fd\s+placement"),
    ("EMERGENCY_FUND", r"emergency\s+fund\s+(?:contribution|transfer|deposit)"),
    ("OTT_SUBSCRIPTIONS", r"netflix|spotify|hotstar|prime\s+video|disney\+|hulu|"
                          r"youtube\s+premium|apple\s+music|sonyliv|zee5"),
    ("FOOD_DELIVERY", r"swiggy|zomato|doordash|door\s+dash|uber\s*eats|grubhub|"
                      r"deliveroo|postmates|instacart"),
    ("RESTAURANTS", r"restaurant|ristorante|caf[eé]\b|\bcafe\b|coffee|pizzer|pizza|"
                    r"grill|tavern|\bbar\b|diner|bistro|kitchen|eatery|sushi|"
                    r"\bdine\s+in\b|\bidl[yi](?:pcs)?\b|\bmed[hu]\s*vadai?\b|"
                    r"bakery|burger|french\s+fries|nugget|teriyaki|"
                    r"taqueria|burrito|marisqueria|bar\s+tab|bowl\b|"
                    r"buffet|steakhouse|noodle|ramen|deli\b|"
                    r"bills?\s+bar|brasserie|trattoria|osteria"),
    ("GROCERIES", r"grocer|super\s*market|hyper\s*market|whole\s+foods|"
                  r"trader\s+joe|safeway|kroger|costco|\baldi\b|\blidl\b|\btesco\b|"
                  r"bigbasket|big\s+basket|dmart|reliance\s+fresh|"
                  r"food\s+lion|publix|wegmans|sprouts\s+market|"
                  r"market\s+basket"),
    ("FUEL", r"\bfuel\b|petrol|diesel|gas\s+station|\bshell\b|chevron|exxon|"
             r"\bmobil\b|texaco|citgo|speedway|\bbp\b|indian\s+oil|"
             r"hp\s+petrol|bharat\s+petroleum|kwick\s+star"),
    ("BIKE_TAXI", r"\bbike\s+taxi\b|\brapido\s+bike\b|\buber\s+moto\b"),
    ("CAB_AND_AUTO", r"\buber\b|\blyft\b|\bola\b|\brapido\b|\btaxi\b|auto\s+rickshaw|"
                     r"yellow\s+cab|cab\s+(ride|fare|service)"),
    ("METRO", r"\bnamma\s+metro\b|\bbmrcl\b"),
    ("PUBLIC_TRANSPORT", r"\bmetro\b|\bbmtc\b|vayu\s+vajra|transit|railway|rail\s+ticket|amtrak|"
                         r"bus\s+ticket|irctc|bart\b"),
    ("PARKING_AND_TOLLS", r"parking|\btoll\b|fastag"),
    ("ELECTRICITY", r"electric(ity)?\b|power\s+bill|bescom|tneb|"
                    r"adani\s+electricity|duke\s+energy"),
    ("WATER", r"water\s+bill|water\s+works|municipal\s+water"),
    ("GAS", r"\bgas\s+bill\b|indane|hp\s+gas|bharat\s+gas"),
    ("INTERNET", r"internet|broadband|\bfiber\b|comcast|xfinity|"
                 r"verizon\s+fios|airtel|jio\s+fiber|act\s+fibernet"),
    ("MOBILE_PHONE", r"\bmobile\b|cellular|vodafone|\bairtel\b|jio\b|"
                     r"t-mobile|at&t|verizon\s+wireless"),
    ("HEALTH_INSURANCE", r"health\s+insurance|mediclaim"),
    ("MEDICINES", r"pharmacy|chemist|medical\s+store|medicines|\bcvs\b|"
                  r"walgreens|rite\s+aid|apollo\s+pharmacy"),
    ("DOCTOR_AND_CLINIC", r"hospital|clinic|doctor|dentist|dental|"
                          r"diagnostic|lab\s+test|physician"),
    ("GYM_AND_FITNESS", r"\bgym\b|fitness|cult\.?fit|planet\s+fitness"),
    ("TUITION_AND_FEES", r"tuition|school\s+fee|college\s+fee|semester\s+fee|"
                         r"university"),
    ("BOOKS_AND_COURSES", r"udemy|coursera|kindle|book\s*store|course\s+fee|"
                          r"online\s+course"),
    ("CLOTHING", r"clothing|apparel|zara|h&m|uniqlo|\bgap\b|levi|nike|adidas|puma"),
    ("ELECTRONICS", r"\belectronics?\b|\b(?:laptop|computer|tablet|headphones|smartwatch|bluetooth|mirrorless|ssd|hdd|keyboard|charger|monitor|projector|camera|gps|speaker|watch|wi-?fi|television|tv|oled)\b|\b\d+\s*(?:GB|TB)\b"),
    ("PERSONAL_CARE", r"salon|\bspa\b|barber|haircut|beauty"),
    ("MOVIES_AND_EVENTS", r"cinema|movie|theat(er|re)|\bamc\b|\bregal\b|"
                          r"\bpvr\b|inox|concert|ticketmaster"),
    ("TRAVEL_VACATION", r"airbnb|booking\.com|makemytrip|expedia|trivago"),
    ("HOTEL_AND_STAYS", r"hotel|resort|\binn\b|marriott|hilton|\boyo\b"),
    ("FLIGHT_AND_TRAIN", r"airline|flight|airways|\bdelta\b|united\s+airlines|"
                         r"emirates|indigo|ryanair|easyjet"),
    ("LIFE_INSURANCE", r"life\s+insurance|term\s+plan"),
    ("VEHICLE_INSURANCE", r"vehicle\s+insurance|car\s+insurance|motor\s+insurance|"
                          r"bike\s+insurance"),
    ("MUTUAL_FUNDS_SIP", r"mutual\s+fund|\bsip\b|zerodha\s+coin|groww"),
    ("STOCKS_AND_TRADING", r"zerodha|upstox|groww|robinhood|e\*?trade|"
                           r"schwab|fidelity|brokerage\s+account|"
                           r"stock\s+(purchase|trade)"),
    ("CRYPTO", r"crypto|bitcoin|binance|coinbase|wazirx"),
    ("PETS", r"pet\s+store|veterinary|\bvet\b|pet\s+food"),
    ("CHARITY_AND_DONATIONS", r"donation|charity|\bngo\b|temple\s+donation"),
    ("CHILDCARE", r"childcare|daycare|creche"),
    ("TAXES", r"income\s+tax|advance\s+tax|tax\s+payment"),
    ("RENT", r"house\s+rent|rent\s+due|rent\s+payment|\brent\b"),
]
CATEGORY_RULES = [(name, re.compile(pat, re.I)) for name, pat in CATEGORY_RULES]

# Menu items only count as a restaurant when no stronger category matched.
FOOD_ITEM_RE = re.compile(
    r"\b(soup|salad|steak|ribs?|catfish|salmon|shrimp|prawn|chicken|burger|"
    r"sandwich|pasta|noodle|ramen|rice|curry|biryani|taco|burrito|quesadilla|"
    r"pizza|omelet|omelette|pancake|waffle|fries|coffee|latte|espresso|"
    r"beer|wine|vodka|whiskey|cocktail|dessert|cake|souffle|bisque|gumbo|"
    r"jambalaya|etouffee|tiramisu|bruschetta|calamari|sushi|teriyaki|"
    r"pho\b|goi\b|samosa|caldo|farsan|chole|dosa|idli|tikka|tandoori|kebab|"
    r"paneer|naan|bbq|perrier|cola|soda|juice|yogurt|japanese|"
    r"chinese|thai|mexican|italian|indian|korean|vietnamese|wings?\b|"
    r"ribeye|strip\s+steak|empanada|falafel|goulash|koobideh|sabzi|"
    r"hummus|shawarma|gyro|chicharron|maduros|yams|artichok|carciofi|"
    r"branzino|scallop|polenta|risotto|lasagna|ravioli|enchilada|"
    r"tamale|pupusa|jerk|oxtail|brisket|pulled\s+pork|seafood|oyster|"
    r"lobster|crab|clams?|mussels|tuna|salmon|fish|cajun|kajun|"
    r"mac\s+sauce|albondigas|mojito)\b", re.I)
FOOD_SUBSTRING_RE = re.compile(r"bbq", re.I)  # "SmokeBoxBBQ"
INCOME_RE = re.compile(r"salary|payroll|payslip|refund|reimbursement|credit\s+note|expense\s+repaid|cashback|"
                       r"interest\s+credit|dividend|payment\s+received|"
                       r"amount\s+credited|credited\s+to|commission\s+(?:earned|credit|received)|"
                       r"capital\s+gains?|bonus\s+(?:paid|received|credit)|pension\s+credit|"
                       r"loan\s+(?:disbursal|disbursement|proceeds)|investment\s+withdrawal", re.I)
RECURRING_RE = re.compile(r"netflix|spotify|hotstar|prime\s+video|disney\+|hulu|"
                          r"subscription|membership|internet\s+bill|"
                          r"insurance\s+premium|monthly\s+plan|annual\s+plan|"
                          r"rent\s+due|house\s+rent", re.I)
RENT_EXCEPTION_RE = re.compile(r"rental\s+car|car\s+rental|rent\s+a\s+car", re.I)

ITEM_SKIP_RE = re.compile(
    r"(sub\s*-?\s*total|subtotal|\btotal\b|\btax(?:able)?(?![a-z])|\bgst\b|\bhst\b|\bpst\b|"
    r"\bvat\b|\b[csig]gst\b|roun[dc]\s*[.-]?\s*off|gratuity|\btips?\b|ba\s*lance|\bchange\b|tendered?|\bcash\b|"
    r"\b(?:service|serv\.?|delivery|processing)\s*(?:fees?|charges?)\b|"
    r"\b(?:grat|reprint|acct)(?![a-z])|"
    r"^(?:check|guests?|transaction|batch)\s*[#:]?\s*\d+|"
    r"(?:\*|x){3,}\s*\d{2,}|^(?:due|net)\s*:?$|"
    r"visa|mastercard|amex|debit|\bcredit\b|discount|savings)", re.I)


# Unit prices sometimes travel with the name while the extended price
# appears in the next OCR cell, e.g. "Chang2@$3.50" followed by "$7.00".
UNIT_PRICE_RE = re.compile(
    r"\s*\(?(?:\d{1,3}\s*)?@\s*[$₹€£¥]?\s*\d+[.,]\d{2}(?:/ea)?\)?$", re.I)


# ── Text helpers ─────────────────────────────────────────────────────────────

PRICE_LINE_RE = re.compile(
    r"^[$₹€£¥]?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{2})|\d+\.\d{2})\s*[A-Za-z]?$")


def extract_items(text):
    lines = [ln for ln in (clean_line(x) for x in text.splitlines()) if ln]
    # Text-layer invoices may serialize each table cell on its own line.
    # Product descriptions end at the quantity cell; units and totals are not items.
    if any(re.fullmatch(r"items", line, re.I) for line in lines) and any(
            re.fullmatch(r"qty|quantity", line, re.I) for line in lines):
        products = []
        in_items = False
        for i, line in enumerate(lines):
            if re.fullmatch(r"items", line, re.I):
                in_items = True
            if in_items and re.fullmatch(r"summary", line, re.I):
                break
            if in_items and re.fullmatch(r"\d+\.", line):
                description = []
                for following in lines[i + 1:]:
                    if re.fullmatch(r"[\d,.]+%?|pcs|units?", following, re.I):
                        break
                    description.append(following)
                if description:
                    products.append(" ".join(description))
        if products:
            return products
    items, seen = [], set()

    def add(name):
        name = re.sub(r"^(?:\d{1,4}\s*[#):.,-]*\s*)+", "", name)
        if quantity_table:
            # A merged row can retain both quantity and rate before the amount.
            name = re.sub(r"\s+[1-9]\d{0,2}\s+[$₹€£¥]?\d+[.,]\d{2}$", "", name)
        name = UNIT_PRICE_RE.sub("", name)
        name = name.strip(" .,:;#-|")
        if re.fullmatch(r"pcs|units?|INR|USD|EUR|GBP|CAD|AUD", name, re.I):
            return
        if len(name) < 2 or not re.search(r"[A-Za-z]", name):
            return
        key = name.lower()
        if key in seen:
            return
        seen.add(key)
        items.append(name)

    quantity_table = False
    for i, line in enumerate(lines):
        if re.search(r"\b(?:qty|quantity)\b", line, re.I) and re.search(
                r"\b(?:price|rate|amount)\b", line, re.I):
            quantity_table = True
            continue
        if TOTAL_LABEL_RE.search(line):
            quantity_table = False
            continue
        if ITEM_SKIP_RE.search(line) or NOTICE_RE.search(line):
            continue
        m = re.match(r"^(.*?)\s+[$₹€£¥]?\s*(\d{1,3}(?:,\d{3})+\.\d{2}|\d+[.,]\d{2})\s*[A-Za-z]?$", line)
        if m:
            if _num_value(m.group(2)) not in (None, 0):
                add(m.group(1))
            continue
        # PaddleOCR often puts the item name and its price on separate lines.
        price_index = i + 1
        if (quantity_table and price_index < len(lines)
                and re.fullmatch(r"[1-9]\d{0,2}", lines[price_index])):
            price_index += 1
        if price_index >= len(lines):
            continue
        pm = PRICE_LINE_RE.match(lines[price_index])
        if not pm or _num_value(pm.group(1)) in (None, 0):
            continue
        if (ADDRESS_RE.search(line) or PHONE_RE.search(line)
                or GENERIC_HEADER.match(line) or len(line) > 60):
            continue
        if not re.search(r"[A-Za-z]{2}", line):
            continue
        add(line)
    return items


def merchant_text(text):
    # Customer names/addresses describe the buyer, not the purchase category.
    return re.sub(r"(?ims)^\s*(?:client|customer|bill\s+to|ship\s+to)\s*:\s*\n.*?(?=^\s*(?:items|seller|supplier|description)\s*:?\s*$|\Z)", "", text)


def detect_currency(text):
    """Return (iso_code, source)."""
    upper = text.upper()
    if "₹" in text or re.search(r"\bRS\.?\b", upper):
        return "INR", "symbol"
    if re.search(r"\bEURO?\b", upper):
        return "EUR", "explicit_code"
    for code in ("USD", "CAD", "EUR", "GBP", "AUD", "SGD", "AED", "INR", "JPY", "MYR"):
        if re.search(r"\b" + code + r"\b", upper):
            return code, "explicit_code"
    # Ringgit is commonly printed as RM in amount column headings.
    if re.search(r"\bRM(?=\b|\d)", upper):
        return "MYR", "symbol"
    if re.search(r"\bVAT\s*:?\s*GB\s*\d{9}\b", upper):
        return "GBP", "country_hint"
    if "€" in text:
        return "EUR", "symbol"
    if "£" in text:
        return "GBP", "symbol"
    if "¥" in text:
        return "JPY", "symbol"
    # Fiscal identifiers identify currency without merchant/location lookups.
    if FISCAL_INDIA_RE.search(text):
        return "INR", "tax_identifier"
    if "$" in text:
        return "USD", "ambiguous_symbol"
    return "INR", "default"


def currency_for_amount(text, amount_line):
    """Prefer explicit currency attached to the selected amount; flag conflicting evidence."""
    codes = r"USD|CAD|EUR|GBP|AUD|SGD|AED|INR|JPY|MYR"
    explicit = lambda value: set(re.findall(r"\b(" + codes + r")\b", value.upper()))
    local = amount_line or ""
    local_codes = explicit(local)
    document_codes = explicit(text)
    if len(local_codes) == 1:
        code = next(iter(local_codes))
        return code, "explicit_code", False
    if len(local_codes) > 1:
        code, source = detect_currency(text)
        return code, source, True
    local_code, local_source = detect_currency(local)
    if local_source in ("symbol", "explicit_code"):
        return local_code, local_source, bool(document_codes - {local_code})
    code, source = detect_currency(text)
    return code, source, len(document_codes) > 1


def _head_text(text, lines=15):
    """Header + item region; excludes marketing footers ("Now on Netflix")."""
    return "\n".join(text.splitlines()[:lines])


def classify(text, vendor, amount, items=None):
    haystack = " ".join(filter(None, [vendor, _head_text(text),
                                      " ".join(items or [])]))
    # Policy footers describe a merchant's terms, not money received.
    haystack = re.sub(r"\b(?:no\s+refunds?|refund(?:s)?\s+(?:policy|within|available)|refund\s*(?:/|and)\s*exchange\s+policy)\b", "", haystack, flags=re.I)
    tx_type = "Income" if INCOME_RE.search(haystack) else "Expense"
    if re.search(r"\bmaid\s+salary\b", haystack, re.I) and not re.search(r"refund|reimbursement|credited", haystack, re.I):
        tx_type = "Expense"
    if amount is not None and amount < 0:
        tx_type = "Income"

    if tx_type == "Income":
        low = haystack.lower()
        income = "OTHER_INCOME"
        for name, pattern in (("COMMISSION", r"commission"),
                              ("CAPITAL_GAINS", r"capital\s+gains?"),
                              ("BONUS", r"bonus"),
                              ("PENSION", r"pension"),
                              ("SIDE_HUSTLE", r"gig\s+work|side\s+hustle|part[- ]time"),
                              ("SALARY", r"salary|payroll|payslip"),
                              ("FREELANCE", r"freelance"),
                              ("BUSINESS", r"business"),
                              ("DIVIDENDS", r"dividend"),
                              ("INTEREST", r"interest"),
                              ("RENTAL_INCOME", r"rent"),
                              ("CASHBACK_REWARDS", r"cashback|reward"),
                              ("TAX_REFUND", r"tax\s+refund"),
                              ("GIFTS_RECEIVED", r"gift")):
            if re.search(pattern, low, re.I):
                income = name
                break
        return tx_type, None, income

    return tx_type, classify_expense(haystack, vendor=vendor, items=items), None


def category_candidates(haystack, vendor=None, items=None):
    """Rank distinct merchant and product evidence; repeated boilerplate adds no votes."""
    matches = []
    for index, (name, pattern) in enumerate(CATEGORY_RULES):
        if not pattern.search(haystack):
            continue
        if name == "RENT" and RENT_EXCEPTION_RE.search(haystack):
            continue
        score = 1 + 4 * bool(vendor and pattern.search(vendor))
        score += 2 * bool(any(pattern.search(item) for item in (items or [])))
        matches.append((name, score, index))
    return sorted(matches, key=lambda candidate: (-candidate[1], candidate[2]))


def classify_expense(haystack, vendor=None, items=None):
    matches = category_candidates(haystack, vendor, items)
    if matches:
        # Explicit movement and fee rules retain their accounting precedence;
        # ordinary categories can use stronger merchant/product evidence.
        first = min(matches, key=lambda candidate: candidate[2])
        if first[0] in MOVEMENT_CATEGORIES or first[0] in {"BANK_CHARGES", "CARD_FEES", "LOAN_INTEREST"}:
            return first[0]
        return matches[0][0]
    if FOOD_ITEM_RE.search(haystack) or FOOD_SUBSTRING_RE.search(haystack):
        return "RESTAURANTS"
    return "OTHERS"


def is_recurring(text, vendor, items=None):
    haystack = " ".join(filter(None, [vendor, _head_text(text),
                                      " ".join(items or [])]))
    if RENT_EXCEPTION_RE.search(haystack):
        return False
    return bool(RECURRING_RE.search(haystack))


def convert_amount(amount, currency, target, rates):
    """Estimate display conversions using decimal provider rates."""
    source = "INR" if currency == "₹" else (currency or "").upper()
    target = (target or "INR").upper()

    def rate(code):
        if code == "USD":
            return Decimal(1)
        try:
            value = Decimal(str(rates.get(code)))
            if value.is_finite() and value > 0:
                return value
        except InvalidOperation:
            pass
        return None

    try:
        value = Decimal(str(amount))
        if not value.is_finite():
            value = None
    except InvalidOperation:
        value = None

    def convert(code):
        if value is None:
            return None
        try:
            if source == code:
                converted = value
            else:
                source_rate, target_rate = rate(source), rate(code)
                if source_rate is None or target_rate is None:
                    return None
                converted = value * target_rate / source_rate
            return float(converted.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
        except (ArithmeticError, ValueError):
            return None

    return {
        "amountInr": convert("INR"),
        "amountUsd": convert("USD"),
        "amountDefault": convert(target),
        "defaultCurrency": target,
    }


def parse_document(text, date_order="auto", rates=None, target_currency="INR",
                   convert=True, default_currency="INR", category_search=None, example_id=None):
    """Turn OCR text into the receipt document plus evidence/checks."""
    text = text or ""
    purchase_text = merchant_text(text)
    vendor = extract_vendor(purchase_text)
    amount, amount_line, amount_source = extract_amount_exact(text)
    date, date_match = extract_date(text, date_order)
    inferred_order, date_source = infer_date_order(text)
    ambiguous_date = False
    if date_order == "auto" and not inferred_order and date_match:
        numeric = re.fullmatch(r"(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}", date_match)
        ambiguous_date = bool(numeric and int(numeric[1]) <= 12 and int(numeric[2]) <= 12
                              and int(numeric[1]) != int(numeric[2]))
        if ambiguous_date:
            date = None
    currency, currency_source, currency_conflict = currency_for_amount(text, amount_line)
    if currency_source == "default":
        currency = (default_currency or "INR").upper()
    items = extract_items(purchase_text)
    tx_type, expense_category, income_category = classify(
        purchase_text, vendor, amount, items)
    category_source = "rule" if tx_type == "Income" or expense_category != "OTHERS" else "default"
    category_evidence = None
    if category_search is not None and tx_type == "Expense" and expense_category == "OTHERS":
        query = " ".join(filter(None, [vendor, " ".join(items), _head_text(purchase_text)]))
        category, category_evidence = category_search.search(query, exclude_id=example_id)
        if category:
            expense_category, category_source = category, "vector"
    haystack = " ".join(filter(None, [vendor, _head_text(purchase_text), " ".join(items)]))
    movement_category = expense_category if expense_category in MOVEMENT_CATEGORIES else classify_expense(haystack)
    transaction_kind = "STANDARD"
    if movement_category in MOVEMENT_CATEGORIES:
        transaction_kind = "INVESTMENT" if movement_category in INVESTMENT_CATEGORIES else "TRANSFER"
        expense_category = movement_category if tx_type == "Expense" else None
        income_category = movement_category if tx_type == "Income" else None
    elif tx_type == "Income" and income_category != "TAX_REFUND":
        if re.search(r"\breimbursement\b|\bexpense\s+repaid\b", haystack, re.I):
            transaction_kind = "REIMBURSEMENT"
        elif re.search(r"\brefund(?:ed)?\b|\bcredit\s+note\b", haystack, re.I) or amount is not None and amount < 0:
            transaction_kind = "REFUND"
        if transaction_kind in ("REFUND", "REIMBURSEMENT"):
            expense_category, income_category = classify_expense(haystack), None
    recurring = False if transaction_kind in ("REFUND", "REIMBURSEMENT") else is_recurring(purchase_text, vendor, items)

    if items:
        description = "Items: " + ", ".join(items[:6])
    elif vendor:
        label = (expense_category or income_category or "OTHERS").replace("_", " ").title()
        description = f"{label} at {vendor}"
    else:
        description = ""

    doc = {
        "transactionKind": transaction_kind,
        "originalTransactionId": None,
        "subcategory": None,
        "category": expense_category or income_category,
        "vendor": vendor,
        "amount": float(abs(amount)) if amount is not None else 0.0,  # Legacy numeric adapter; arithmetic is Decimal.
        "transactionType": tx_type,
        "expenseCategory": expense_category,
        "incomeCategory": income_category,
        "currency": currency,
        "description": description,
        "date": date,
        "recurring": recurring,
    }
    if convert and amount is not None and rates:
        doc.update(convert_amount(abs(amount), currency, target_currency, rates))

    warnings = []
    if not vendor:
        warnings.append("no_vendor")
    if amount is None:
        warnings.append("no_amount")
    elif not (0 <= abs(amount) < 10_000_000):
        warnings.append("amount_out_of_range")
    if not date:
        warnings.append("no_date")
    elif not (1990 <= int(date[:4]) <= dt.date.today().year + 1):
        warnings.append("date_out_of_range")
    if currency_conflict:
        warnings.append("currency_conflict")
    if currency_source == "default":
        warnings.append("currency_defaulted")
    if currency_source == "ambiguous_symbol":
        warnings.append("currency_ambiguous")
    if not items:
        warnings.append("no_line_items")
    if ambiguous_date:
        warnings.append("date_ambiguous")
    if category_source == "default":
        warnings.append("category_uncertain")
    ranked_categories = category_candidates(haystack, vendor, items)
    if (transaction_kind == "STANDARD" and tx_type == "Expense" and len(ranked_categories) > 1
            and ranked_categories[0][1] == ranked_categories[1][1] and ranked_categories[0][1] > 1):
        warnings.append("category_conflict")
    if amount_source in ("max_amount", "tax_summary_calculated", "tax_summary_reconciled"):
        warnings.append("amount_uncertain")
    if amount_source == "tax_summary_conflict":
        warnings.append("amount_tax_mismatch")
    if amount_line and any(clean_line(line) in clean_line(amount_line)
                           for line in getattr(text, "uncertain_lines", ()) if clean_line(line)):
        warnings.append("amount_low_ocr_confidence")

    evidence = {
        "amount_source": amount_source,
        "amount_decimal": format(abs(amount), ".2f") if amount is not None else None,
        "amount_line": amount_line,
        "date_match": date_match,
        "date_order": inferred_order if date_order == "auto" else date_order,
        "date_order_source": date_source if date_order == "auto" else "configured",
        "currency_source": currency_source,
        "items": items[:10],
        "category_source": category_source,
        "category_candidates": [{"category": name, "score": score} for name, score, _ in ranked_categories[:3]],
        "layout_merged_rows": getattr(text, "merged_rows", 0),
    }
    if category_evidence is not None:
        evidence["category_search"] = category_evidence
    return doc, evidence, warnings
