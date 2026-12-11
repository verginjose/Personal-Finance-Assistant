use chrono::{Datelike, Days, Months, NaiveDate};

/// Advance by one calendar period, restoring the billing day after clamping.
pub(crate) fn advance(date: NaiveDate, anchor: NaiveDate, period: &str) -> Option<NaiveDate> {
    match period {
        "DAILY" => date.checked_add_days(Days::new(1)),
        "WEEKLY" => date.checked_add_days(Days::new(7)),
        "MONTHLY" | "YEARLY" => {
            let months = if period == "MONTHLY" { 1 } else { 12 };
            let month = if period == "YEARLY" {
                date.with_day(1)?.with_month(anchor.month())?
            } else {
                date
            };
            month
                .with_day(1)?
                .checked_add_months(Months::new(months))
                .and_then(|first| (1..=anchor.day()).rev().find_map(|day| first.with_day(day)))
        }
        _ => None,
    }
}

/// First occurrence after both the original ledger date and the cutoff.
pub(crate) fn after(anchor: NaiveDate, cutoff: NaiveDate, period: &str) -> Option<NaiveDate> {
    let cutoff = cutoff.max(anchor);
    let candidate = match period {
        "DAILY" => cutoff,
        "WEEKLY" => {
            anchor.checked_add_days(Days::new(((cutoff - anchor).num_days() / 7 * 7) as u64))?
        }
        "MONTHLY" | "YEARLY" => {
            let month = if period == "YEARLY" {
                anchor.month()
            } else {
                cutoff.month()
            };
            let first = NaiveDate::from_ymd_opt(cutoff.year(), month, 1)?;
            let current = (1..=anchor.day())
                .rev()
                .find_map(|day| first.with_day(day))?;
            if current > cutoff {
                return Some(current);
            }
            current
        }
        _ => return None,
    };
    advance(candidate, anchor, period)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn date(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    #[test]
    fn billing_day_restores_after_short_months() {
        for (anchor, dates) in [
            ("2024-01-31", ["2024-02-29", "2024-03-31", "2024-04-30"]),
            ("2023-01-30", ["2023-02-28", "2023-03-30", "2023-04-30"]),
        ] {
            let anchor = date(anchor);
            let mut next = anchor;
            for expected in dates {
                next = advance(next, anchor, "MONTHLY").unwrap();
                assert_eq!(next, date(expected));
            }
        }
    }

    #[test]
    fn yearly_leap_day_and_resume_cutoff() {
        let anchor = date("2020-02-29");
        assert_eq!(
            after(anchor, date("2021-02-28"), "YEARLY"),
            Some(date("2022-02-28"))
        );
        assert_eq!(
            after(anchor, date("2024-02-28"), "YEARLY"),
            Some(date("2024-02-29"))
        );
        assert_eq!(
            after(anchor, date("2020-03-13"), "WEEKLY"),
            Some(date("2020-03-14"))
        );
        assert_eq!(
            after(anchor, date("2020-03-13"), "DAILY"),
            Some(date("2020-03-14"))
        );
        assert_eq!(after(anchor, anchor, ""), None);
    }
}
