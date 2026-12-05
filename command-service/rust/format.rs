use crate::{Result, bad};
use chrono::{NaiveDate, NaiveDateTime};
use rust_decimal::Decimal;
use serde_json::Value;

pub(crate) fn max_amount() -> Decimal {
    Decimal::new(999_999_999_999, 2)
}

pub(crate) fn parse_amount(value: &Value) -> Result<Decimal> {
    let number;
    let raw = match value {
        Value::String(raw) => raw.as_str(),
        Value::Number(value) => {
            number = value.to_string();
            &number
        }
        _ => return Err(bad("Invalid amount")),
    };
    parse_amount_text(raw)
}

pub(crate) fn parse_amount_text(raw: &str) -> Result<Decimal> {
    let (integer, fraction) = raw.split_once('.').unwrap_or((raw, ""));
    if integer.is_empty()
        || !integer.bytes().all(|byte| byte.is_ascii_digit())
        || fraction.len() > 2
        || !fraction.bytes().all(|byte| byte.is_ascii_digit())
        || raw.ends_with('.')
    {
        return Err(bad(
            "Use a nonnegative amount with at most two decimal places",
        ));
    }
    let amount = Decimal::from_str_exact(raw).map_err(|_| bad("Invalid amount"))?;
    if amount > max_amount() {
        return Err(bad("Amount exceeds 9,999,999,999.99"));
    }
    Ok(amount)
}

pub fn money(d: rust_decimal::Decimal) -> Value {
    serde_json::from_str(&d.to_string()).unwrap_or(Value::Null)
}
pub fn ts(v: &chrono::NaiveDateTime) -> String {
    format!("{}Z", v.to_string().replace(' ', "T"))
}

/// Accept both naive timestamps and the browser's `toISOString()` form
/// (RFC 3339 with `Z`/offset), normalising offsets to UTC.
pub fn datetime(value: &str) -> Result<NaiveDateTime> {
    let value = value.trim();
    if value.is_empty() {
        return Err(bad("Invalid date"));
    }
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(value) {
        return Ok(parsed.naive_utc());
    }
    for format in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
    ] {
        if let Ok(parsed) = NaiveDateTime::parse_from_str(value, format) {
            return Ok(parsed);
        }
    }
    if let Ok(parsed) = NaiveDate::parse_from_str(value, "%Y-%m-%d")
        && let Some(datetime) = parsed.and_hms_opt(0, 0, 0)
    {
        return Ok(datetime);
    }
    Err(bad("Invalid date"))
}

pub fn date(value: &str) -> Result<NaiveDate> {
    Ok(datetime(value)?.date())
}
