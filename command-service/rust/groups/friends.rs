use super::helpers::{Notice, actor, display_name, send_notices};
use crate::{App, JsonBody, Result, bad, cache, notifications};
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AddFriend {
    user_id: Uuid,
}

pub(crate) async fn add_friend(
    State(app): State<App>,
    headers: HeaderMap,
    JsonBody(body): JsonBody<AddFriend>,
) -> Result<Response> {
    let user = actor(&headers)?;
    let peer = body.user_id;
    if user == peer {
        return Err(bad("Choose another Varavu account"));
    }
    let mut pair = [user, peer];
    pair.sort_unstable();

    let mut tx = app.db.begin().await?;
    let sender_name = display_name(&mut tx, user).await?;
    let peer_name = sqlx::query_scalar::<_, String>(
        "SELECT username FROM auth.users WHERE id=$1 AND enabled AND account_non_locked",
    )
    .bind(peer)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| bad("Varavu account not found"))?;

    let currency = sqlx::query_scalar::<_, Option<String>>(
        "SELECT default_currency FROM auth.users WHERE id=$1",
    )
    .bind(user)
    .fetch_one(&mut *tx)
    .await?
    .unwrap_or_else(|| "INR".to_owned());

    // The active pair index serializes crossed invitations and retries.
    let group_id = sqlx::query_scalar::<_, i64>(
        "INSERT INTO groups.expense_groups (friend_pair,name,created_by,currency,created_at,is_deleted)
         VALUES ($1,'Direct expenses',$2,
             $3,now(),false)
         ON CONFLICT (friend_pair) WHERE friend_pair IS NOT NULL AND NOT is_deleted DO NOTHING
         RETURNING id",
    )
    .bind(pair.as_slice())
    .bind(user)
    .bind(&currency)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(group_id) = group_id else {
        let existing = sqlx::query_scalar::<_, i64>(
            "SELECT id FROM groups.expense_groups WHERE friend_pair=$1 AND NOT is_deleted",
        )
        .bind(pair.as_slice())
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| bad("This friend request changed. Try again."))?;
        return Ok(Json(json!({"id": existing, "created": false})).into_response());
    };

    crate::currency::require_supported(&currency)?;
    sqlx::query(
        "INSERT INTO groups.group_members (group_id,user_id,name,joined_at,status,is_archived,role)
         VALUES ($1,$2,$4,now(),'ACCEPTED',false,'MEMBER'),
                ($1,$3,$5,now(),'PENDING',false,'MEMBER')",
    )
    .bind(group_id)
    .bind(user)
    .bind(peer)
    .bind(&sender_name)
    .bind(&peer_name)
    .execute(&mut *tx)
    .await?;
    let changes = notifications::record_change(
        &mut tx,
        &[user, peer],
        "group",
        "friend-invite",
        &group_id.to_string(),
        Some(group_id),
        None,
        None,
    )
    .await?;
    crate::entries::outbox(&mut tx, user, "GROUP_CACHE", group_id).await?;
    tx.commit().await?;

    cache::evict_group(&app, group_id, &[user, peer]).await;
    send_notices(
        &app,
        vec![Notice::new(
            peer,
            group_id,
            "friend-invite",
            format!("{sender_name} sent you a friend request"),
            "INFO",
        )],
    )
    .await;
    app.events.publish_changes(changes).await;

    Ok((
        StatusCode::CREATED,
        Json(json!({"id": group_id, "created": true})),
    )
        .into_response())
}
