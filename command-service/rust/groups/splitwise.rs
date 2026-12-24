use super::{
    expenses::{ExpenseSource, add_expense_core},
    helpers::{actor, lock_group, members, require_admin},
    models::{ExpenseRequest, SplitDetail},
};
use crate::{App, JsonBody, Result, bad, cache, forbidden, idempotency};
use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use chrono::NaiveDate;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{Postgres, Transaction};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use uuid::Uuid;

const MAX_CSV_BYTES: usize = 512 * 1024;
const MAX_ROWS: usize = 1000;
const MAX_PARTICIPANTS: usize = 50;
const HEADER: &[&str] = &["date", "description", "category", "cost", "currency"];

#[derive(Deserialize)]
pub(crate) struct PreviewRequest {
    csv: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportRequest {
    csv: String,
    member_ids: Vec<Uuid>,
}

struct SplitwiseCsv {
    participants: Vec<String>,
    rows: Vec<ImportRow>,
    unknown_categories: BTreeSet<String>,
}

struct ImportRow {
    date: NaiveDate,
    description: String,
    category: &'static str,
    cost: Decimal,
    currency: String,
    payer: usize,
    shares: Vec<Decimal>,
    /// Stable identity for a CSV row, independent of the local member mapping
    /// and of the participant column order.
    fingerprint: String,
}

/// Hash the CSV's own view of a row: its date, description, raw category, cost,
/// currency and each participant's balance change. Using participant names
/// (sorted) instead of column positions lets a later export reorder columns
/// without changing the identity. The CSV has no expense ID, so an edited row
/// deliberately gets a new fingerprint.
fn row_fingerprint(
    date: NaiveDate,
    description: &str,
    category: &str,
    cost: Decimal,
    currency: &str,
    participants: &[String],
    balances: &[Decimal],
) -> String {
    let mut hasher = Sha256::new();
    let fields = [
        date.format("%Y-%m-%d").to_string(),
        description.trim().to_string(),
        category.trim().to_ascii_lowercase(),
        cost.normalize().to_string(),
        currency.trim().to_ascii_uppercase(),
    ];
    for field in fields {
        hasher.update((field.len() as u64).to_le_bytes());
        hasher.update(field.as_bytes());
    }
    let mut pairs: Vec<(String, String)> = participants
        .iter()
        .zip(balances)
        .map(|(name, balance)| {
            (
                name.trim().to_ascii_lowercase(),
                balance.normalize().to_string(),
            )
        })
        .collect();
    pairs.sort();
    for (name, balance) in pairs {
        hasher.update((name.len() as u64).to_le_bytes());
        hasher.update(name.as_bytes());
        hasher.update((balance.len() as u64).to_le_bytes());
        hasher.update(balance.as_bytes());
    }
    format!("{:x}", hasher.finalize())
}

impl ImportRow {
    fn is_payment(&self) -> bool {
        self.category == "SETTLEMENT"
    }

    fn expense(&self, member_ids: &[Uuid]) -> ExpenseRequest {
        ExpenseRequest {
            description: Some(self.description.clone()),
            amount: Some(json!(self.cost.to_string())),
            currency: Some(self.currency.clone()),
            paid_by: Some(member_ids[self.payer]),
            split_type: Some(
                if self.is_payment() {
                    "SETTLEMENT"
                } else {
                    "EXACT"
                }
                .into(),
            ),
            participants: None,
            expense_category: Some(self.category.into()),
            expense_date: Some(format!("{}T12:00:00", self.date)),
            split_details: Some(
                self.shares
                    .iter()
                    .zip(member_ids)
                    .map(|(share, member)| SplitDetail {
                        user_id: Some(*member),
                        value: Some(json!(share.to_string())),
                    })
                    .collect(),
            ),
            receipt_url: None,
        }
    }
}

fn category_key(raw: &str) -> Option<&'static str> {
    Some(match raw.to_ascii_lowercase().as_str() {
        "" | "general" | "uncategorized" => "OTHERS",
        "payment" => "SETTLEMENT",
        "cleaning" => "CLEANING",
        "electricity" => "ELECTRICITY",
        "heat/gas" => "GAS",
        "trash" => "TRASH",
        "tv/phone/internet" => "TV_PHONE_INTERNET",
        "water" => "WATER",
        "games" => "GAMING",
        "movies" => "MOVIES",
        "music" => "MUSIC",
        "sports" => "SPORTS",
        "dining out" => "RESTAURANTS",
        "groceries" => "GROCERIES",
        "liquor" => "LIQUOR",
        "electronics" => "ELECTRONICS",
        "furniture" => "FURNITURE",
        "household supplies" => "HOUSEHOLD_SUPPLIES",
        "maintenance" => "HOME_MAINTENANCE",
        "mortgage" => "HOME_LOAN_EMI",
        "pets" => "PETS",
        "rent" => "RENT",
        "services" => "HOME_SERVICES",
        "bicycle" => "BICYCLE",
        "bus/train" => "BUS_AND_TRAIN",
        "car" => "CAR",
        "gas/fuel" => "FUEL",
        "hotel" => "HOTEL_AND_STAYS",
        "parking" => "PARKING_AND_TOLLS",
        "plane" => "PLANE",
        "taxi" => "CAB_AND_AUTO",
        "childcare" => "CHILDCARE",
        "clothing" => "CLOTHING",
        "education" => "EDUCATION",
        "gifts" => "GIFTS_GIVEN",
        "insurance" => "INSURANCE",
        "medical expenses" => "MEDICAL_EXPENSES",
        "taxes" => "TAXES",
        "utilities: other" => "OTHER_UTILITIES",
        "entertainment: other" => "OTHER_ENTERTAINMENT",
        "food and drink: other" => "OTHER_FOOD_AND_DRINK",
        "home: other" => "OTHER_HOME",
        "transportation: other" => "OTHER_TRANSPORTATION",
        "life: other" => "OTHER_LIFE",
        _ => return None,
    })
}

fn decimal(value: &str) -> std::result::Result<Decimal, &'static str> {
    let (negative, magnitude) = match value.strip_prefix('-') {
        Some(magnitude) => (true, magnitude),
        None => (false, value),
    };
    let amount = crate::format::parse_amount_text(magnitude).map_err(|_| "invalid amount")?;
    let value = if negative { -amount } else { amount };
    if amount >= Decimal::from(10_000_000) {
        return Err("amounts must be below 10,000,000");
    }
    Ok(value)
}

fn parse_row(
    record: &csv::StringRecord,
    category: &'static str,
    participants: &[String],
) -> std::result::Result<ImportRow, &'static str> {
    let date = NaiveDate::parse_from_str(&record[0], "%Y-%m-%d").map_err(|_| "invalid date")?;
    let description = &record[1];
    if description.is_empty() || description.chars().count() > 100 {
        return Err("descriptions must have 1 to 100 characters");
    }
    let cost = decimal(&record[3])?;
    if cost <= Decimal::ZERO {
        return Err("zero or negative costs need to be entered manually");
    }
    let currency = record[4].to_ascii_uppercase();
    crate::currency::require_supported(&currency).map_err(|_| "unsupported currency")?;

    let balances: Vec<Decimal> = record
        .iter()
        .skip(HEADER.len())
        .map(|field| {
            if field.is_empty() {
                Ok(Decimal::ZERO)
            } else {
                decimal(field)
            }
        })
        .collect::<std::result::Result<_, _>>()?;
    if balances.iter().sum::<Decimal>() != Decimal::ZERO {
        return Err("member balance changes do not add up to zero");
    }
    let mut credited = balances
        .iter()
        .enumerate()
        .filter(|(_, amount)| **amount > Decimal::ZERO);
    let (payer, credit) = credited
        .next()
        .ok_or("the export does not identify a payer")?;
    if credited.next().is_some() || *credit > cost {
        return Err("the export does not identify a single payer for this cost");
    }
    if category == "SETTLEMENT"
        && (*credit != cost || balances.iter().filter(|b| **b < Decimal::ZERO).count() != 1)
    {
        return Err("a payment must have one sender and one recipient for the full amount");
    }

    // CSV member columns are paid-minus-owed. Assuming a single payer,
    // their own share is the cost less their credit. Other shares are debits.
    let mut shares: Vec<Decimal> = balances
        .iter()
        .map(|balance| {
            if *balance < Decimal::ZERO {
                -*balance
            } else {
                Decimal::ZERO
            }
        })
        .collect();
    shares[payer] = cost - credit;
    let fingerprint = row_fingerprint(
        date,
        description,
        &record[2],
        cost,
        &currency,
        participants,
        &balances,
    );
    Ok(ImportRow {
        date,
        description: description.into(),
        category,
        cost,
        currency,
        payer,
        shares,
        fingerprint,
    })
}

fn parse_csv(data: &str) -> Result<SplitwiseCsv> {
    if data.len() > MAX_CSV_BYTES {
        return Err(bad("Splitwise CSVs can be up to 512 KB"));
    }
    let mut reader = csv::ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(data.trim_start_matches('\u{feff}').as_bytes());
    let header = reader
        .headers()
        .map_err(|_| bad("Could not read the Splitwise CSV header"))?;
    let participants: Vec<String> = header
        .iter()
        .skip(HEADER.len())
        .map(str::to_owned)
        .collect();
    if !header
        .iter()
        .take(HEADER.len())
        .map(str::to_ascii_lowercase)
        .eq(HEADER.iter().copied())
        || participants.is_empty()
        || participants.len() > MAX_PARTICIPANTS
        || participants.iter().any(String::is_empty)
    {
        return Err(bad(
            "Expected Date, Description, Category, Cost, Currency and participant columns from a Splitwise group export",
        ));
    }

    let mut rows = Vec::new();
    let mut unknown_categories = BTreeSet::new();
    for record in reader.records() {
        let record = record.map_err(|err| {
            let location = err.position().map_or(0, csv::Position::line);
            bad(&format!("CSV line {location} does not match the header"))
        })?;
        if record.iter().all(str::is_empty) {
            continue;
        }
        if record[1].eq_ignore_ascii_case("total balance")
            && record[2].is_empty()
            && record[3].is_empty()
        {
            continue;
        }
        if rows.len() == MAX_ROWS {
            return Err(bad("Import up to 1,000 expenses and payments per CSV"));
        }
        let category = category_key(&record[2]).unwrap_or_else(|| {
            unknown_categories.insert(record[2].to_owned());
            "OTHERS"
        });
        let line = record.position().map_or(0, csv::Position::line);
        rows.push(
            parse_row(&record, category, &participants)
                .map_err(|msg| bad(&format!("CSV line {line}: {msg}")))?,
        );
    }
    if rows.is_empty() {
        return Err(bad("There are no expenses or payments in this file"));
    }
    Ok(SplitwiseCsv {
        participants,
        rows,
        unknown_categories,
    })
}

async fn check_admin(tx: &mut Transaction<'_, Postgres>, group_id: i64, user: Uuid) -> Result<()> {
    lock_group(tx, group_id).await?;
    let admin = require_admin(tx, group_id, user).await?;
    if admin.is_archived {
        return Err(forbidden("Only an active group admin can import expenses"));
    }
    Ok(())
}

fn row_fingerprints(csv: &SplitwiseCsv) -> Vec<String> {
    csv.rows.iter().map(|row| row.fingerprint.clone()).collect()
}

/// The rows in an export that are not already represented in this group. The
/// nth occurrence of a repeated identical row is new only when n exceeds the
/// number already imported, so a weekly export can overlap freely.
fn new_row_flags(csv: &SplitwiseCsv, imported: &HashMap<String, usize>) -> Vec<bool> {
    let mut seen: HashMap<&str, usize> = HashMap::new();
    csv.rows
        .iter()
        .map(|row| {
            let count = seen.entry(row.fingerprint.as_str()).or_default();
            *count += 1;
            *count > imported.get(&row.fingerprint).copied().unwrap_or(0)
        })
        .collect()
}

fn row_occurrences(csv: &SplitwiseCsv) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for row in &csv.rows {
        *counts.entry(row.fingerprint.clone()).or_insert(0) += 1;
    }
    counts
}

async fn imported_occurrences(
    db: &mut sqlx::PgConnection,
    group_id: i64,
    fingerprints: &[String],
) -> Result<HashMap<String, usize>> {
    if fingerprints.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query_as::<_, (String, i32)>(
        "SELECT fingerprint, occurrences FROM groups.splitwise_import_rows
         WHERE group_id=$1 AND fingerprint = ANY($2)",
    )
    .bind(group_id)
    .bind(fingerprints)
    .fetch_all(&mut *db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(fingerprint, count)| (fingerprint, count.max(0) as usize))
        .collect())
}

async fn remember_imported_rows(
    tx: &mut Transaction<'_, Postgres>,
    group_id: i64,
    csv: &SplitwiseCsv,
) -> Result<()> {
    for (fingerprint, occurrences) in row_occurrences(csv) {
        sqlx::query(
            "INSERT INTO groups.splitwise_import_rows AS imported (group_id, fingerprint, occurrences)
             VALUES ($1,$2,$3)
             ON CONFLICT (group_id, fingerprint) DO UPDATE
             SET occurrences = GREATEST(imported.occurrences, EXCLUDED.occurrences),
                 imported_at = now()",
        )
        .bind(group_id)
        .bind(fingerprint)
        .bind(occurrences as i32)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

pub(super) async fn release_imported_row(
    tx: &mut Transaction<'_, Postgres>,
    group_id: i64,
    expense_id: i64,
) -> Result<()> {
    // The caller holds the same group lock as import. A tracked expense
    // releases one occurrence even when the export contains identical rows.
    sqlx::query(
        "DELETE FROM groups.splitwise_import_rows AS imported
         USING groups.shared_expenses AS expense
         WHERE expense.id=$2 AND expense.group_id=$1 AND imported.group_id=$1
           AND imported.fingerprint=expense.splitwise_fingerprint AND imported.occurrences=1",
    )
    .bind(group_id)
    .bind(expense_id)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "UPDATE groups.splitwise_import_rows AS imported
         SET occurrences=occurrences-1
         FROM groups.shared_expenses AS expense
         WHERE expense.id=$2 AND expense.group_id=$1 AND imported.group_id=$1
           AND imported.fingerprint=expense.splitwise_fingerprint AND imported.occurrences>1",
    )
    .bind(group_id)
    .bind(expense_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(crate) async fn preview(
    State(app): State<App>,
    headers: HeaderMap,
    Path(group_id): Path<i64>,
    JsonBody(input): JsonBody<PreviewRequest>,
) -> Result<Json<Value>> {
    let user = actor(&headers)?;
    let mut tx = app.db.begin().await?;
    check_admin(&mut tx, group_id, user).await?;
    tx.commit().await?;

    let csv = parse_csv(&input.csv)?;
    let fingerprints = row_fingerprints(&csv);
    let mut conn = app.db.acquire().await?;
    let previous = imported_occurrences(&mut conn, group_id, &fingerprints).await?;
    let flags = new_row_flags(&csv, &previous);
    let new_rows = flags.iter().filter(|is_new| **is_new).count();
    let new_payments = csv
        .rows
        .iter()
        .zip(&flags)
        .filter(|(row, is_new)| **is_new && row.is_payment())
        .count();
    let mut totals: BTreeMap<&str, (Decimal, Decimal)> = BTreeMap::new();
    let mut payments = 0;
    for row in &csv.rows {
        let (spent, settled) = totals.entry(&row.currency).or_default();
        if row.is_payment() {
            *settled += row.cost;
            payments += 1;
        } else {
            *spent += row.cost;
        }
    }
    Ok(Json(json!({
        "participants": csv.participants,
        "expenses": csv.rows.len() - payments,
        "payments": payments,
        "newRows": new_rows,
        "newExpenses": new_rows - new_payments,
        "newPayments": new_payments,
        "alreadyImportedRows": csv.rows.len() - new_rows,
        "uncategorizedLabels": csv.unknown_categories,
        "totals": totals.into_iter().map(|(currency, (expenses, payments))| {
            json!({"currency":currency,"expenses":expenses.to_string(),"payments":payments.to_string()})
        }).collect::<Vec<_>>(),
    })))
}

pub(crate) async fn import(
    State(app): State<App>,
    headers: HeaderMap,
    Path(group_id): Path<i64>,
    JsonBody(input): JsonBody<ImportRequest>,
) -> Result<Json<Value>> {
    let user = actor(&headers)?;
    let key = idempotency::online_key(&headers)?;
    let mut tx = app.db.begin().await?;
    let replay = idempotency::claim(
        &mut tx,
        user,
        key,
        "group.splitwise.import",
        &(group_id, &input),
    )
    .await?;
    check_admin(&mut tx, group_id, user).await?;
    if let Some(response) = replay {
        tx.commit().await?;
        return Ok(Json(response));
    }
    let csv = parse_csv(&input.csv)?;
    let current_members = members(&mut tx, group_id).await?;
    let mapped: HashSet<Uuid> = input.member_ids.iter().copied().collect();
    if input.member_ids.len() != csv.participants.len()
        || mapped.len() != csv.participants.len()
        || !mapped.iter().all(|id| {
            current_members
                .iter()
                .any(|m| m.user_id == *id && m.status == "ACCEPTED")
        })
    {
        return Err(bad(
            "Match every CSV participant to a different accepted group member",
        ));
    }

    let contents = input
        .csv
        .trim()
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n");
    let checksum = format!("{:x}", Sha256::digest(contents.as_bytes()));
    let uses_row_dedupe = sqlx::query_scalar::<_, bool>(
        "INSERT INTO groups.splitwise_imports AS imports (group_id, file_hash, uses_row_dedupe)
         VALUES ($1,$2,true)
         ON CONFLICT (group_id,file_hash) DO UPDATE SET uses_row_dedupe=imports.uses_row_dedupe
         RETURNING uses_row_dedupe",
    )
    .bind(group_id)
    .bind(&checksum)
    .fetch_one(&mut *tx)
    .await?;
    if !uses_row_dedupe {
        // Older file receipts can predate row counts. Seed their counts on
        // replay, then use row deduplication for subsequent imports.
        remember_imported_rows(&mut tx, group_id, &csv).await?;
        sqlx::query(
            "UPDATE groups.splitwise_imports SET uses_row_dedupe=true
             WHERE group_id=$1 AND file_hash=$2",
        )
        .bind(group_id)
        .bind(&checksum)
        .execute(&mut *tx)
        .await?;
        let response = json!({
            "alreadyImported": true,
            "imported": 0,
            "skipped": csv.rows.len(),
        });
        idempotency::finish(&mut tx, user, key, &response).await?;
        tx.commit().await?;
        return Ok(Json(response));
    }

    let fingerprints = row_fingerprints(&csv);
    let previous = imported_occurrences(&mut tx, group_id, &fingerprints).await?;
    let flags = new_row_flags(&csv, &previous);
    let mut evict = HashSet::new();
    let mut changes = Vec::new();
    let mut imported = 0;
    let mut skipped = 0;
    for (row, is_new) in csv.rows.iter().zip(flags) {
        if !is_new {
            skipped += 1;
            continue;
        }
        let outcome = add_expense_core(
            &mut tx,
            group_id,
            &row.expense(&input.member_ids),
            user,
            ExpenseSource::SplitwiseImport,
        )
        .await?;
        sqlx::query("UPDATE groups.shared_expenses SET splitwise_fingerprint=$2 WHERE id=$1")
            .bind(outcome.expense_id)
            .bind(&row.fingerprint)
            .execute(&mut *tx)
            .await?;
        evict.extend(outcome.evict_users);
        changes.extend(outcome.changes);
        imported += 1;
    }
    remember_imported_rows(&mut tx, group_id, &csv).await?;
    let response = json!({
        "alreadyImported": imported == 0,
        "imported": imported,
        "skipped": skipped,
    });
    idempotency::finish(&mut tx, user, key, &response).await?;
    tx.commit().await?;
    cache::evict_users(&app, &evict.into_iter().collect::<Vec<_>>()).await;
    cache::evict_group(
        &app,
        group_id,
        &current_members
            .iter()
            .map(|m| m.user_id)
            .collect::<Vec<_>>(),
    )
    .await;
    app.events.publish_changes(changes).await;
    Ok(Json(response))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconstructs_expenses_and_payments_without_importing_the_balance_footer() {
        let csv = parse_csv(concat!(
            "\u{feff}Date,Description,Category,Cost,Currency,Alice,Bob,Casey\r\n",
            "2026-06-01,\"Dinner, for two\",Dining out,30.50,USD,10.00,-10.00,0.00\r\n",
            "2026-06-02,Bob paid Alice,Payment,10.00,USD,-10.00,10.00,0.00\r\n",
            "\r\n2026-06-03,Total balance, , ,USD,0.00,0.00,0.00\r\n",
        ))
        .unwrap();
        let members = [Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3)];
        assert_eq!(csv.rows.len(), 2);
        assert_eq!(csv.participants, ["Alice", "Bob", "Casey"]);
        let expense = csv.rows[0].expense(&members);
        assert_eq!(expense.paid_by, Some(members[0]));
        assert_eq!(expense.expense_category.as_deref(), Some("RESTAURANTS"));
        let shares = expense.split_details.unwrap();
        assert_eq!(shares[0].value, Some(json!("20.50")));
        assert_eq!(shares[1].value, Some(json!("10.00")));
        assert_eq!(shares[2].value, Some(json!("0")));
        let payment = csv.rows[1].expense(&members);
        assert_eq!(payment.paid_by, Some(members[1]));
        assert_eq!(payment.split_type.as_deref(), Some("SETTLEMENT"));
        let shares = payment.split_details.unwrap();
        assert_eq!(shares[0].value, Some(json!("10.00")));
        for share in &shares[1..] {
            assert_eq!(
                crate::format::parse_amount(share.value.as_ref().unwrap()).unwrap(),
                Decimal::ZERO
            );
        }
    }

    #[test]
    fn fingerprints_do_not_depend_on_participant_column_order() {
        let first = parse_csv(
            "Date,Description,Category,Cost,Currency,Alice,Bob\n\
             2026-06-01,Dinner,Dining out,30.50,USD,10.00,-10.00\n",
        )
        .unwrap();
        let reordered = parse_csv(
            "Date,Description,Category,Cost,Currency,Bob,Alice\n\
             2026-06-01,Dinner,Dining out,30.50,USD,-10.00,10.00\n",
        )
        .unwrap();
        assert_eq!(first.rows[0].fingerprint, reordered.rows[0].fingerprint);
    }

    #[test]
    fn fingerprints_change_when_the_row_changes() {
        let original = parse_csv(
            "Date,Description,Category,Cost,Currency,Alice,Bob\n\
             2026-06-01,Dinner,Dining out,30.50,USD,10.00,-10.00\n",
        )
        .unwrap();
        let edited = parse_csv(
            "Date,Description,Category,Cost,Currency,Alice,Bob\n\
             2026-06-01,Dinner,Dining out,41.00,USD,20.50,-20.50\n",
        )
        .unwrap();
        assert_ne!(original.rows[0].fingerprint, edited.rows[0].fingerprint);
    }

    #[test]
    fn an_export_only_adds_occurrences_beyond_what_was_imported() {
        let csv = parse_csv(
            "Date,Description,Category,Cost,Currency,Alice,Bob\n\
             2026-06-01,Dinner,Dining out,30.50,USD,10.00,-10.00\n\
             2026-06-01,Dinner,Dining out,30.50,USD,10.00,-10.00\n\
             2026-06-02,Taxi,Transportation: other,12.00,USD,6.00,-6.00\n",
        )
        .unwrap();
        let repeated = csv.rows[0].fingerprint.clone();
        let unique = csv.rows[2].fingerprint.clone();
        let mut imported = HashMap::new();
        assert_eq!(new_row_flags(&csv, &imported), vec![true, true, true]);
        imported.insert(repeated.clone(), 1);
        assert_eq!(new_row_flags(&csv, &imported), vec![false, true, true]);
        imported.insert(repeated.clone(), 2);
        imported.insert(unique.clone(), 1);
        assert_eq!(new_row_flags(&csv, &imported), vec![false, false, false]);
        let counts = row_occurrences(&csv);
        assert_eq!(counts[&repeated], 2);
        assert_eq!(counts[&unique], 1);
    }

    #[test]
    fn detects_rows_that_cannot_be_imported_without_guessing() {
        for tails in [
            "10,USD,4,-3,0",
            "10,USD,2,3,-5",
            "10,USD,0,0,0",
            "-10,USD,4,-4,0",
        ] {
            let data = format!(
                "Date,Description,Category,Cost,Currency,Alice,Bob,Casey\n2026-06-01,Dinner,General,{tails}\n"
            );
            assert!(parse_csv(&data).is_err());
        }
    }
}
