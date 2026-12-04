//! Transactional claims and immutable outcomes for client operation keys.

use crate::{Error, Result, bad, server_error};
use axum::http::{HeaderMap, StatusCode};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

pub(crate) fn key(headers: &HeaderMap) -> Result<Option<&str>> {
    headers
        .get("x-idempotency-key")
        .map(|raw| {
            let key = raw
                .to_str()
                .map_err(|_| bad("Invalid X-Idempotency-Key"))?
                .trim();
            if key.is_empty() || key.len() > 120 {
                return Err(bad("X-Idempotency-Key must contain 1 to 120 bytes"));
            }
            Ok(key)
        })
        .transpose()
}

pub(crate) async fn claim(
    tx: &mut Transaction<'_, Postgres>,
    user: Uuid,
    key: Option<&str>,
    operation: &'static str,
    request: &impl Serialize,
) -> Result<Option<Value>> {
    let Some(key) = key else { return Ok(None) };
    let encoded = serde_json::to_vec(request)
        .map_err(|_| server_error("Could not encode the operation fingerprint"))?;
    let hash = Sha256::digest(encoded);
    let inserted = sqlx::query(
        "INSERT INTO finance.idempotency_records
         (user_id,idempotency_key,created_at,operation,request_hash)
         VALUES ($1,$2,now(),$3,$4) ON CONFLICT (user_id,idempotency_key) DO NOTHING",
    )
    .bind(user)
    .bind(key)
    .bind(operation)
    .bind(hash.as_slice())
    .execute(&mut **tx)
    .await?;
    if inserted.rows_affected() != 0 {
        return Ok(None);
    }

    // PostgreSQL waits for a concurrent owner to commit or abort the claim.
    // Keep the row locked while reading the outcome so cleanup cannot race it.
    let existing = sqlx::query_as::<_, (Option<String>, Option<Vec<u8>>, Option<Value>)>(
        "SELECT operation,request_hash,response FROM finance.idempotency_records
         WHERE user_id=$1 AND idempotency_key=$2 FOR UPDATE",
    )
    .bind(user)
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some((Some(name), Some(fingerprint), response)) = existing
        && name == operation
        && fingerprint == hash.as_slice()
    {
        return response
            .map(Some)
            .ok_or_else(|| server_error("Stored operation is missing its response"));
    }
    Err(Error(
        StatusCode::CONFLICT,
        "This operation key is already in use. Refresh before retrying.".into(),
    ))
}

pub(crate) async fn finish(
    tx: &mut Transaction<'_, Postgres>,
    user: Uuid,
    key: Option<&str>,
    response: &Value,
) -> Result<()> {
    if let Some(key) = key {
        sqlx::query(
            "UPDATE finance.idempotency_records SET response=$3
             WHERE user_id=$1 AND idempotency_key=$2",
        )
        .bind(user)
        .bind(key)
        .bind(response)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}
