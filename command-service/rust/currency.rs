use crate::{Result, bad};

pub(crate) fn require_supported(currency: &str) -> Result<()> {
    if matches!(
        currency,
        "INR"
            | "USD"
            | "EUR"
            | "GBP"
            | "AED"
            | "AUD"
            | "CAD"
            | "CHF"
            | "CNY"
            | "SGD"
            | "HKD"
            | "NZD"
            | "SEK"
            | "ZAR"
            | "BRL"
            | "MXN"
            | "THB"
            | "MYR"
            | "PHP"
    ) {
        Ok(())
    } else {
        Err(bad("Choose a supported two-decimal currency"))
    }
}
