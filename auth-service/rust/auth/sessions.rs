//! Login, refresh cookies, logout and short-lived SSE tickets.

use super::accounts::find_email;
use super::db;
use super::models::User;
use super::password::matches;
use super::rate_limit::{AdmissionError, rate};
use super::tokens::{
    bearer, cookie, identity, input_string, mint, refresh_ttl, session, session_response, version,
};
use crate::app::App;
use crate::config::now;
use crate::error::{Error, Result};
use aws_lc_rs::digest::{SHA256, digest};
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use redis::AsyncCommands;
use serde_json::Value;
use serde_json::json;
use uuid::Uuid;

fn fingerprint(token: &str) -> Vec<u8> {
    digest(&SHA256, token.as_bytes()).as_ref().to_vec()
}

// A retry can reproduce the same successor with the previous credential.
// Neither credential is recoverable from the database alone.
fn successor(old: &str, nonce: Uuid) -> String {
    let bytes = fingerprint(&format!("{old}:{nonce}"));
    Uuid::from_slice(&bytes[..16]).unwrap().to_string()
}

const LOGOUT_SESSION: &str = r#"
        local refresh, owner, sid = ARGV[1], ARGV[2], ARGV[3]
        if sid == '' then
            local lineage = redis.call('GET','refresh_lineage:'..refresh)
            if lineage then
                local lineage_owner, lineage_sid = string.match(lineage,'^([^|]+)|([^|]+)$')
                if lineage_owner ~= owner then return 0 end
                sid = lineage_sid
            end
        end
        if sid == '' then
            local record = redis.call('GET','refresh_token:'..refresh)
            if not record then
                local grace = redis.call('GET','refresh_grace:'..refresh)
                if grace then
                    local successor, grace_owner = string.match(grace,'^[^|]+|([^|]+)|([^|]+)|')
                    if grace_owner ~= owner then return 0 end
                    refresh = successor
                    record = redis.call('GET','refresh_token:'..refresh)
                end
            end
            if record then
                if string.match(record,'^([^|]+)|') ~= owner then return 0 end
                sid = string.match(record,'^[^|]+|[^|]+|[^|]+|([^|]+)$') or ''
            end
        end
        if sid ~= '' then
            redis.call('SET','revoked_session:'..sid,'1','EX',ARGV[4])
            refresh = redis.call('GET','session_refresh:'..sid) or ''
            redis.call('DEL','session_refresh:'..sid)
        end
        if refresh ~= '' then
            redis.call('DEL','refresh_token:'..refresh)
            redis.call('SREM',KEYS[1],refresh)
        end
        redis.call('SET',KEYS[2],'revoked','EX',ARGV[5])
        return 1
    "#;

pub(crate) async fn login(State(app): State<App>, Json(body): Json<Value>) -> Result<Response> {
    let email = input_string(&body, "email")?;
    let password = input_string(&body, "password")?;
    let failkey = format!("login_fail:{}", email.trim().to_lowercase());
    let failures: Option<i64> = app
        .redis
        .clone()
        .get(&failkey)
        .await
        .map_err(Error::internal)?;
    if failures.unwrap_or(0) >= 10 {
        return Err(Error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many failed attempts. Try again later.".into(),
        ));
    }
    // Hold a shared user-row lock until issuing the session. Password changes
    // take an exclusive lock, so an old-password login cannot mint a token
    // carrying the newly incremented session version.
    let mut transaction = db(&app).begin().await.map_err(Error::internal)?;
    let user = sqlx::query_as::<_, User>("SELECT * FROM auth.users WHERE email=$1 FOR SHARE")
        .bind(email)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(Error::internal)?;
    // A dummy BCrypt comparison gives unknown users the same expensive path.
    let encoded = user
        .as_ref()
        .map(|u| u.password.clone())
        .unwrap_or_else(|| "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy".into());
    let valid = matches(&app, password.into(), encoded).await?;
    if !valid
        || user
            .as_ref()
            .is_none_or(|u| !u.enabled || !u.account_non_locked)
    {
        redis::pipe()
            .atomic()
            .incr(&failkey, 1)
            .ignore()
            .expire(&failkey, 900)
            .ignore()
            .query_async::<()>(&mut app.redis.clone())
            .await
            .map_err(Error::internal)?;
        return Err(Error(
            StatusCode::UNAUTHORIZED,
            "Invalid email or password".into(),
        ));
    }
    let user = user.unwrap();
    let sv = version(&app, user.id).await?;
    let sid = Uuid::new_v4();
    let token = mint(&app, &user, sv, false, Some(sid))?;
    let refresh = Uuid::new_v4().to_string();
    sqlx::query("DELETE FROM auth.refresh_sessions WHERE expires_at <= now()")
        .execute(&mut *transaction)
        .await
        .map_err(Error::internal)?;
    sqlx::query(
        "INSERT INTO auth.refresh_sessions (sid,user_id,token_hash,expires_at)
                 VALUES ($1,$2,$3,now() + $4 * interval '1 second')",
    )
    .bind(sid)
    .bind(user.id)
    .bind(fingerprint(&refresh))
    .bind(refresh_ttl() as f64)
    .execute(&mut *transaction)
    .await
    .map_err(Error::internal)?;
    app.redis
        .clone()
        .del::<_, ()>(&failkey)
        .await
        .map_err(Error::internal)?;
    transaction.commit().await.map_err(Error::internal)?;
    Ok(session_response(session(&user, &token), &refresh))
}
pub fn refresh_input(headers: &HeaderMap, body: &Value) -> String {
    headers
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.split(';')
                .map(str::trim)
                .find_map(|s| s.strip_prefix("pfa_refresh=").filter(|v| !v.is_empty()))
        })
        .or_else(|| body.get("refreshToken").and_then(Value::as_str))
        .unwrap_or("")
        .to_string()
}
pub(crate) async fn refresh(
    State(app): State<App>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> std::result::Result<Response, AdmissionError> {
    let old = refresh_input(&headers, &body.map(|j| j.0).unwrap_or(Value::Null));
    if Uuid::parse_str(&old).is_err() {
        return Err(Error::unauthorized().into());
    }
    let hash = fingerprint(&old);
    let mut tx = db(&app).begin().await.map_err(Error::internal)?;
    // Lock one device across validation and rotation. PostgreSQL rechecks the
    // predicate after waiting, so a concurrent request takes the grace path.
    let (sid, owner, current, nonce) = sqlx::query_as::<_, (Uuid, Uuid, bool, Option<Uuid>)>(
        "SELECT sid, user_id, token_hash = $1, rotation_nonce
         FROM auth.refresh_sessions
         WHERE expires_at > clock_timestamp() AND
           (token_hash = $1 OR (previous_hash = $1 AND grace_until > clock_timestamp()))
         FOR UPDATE",
    )
    .bind(&hash)
    .fetch_optional(&mut *tx)
    .await
    .map_err(Error::internal)?
    .ok_or_else(Error::unauthorized)?;
    let user = sqlx::query_as::<_, User>(
        "SELECT * FROM auth.users WHERE id=$1 AND enabled AND account_non_locked",
    )
    .bind(owner)
    .fetch_optional(&mut *tx)
    .await
    .map_err(Error::internal)?
    .ok_or_else(Error::unauthorized)?;
    if app.home_safe {
        rate(&app, &format!("home:refresh:{owner}"), 10. / 60., 5.).await?;
    }
    let sv = version(&app, owner).await?;
    let token = mint(&app, &user, sv, false, Some(sid))?;
    let next = if current {
        let nonce = Uuid::new_v4();
        let next = successor(&old, nonce);
        sqlx::query(
            "UPDATE auth.refresh_sessions SET previous_hash=token_hash,
                     token_hash=$2, rotation_nonce=$3, grace_until=now()+interval '60 seconds',
                     expires_at=now()+$4 * interval '1 second' WHERE sid=$1",
        )
        .bind(sid)
        .bind(fingerprint(&next))
        .bind(nonce)
        .bind(refresh_ttl() as f64)
        .execute(&mut *tx)
        .await
        .map_err(Error::internal)?;
        next
    } else {
        successor(&old, nonce.ok_or_else(Error::unauthorized)?)
    };
    tx.commit().await.map_err(Error::internal)?;
    Ok(session_response(session(&user, &token), &next))
}
pub(crate) async fn logout(
    State(app): State<App>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Result<Response> {
    let c = identity(&app, &headers).await?;
    let refresh = refresh_input(&headers, &body.map(|j| j.0).unwrap_or(Value::Null));
    let bearer = bearer(&headers)?;
    let ttl = refresh_ttl()
        .max(
            crate::config::env("JWT_EXPIRATION", "900000")
                .parse::<u64>()
                .unwrap_or(900000)
                / 1000,
        )
        .max(120);
    // Delete before revoking access so an in-flight rotation finishes first.
    if let Some(sid) = c.sid {
        sqlx::query("DELETE FROM auth.refresh_sessions WHERE sid=$1 AND user_id=$2")
            .bind(sid)
            .bind(Uuid::parse_str(&c.user_id).map_err(|_| Error::unauthorized())?)
            .execute(db(&app))
            .await
            .map_err(Error::internal)?;
    }
    let allowed: bool = redis::Script::new(LOGOUT_SESSION)
        .key(format!("user_tokens:{}", c.sub))
        .key(format!("token_blacklist:{bearer}"))
        .arg(refresh)
        .arg(&c.user_id)
        .arg(c.sid.map(|sid| sid.to_string()).unwrap_or_default())
        .arg(ttl)
        .arg(c.exp.saturating_sub(now()).max(1))
        .invoke_async(&mut app.redis.clone())
        .await
        .map_err(Error::internal)?;
    if !allowed {
        return Err(Error(StatusCode::FORBIDDEN, "Access denied".into()));
    }
    let control = json!({
        "kind": "session-revoked",
        "userId": c.user_id,
        "sid": c.sid,
        "allSessions": c.sid.is_none(),
    });
    let _ = redis::AsyncCommands::publish::<_, _, i64>(
        &mut app.redis.clone(),
        "pfa:live:control",
        control.to_string(),
    )
    .await;
    let mut response = Json(json!({"message":"Logged out successfully"})).into_response();
    response
        .headers_mut()
        .insert("set-cookie", cookie("", true));
    Ok(response)
}
pub(crate) async fn ticket(State(app): State<App>, headers: HeaderMap) -> Result<Json<Value>> {
    let c = identity(&app, &headers).await?;
    let user = find_email(&app, &c.sub).await?;
    Ok(Json(json!({"ticket":mint(&app,&user,c.sv,true,c.sid)?})))
}
