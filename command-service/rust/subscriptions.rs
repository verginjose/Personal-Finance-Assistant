use chrono::{Days, Months, NaiveDate, Utc};
use rust_decimal::Decimal;
use sqlx::PgPool;
use uuid::Uuid;

type Source = (
    Uuid,
    String,
    Decimal,
    String,
    Option<String>,
    NaiveDate,
    bool,
    Option<String>,
    Option<String>,
);

pub(crate) async fn reconcile(
    db: &PgPool,
    source_id: i64,
    newly_created: bool,
) -> sqlx::Result<()> {
    let mut tx = db.begin().await?;
    let source: Option<Source> = sqlx::query_as(
        "SELECT user_id,name,amount,currency,recurring_period,created_at::date,
                recurring AND deleted_at IS NULL AND type='EXPENSE',transaction_kind,category
         FROM finance.transaction_entries WHERE id=$1 FOR UPDATE",
    )
    .bind(source_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((user, name, amount, currency, period, anchor, enabled, kind, category)) = source
    else {
        return Ok(());
    };
    let period = period.filter(|_| {
        enabled
            && crate::entries::supports_recurrence(
                kind.as_deref().unwrap_or("STANDARD"),
                category.as_deref(),
            )
    });
    if let Some(period) = period {
        let existing: Option<(String, bool)> = sqlx::query_as(
            "SELECT period,period_locked FROM finance.subscriptions WHERE source_entry_id=$1 FOR UPDATE",
        ).bind(source_id).fetch_optional(&mut *tx).await?;
        // An unlinked legacy subscription may represent a renamed or dismissed
        // source. An operator must resolve that association before rediscovery.
        if existing.is_none()
            && !newly_created
            && sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM finance.subscriptions
                           WHERE user_id=$1 AND currency=$2 AND source_entry_id IS NULL)",
            )
            .bind(user)
            .bind(&currency)
            .fetch_one(&mut *tx)
            .await?
        {
            return Ok(());
        }
        let effective = match existing.as_ref() {
            Some((stored, true)) => stored,
            _ => &period,
        };
        let next = calculate_next_charge(anchor, effective);
        let days = (next - Utc::now().date_naive()).num_days().max(0) as i32;
        sqlx::query(
            "INSERT INTO finance.subscriptions AS s
              (source_entry_id,user_id,name,amount,currency,period,next_charge_date,
               days_until_charge,active,source_enabled,detected_at,last_seen_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,true,now(),now())
             ON CONFLICT (source_entry_id) DO UPDATE SET
                name=CASE WHEN s.name_locked THEN s.name ELSE excluded.name END,
                amount=CASE WHEN s.amount_locked THEN s.amount ELSE excluded.amount END,
                currency=CASE WHEN s.amount_locked THEN s.currency ELSE excluded.currency END,
                period=excluded.period,
                next_charge_date=excluded.next_charge_date, days_until_charge=excluded.days_until_charge,
                source_enabled=true,last_seen_at=now()",
        )
        .bind(source_id).bind(user).bind(name).bind(amount).bind(currency).bind(effective)
        .bind(next).bind(days).execute(&mut *tx).await?;
    } else {
        sqlx::query("UPDATE finance.subscriptions SET source_enabled=false WHERE source_entry_id=$1 AND source_enabled")
            .bind(source_id).execute(&mut *tx).await?;
    }
    tx.commit().await
}

/// Roll the original billing cadence forward to the first future charge.
pub fn calculate_next_charge(last_charge: NaiveDate, period: &str) -> NaiveDate {
    crate::schedule::after(last_charge, Utc::now().date_naive(), period).unwrap_or(last_charge)
}

/// The occurrence immediately before `next_charge_date` for the old cadence.
pub fn previous_charge_date(next_charge: NaiveDate, period: &str) -> NaiveDate {
    match period {
        "DAILY" => next_charge - Days::new(1),
        "WEEKLY" => next_charge - Days::new(7),
        "MONTHLY" => next_charge
            .checked_sub_months(Months::new(1))
            .unwrap_or(next_charge),
        "YEARLY" => next_charge
            .checked_sub_months(Months::new(12))
            .unwrap_or(next_charge),
        _ => next_charge,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a disposable PostgreSQL database with db-init applied"]
    async fn concurrent_detection_preserves_overrides_and_matches_source_identity() {
        let url = std::env::var("PFA_AUDIT_DATABASE_URL").unwrap();
        let db = PgPool::connect(&url).await.unwrap();
        let database: String = sqlx::query_scalar("SELECT current_database()")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(database, "pfa_audit_test");
        let user = Uuid::new_v4();
        let sources: Vec<i64> = sqlx::query_scalar(
            "INSERT INTO finance.transaction_entries
             (user_id,name,amount,type,category,currency,created_at,recurring,recurring_period,next_run_date)
             VALUES ($1,'Same merchant',12,'EXPENSE','RENT','USD','2025-01-31',true,'MONTHLY','2025-02-28'),
                    ($1,'Same merchant',14,'EXPENSE','RENT','EUR','2025-01-30',true,'MONTHLY','2025-02-28')
             RETURNING id",
        ).bind(user).fetch_all(&db).await.unwrap();
        let (first, second) = tokio::join!(
            reconcile(&db, sources[0], false),
            reconcile(&db, sources[0], false)
        );
        first.unwrap();
        second.unwrap();
        reconcile(&db, sources[1], false).await.unwrap();
        let mut manual = db.begin().await.unwrap();
        sqlx::query(
            "UPDATE finance.subscriptions SET name='Manual rename',name_locked=true,
            amount=21.50,amount_locked=true,period='YEARLY',period_locked=true,active=false
            WHERE source_entry_id=$1",
        )
        .bind(sources[0])
        .execute(&mut *manual)
        .await
        .unwrap();
        manual.commit().await.unwrap();

        sqlx::query(
            "UPDATE finance.transaction_entries SET name='New merchant name',amount=15
            WHERE id=$1",
        )
        .bind(sources[0])
        .execute(&db)
        .await
        .unwrap();
        reconcile(&db, sources[0], false).await.unwrap();
        let rows: Vec<(String, Decimal, String, String, bool)> = sqlx::query_as(
            "SELECT name,amount,currency,period,active FROM finance.subscriptions
             WHERE user_id=$1 ORDER BY source_entry_id",
        )
        .bind(user)
        .fetch_all(&db)
        .await
        .unwrap();
        assert_eq!(
            rows,
            [
                (
                    "Manual rename".into(),
                    Decimal::new(2150, 2),
                    "USD".into(),
                    "YEARLY".into(),
                    false
                ),
                (
                    "Same merchant".into(),
                    Decimal::new(1400, 2),
                    "EUR".into(),
                    "MONTHLY".into(),
                    true
                ),
            ]
        );
        sqlx::query(
            "UPDATE finance.transaction_entries SET recurring=false,recurring_period=NULL,
            next_run_date=NULL WHERE id=$1",
        )
        .bind(sources[1])
        .execute(&db)
        .await
        .unwrap();
        reconcile(&db, sources[1], false).await.unwrap();
        assert!(
            !sqlx::query_scalar::<_, bool>(
                "SELECT source_enabled FROM finance.subscriptions
            WHERE source_entry_id=$1"
            )
            .bind(sources[1])
            .fetch_one(&db)
            .await
            .unwrap()
        );
    }
}
