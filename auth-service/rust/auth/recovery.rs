//! Registration/recovery credentials are separate from sessions. New users
//! prove inbox ownership before registration; existing users must prove
//! their current password and inbox ownership to enroll.
//! Redis coordinates rate limits, OTP attempts and single-use reset grants
//! across Auth replicas. Grants are bound to the current password hash.
use super::{
    accounts::{publish_all_sessions_revoked, revoke_all_sessions},
    db,
    mailer::Mailer,
    password::{hash, matches},
    tokens::{cookie, identity, input_string, version},
};
use crate::{
    App,
    error::{Error, Result},
};
use aws_lc_rs::{hmac, rand};
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use redis::Script;
use serde_json::{Value, json};
use std::time::Duration;
use uuid::Uuid;

const OTP_TTL: u64 = 300;
const GRANT_TTL: u64 = 300;
// Shared account-level 60s cooldown, three sends per 30 minutes and
// conservative global 24h budget below Brevo's free daily limit.
const ISSUE: &str = r#"
local count = tonumber(redis.call('GET', KEYS[2]) or '0')
local total = tonumber(redis.call('GET', KEYS[3]) or '0')
if count >= 3 or total >= 200 or redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('SET', KEYS[1], '1', 'EX', 60)
if redis.call('INCR', KEYS[2]) == 1 then redis.call('EXPIRE', KEYS[2], 1800) end
if redis.call('INCR', KEYS[3]) == 1 then redis.call('EXPIRE', KEYS[3], 86400) end
redis.call('DEL', KEYS[4])
redis.call('HSET', KEYS[4], 'digest', ARGV[1], 'attempts', 5)
redis.call('EXPIRE', KEYS[4], ARGV[2])
return 1
"#;
const VERIFY: &str = r#"
local digest = redis.call('HGET', KEYS[1], 'digest')
if not digest then return 0 end
if digest ~= ARGV[1] then
    if redis.call('HINCRBY', KEYS[1], 'attempts', -1) <= 0 then redis.call('DEL', KEYS[1]) end
    return 0
end
redis.call('DEL', KEYS[1])
if ARGV[2] ~= '' then redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3]) end
return 1
"#;
const CONSUME: &str = r#"
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1
"#;
const CANCEL_FAILED: &str = r#"
if redis.call('HGET', KEYS[1], 'digest') == ARGV[1] then redis.call('DEL', KEYS[1]) end
return 1
"#;

#[derive(sqlx::FromRow)]
struct Account {
    id: Uuid,
    email: String,
    password: String,
    enabled: bool,
    account_non_locked: bool,
    recovery_email_verified: bool,
    destination: String,
    recovery_revision: i64,
}
impl Account {
    fn active(&self) -> bool {
        self.enabled && self.account_non_locked
    }
}

fn mailer(app: &App) -> Result<Mailer> {
    app.mailer.clone().ok_or_else(|| {
        Error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Email recovery is currently unavailable".into(),
        )
    })
}

fn email(body: &Value) -> Result<&str> {
    let email = input_string(body, "email")?;
    if email.len() > 255
        || !email.contains('@')
        || email
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(Error::bad("Enter a valid email address"));
    }
    Ok(email)
}

fn otp(body: &Value) -> Result<&str> {
    let code = input_string(body, "otp")?;
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid_code());
    }
    Ok(code)
}

fn invalid_code() -> Error {
    Error::bad("Invalid or expired code")
}

// Domain-separated, secret-keyed digests; never store an unhashed six-digit
// code or a raw reset token in Redis. The account's bcrypt hash also invalidates
// outstanding credentials when its password changes, including normal changes.
fn digest(key: &[u8], parts: &[&str]) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let mut context = hmac::Context::with_key(&key);
    context.update(b"varavu-recovery-v1");
    for part in parts {
        context.update(&(part.len() as u64).to_be_bytes());
        context.update(part.as_bytes());
    }
    URL_SAFE_NO_PAD.encode(context.sign().as_ref())
}

fn challenge_digest(key: &[u8], account: &Account, purpose: &str, value: &str) -> String {
    digest(
        key,
        &[
            purpose,
            &account.id.to_string(),
            &account.email,
            &account.password,
            &account.destination,
            &account.recovery_revision.to_string(),
            value,
        ],
    )
}

fn otp_key(account: &Account, purpose: &str) -> String {
    format!("recovery:otp:{purpose}:{}", account.id)
}
fn grant_key(account: &Account) -> String {
    format!("recovery:grant:{}", account.id)
}

// Rejection sampling avoids modulo bias (4,294,000,000 is divisible by 1m).
fn generate_otp() -> Result<String> {
    loop {
        let mut bytes = [0_u8; 4];
        rand::fill(&mut bytes).map_err(|_| Error::internal("OTP entropy unavailable"))?;
        let value = u32::from_be_bytes(bytes);
        if value < 4_294_000_000 {
            return Ok(format!("{:06}", value % 1_000_000));
        }
    }
}

fn generate_token() -> Result<String> {
    let mut bytes = [0_u8; 32];
    rand::fill(&mut bytes).map_err(|_| Error::internal("Reset entropy unavailable"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

async fn account(app: &App, email: &str) -> Result<Option<Account>> {
    sqlx::query_as::<_, Account>(
        "SELECT id,email,password,enabled,account_non_locked,recovery_email_verified,COALESCE(recovery_email,email) AS destination,recovery_revision FROM auth.users WHERE email=$1")
        .bind(email).fetch_optional(db(app)).await.map_err(Error::internal)
}

async fn locked_account(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    email: &str,
) -> Result<Option<Account>> {
    sqlx::query_as::<_, Account>(
        "SELECT id,email,password,enabled,account_non_locked,recovery_email_verified,COALESCE(recovery_email,email) AS destination,recovery_revision FROM auth.users WHERE email=$1 FOR UPDATE")
        .bind(email).fetch_optional(&mut **tx).await.map_err(Error::internal)
}

async fn issue(
    app: &App,
    account: &Account,
    purpose: &'static str,
    sender: Mailer,
) -> Result<bool> {
    let code = generate_otp()?;
    let tag = challenge_digest(&app.key, account, purpose, &code);
    let challenge = otp_key(account, purpose);
    issue_email(
        app,
        &account.destination,
        purpose,
        sender,
        code,
        tag,
        challenge,
    )
    .await
}

async fn issue_email(
    app: &App,
    address: &str,
    purpose: &'static str,
    sender: Mailer,
    code: String,
    tag: String,
    challenge: String,
) -> Result<bool> {
    let subject_key = digest(&app.key, &["send-limit", &address.to_ascii_lowercase()]);
    let issued: bool = Script::new(ISSUE)
        .key(format!("recovery:cooldown:{subject_key}"))
        .key(format!("recovery:sends:{subject_key}"))
        .key("recovery:global-sends")
        .key(&challenge)
        .arg(&tag)
        .arg(OTP_TTL)
        .invoke_async(&mut app.redis.clone())
        .await
        .map_err(Error::internal)?;
    if issued {
        let mut redis = app.redis.clone();
        let to = address.to_owned();
        // Return the same response without waiting for Brevo: its latency
        // must not disclose whether an address is registered and enrolled.
        // The shared cooldown and mail budget bound outstanding sends.
        tokio::spawn(async move {
            let subject = match purpose {
                "register" => "Verify your Varavu registration",
                "enroll" => "Verify Varavu recovery email",
                _ => "Reset your Varavu password",
            };
            let body = format!(
                "Your Varavu code is {code}. It expires in five minutes. If you didn't request this, ignore this email. Never share the code."
            );
            if !sender.send(&to, subject, &body).await {
                tracing::warn!("Recovery email delivery was not confirmed");
                // If another request replaced the challenge, leave it intact.
                let _ = Script::new(CANCEL_FAILED)
                    .key(challenge)
                    .arg(tag)
                    .invoke_async::<i64>(&mut redis)
                    .await;
            }
        });
    }
    Ok(issued)
}

fn registration_key(app: &App, email: &str) -> String {
    format!(
        "recovery:otp:register:{}",
        digest(&app.key, &["registration-address", email])
    )
}

// Registration proves inbox ownership before any account or session exists.
pub(crate) async fn registration_otp(
    State(app): State<App>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let sender = mailer(&app)?;
    let start = tokio::time::Instant::now();
    let address = email(&body)?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM auth.users WHERE email=$1)")
        .bind(address)
        .fetch_one(db(&app))
        .await
        .map_err(Error::internal)?;
    if !exists {
        let code = generate_otp()?;
        let tag = digest(&app.key, &["register", address, &code]);
        let challenge = registration_key(&app, address);
        let _ = issue_email(&app, address, "register", sender, code, tag, challenge).await;
    }
    tokio::time::sleep_until(start + Duration::from_millis(250)).await;
    Ok(Json(
        json!({"message":"If this email is available, a verification code will be sent"}),
    ))
}

pub(crate) async fn consume_registration_otp(app: &App, body: &Value) -> Result<()> {
    // Validate shape before configuration, so missing or invalid OTP never
    // discloses any existing account. A configured provider is mandatory for
    // public registration; no automatic unverified-registration fallback.
    let address = email(body)?;
    let code = otp(body)?;
    mailer(app)?;
    let challenge = registration_key(app, address);
    let consumed: bool = Script::new(VERIFY)
        .key(&challenge)
        .key("recovery:unused-registration-grant")
        .arg(digest(&app.key, &["register", address, code]))
        .arg("")
        .arg(GRANT_TTL)
        .invoke_async(&mut app.redis.clone())
        .await
        .map_err(Error::internal)?;
    if !consumed {
        return Err(invalid_code());
    }
    Ok(())
}

async fn verify_code(
    app: &App,
    account: &Account,
    purpose: &str,
    code: &str,
    grant: &str,
) -> Result<bool> {
    Script::new(VERIFY)
        .key(otp_key(account, purpose))
        .key(grant_key(account))
        .arg(challenge_digest(&app.key, account, purpose, code))
        .arg(grant)
        .arg(GRANT_TTL)
        .invoke_async(&mut app.redis.clone())
        .await
        .map_err(Error::internal)
}

pub(crate) async fn status(State(app): State<App>, headers: HeaderMap) -> Result<Json<Value>> {
    let claims = identity(&app, &headers).await?;
    if app.mailer.is_none() {
        return Ok(Json(json!({"enabled":false,"verified":false})));
    }
    let user = account(&app, &claims.sub)
        .await?
        .filter(Account::active)
        .ok_or_else(Error::unauthorized)?;
    Ok(Json(
        json!({"enabled":true,"verified":user.recovery_email_verified,
        "recoveryEmail":user.recovery_email_verified.then_some(user.destination)}),
    ))
}

// Older clients omit the destination when enrolling their sign-in address.
fn enrollment_address(body: &Value, user: &Account) -> Result<String> {
    if body.get("email").is_none() {
        return Ok(user.email.clone());
    }
    let address = email(body)?;
    if !matches!(address.split_once('@'), Some((local, domain)) if !local.is_empty() && !domain.is_empty() && !domain.contains('@'))
    {
        return Err(Error::bad("Enter a valid recovery email"));
    }
    Ok(address.to_owned())
}

pub(crate) async fn enroll_start(
    State(app): State<App>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let sender = mailer(&app)?;
    let claims = identity(&app, &headers).await?;
    let mut user = account(&app, &claims.sub)
        .await?
        .filter(Account::active)
        .ok_or_else(Error::unauthorized)?;
    let address = enrollment_address(&body, &user)?;
    if user.recovery_email_verified && user.destination == address {
        return Ok(Json(json!({"verified": true})));
    }
    // Brute-force protection on the current password, independent of login
    // and of the load-test rate-limit switch.
    super::rate_limit::enforced_rate(&app, &format!("recovery:enroll:{}", user.id), 5. / 900., 5.)
        .await
        .map_err(|error| error.into_error())?;
    let password = input_string(&body, "currentPassword")?;
    if password.len() > 72 || !matches(&app, password.into(), user.password.clone()).await? {
        return Err(Error::bad("Current password does not match"));
    }
    user.destination = address;
    if !issue(&app, &user, "enroll", sender).await? {
        return Err(Error(
            StatusCode::TOO_MANY_REQUESTS,
            "Please wait before requesting another code".into(),
        ));
    }
    Ok(Json(
        json!({"message":"Check your recovery email for a verification code"}),
    ))
}

pub(crate) async fn enroll_verify(
    State(app): State<App>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    mailer(&app)?;
    let claims = identity(&app, &headers).await?;
    let code = otp(&body)?;
    let mut tx = db(&app).begin().await.map_err(Error::internal)?;
    let mut user = locked_account(&mut tx, &claims.sub)
        .await?
        .filter(Account::active)
        .ok_or_else(Error::unauthorized)?;
    if claims.sv != version(&app, user.id).await? {
        return Err(Error::unauthorized());
    }
    user.destination = enrollment_address(&body, &user)?;
    if !verify_code(&app, &user, "enroll", code, "").await? {
        return Err(invalid_code());
    }
    sqlx::query("UPDATE auth.users SET recovery_email_verified=TRUE, recovery_email=$2, recovery_revision=recovery_revision+1 WHERE id=$1")
        .bind(user.id)
        .bind(&user.destination)
        .execute(&mut *tx)
        .await
        .map_err(Error::internal)?;
    tx.commit().await.map_err(Error::internal)?;
    Ok(Json(json!({"verified":true})))
}

fn generic_response() -> Json<Value> {
    Json(json!({"message":"If the account has a verified recovery email, a code will be sent"}))
}

pub(crate) async fn forgot(State(app): State<App>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let sender = mailer(&app)?;
    let start = tokio::time::Instant::now();
    let email = email(&body)?;
    if let Some(user) = account(&app, email)
        .await?
        .filter(|u| u.active() && u.recovery_email_verified)
    {
        // Delivery failure and cooldown are intentionally not returned to
        // unauthenticated callers.
        let _ = issue(&app, &user, "reset", sender).await;
    }
    // Reduce timing differences between an eligible and an absent address;
    // never wait on the provider's network request.
    tokio::time::sleep_until(start + Duration::from_millis(250)).await;
    Ok(generic_response())
}

pub(crate) async fn verify_reset(
    State(app): State<App>,
    Json(body): Json<Value>,
) -> Result<Response> {
    mailer(&app)?;
    let start = tokio::time::Instant::now();
    let email = email(&body)?;
    let code = otp(&body)?;
    let result = async {
        let user = account(&app, email)
            .await?
            .filter(|u| u.active() && u.recovery_email_verified)
            .ok_or_else(invalid_code)?;
        let token = generate_token()?;
        let grant = challenge_digest(&app.key, &user, "grant", &token);
        if !verify_code(&app, &user, "reset", code, &grant).await? {
            return Err(invalid_code());
        }
        Ok(Json(json!({"resetToken":token})))
    }
    .await;
    tokio::time::sleep_until(start + Duration::from_millis(250)).await;
    let mut response = result?.into_response();
    response.headers_mut().insert(
        "cache-control",
        axum::http::HeaderValue::from_static("no-store"),
    );
    Ok(response)
}

pub(crate) async fn reset(State(app): State<App>, Json(body): Json<Value>) -> Result<Response> {
    let start = tokio::time::Instant::now();
    let result = reset_inner(&app, &body).await;
    tokio::time::sleep_until(start + Duration::from_millis(250)).await;
    result
}
async fn reset_inner(app: &App, body: &Value) -> Result<Response> {
    let sender = mailer(app)?;
    let email = email(body)?;
    let token = input_string(body, "resetToken")?;
    let password = input_string(body, "newPassword")?;
    if password.chars().count() < 8 || password.len() > 72 {
        return Err(Error::bad("New password must be 8–72 bytes"));
    }
    if token.len() != 43
        || URL_SAFE_NO_PAD
            .decode(token)
            .map_or(true, |v| v.len() != 32)
    {
        return Err(invalid_code());
    }
    // Serialize against normal password changes and login's shared lock.
    let mut tx = db(app).begin().await.map_err(Error::internal)?;
    let user = locked_account(&mut tx, email)
        .await?
        .filter(|u| u.active() && u.recovery_email_verified)
        .ok_or_else(invalid_code)?;
    let grant = challenge_digest(&app.key, &user, "grant", token);
    let consumed: bool = Script::new(CONSUME)
        .key(grant_key(&user))
        .arg(grant)
        .invoke_async(&mut app.redis.clone())
        .await
        .map_err(Error::internal)?;
    if !consumed {
        return Err(invalid_code());
    }
    let encoded = hash(app, password.into()).await?;
    sqlx::query("UPDATE auth.users SET password=$1 WHERE id=$2")
        .bind(encoded)
        .bind(user.id)
        .execute(&mut *tx)
        .await
        .map_err(Error::internal)?;
    revoke_all_sessions(&mut tx, app, user.id).await?;
    tx.commit().await.map_err(Error::internal)?;
    publish_all_sessions_revoked(app, user.id).await;
    let owner = user.id;
    // A notification is best-effort, does not affect the completed reset and
    // is also counted against the shared sender budget.
    let mut redis = app.redis.clone();
    tokio::spawn(async move {
        let admitted = Script::new(
            r#"
local count=tonumber(redis.call('GET', KEYS[1]) or '0')
if count >= 200 then return 0 end
if redis.call('INCR',KEYS[1]) == 1 then redis.call('EXPIRE',KEYS[1],86400) end
return 1
"#,
        )
        .key("recovery:global-sends")
        .invoke_async::<bool>(&mut redis)
        .await
        .unwrap_or(false);
        if admitted && !sender.send(&user.email, "Varavu password changed", "Your Varavu password was reset. If this wasn't you, contact the app administrator.").await {
            tracing::warn!("Password-reset confirmation delivery was not confirmed");
        }
    });
    let mut response = Json(json!({
        "message": "Password reset. Please sign in again.",
        "userId": owner
    }))
    .into_response();
    response
        .headers_mut()
        .insert("set-cookie", cookie("", true));
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Router,
        body::{Body, to_bytes},
        http::Request,
        routing::post,
    };
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use tokio::sync::{Semaphore, mpsc};
    use tower::ServiceExt;

    #[test]
    fn otp_and_grant_are_random_and_purpose_bound() {
        for _ in 0..100 {
            let otp = generate_otp().unwrap();
            assert_eq!(otp.len(), 6);
            assert!(otp.bytes().all(|b| b.is_ascii_digit()));
        }
        let token = generate_token().unwrap();
        assert_eq!(URL_SAFE_NO_PAD.decode(&token).unwrap().len(), 32);
        assert_ne!(token, generate_token().unwrap());
        let mut user = Account {
            id: Uuid::new_v4(),
            email: "test@example.invalid".into(),
            password: "hash1".into(),
            enabled: true,
            account_non_locked: true,
            recovery_email_verified: false,
            destination: "test@example.invalid".into(),
            recovery_revision: 0,
        };
        let tag = challenge_digest(&[1; 32], &user, "reset", "123456");
        assert_ne!(tag, challenge_digest(&[1; 32], &user, "enroll", "123456"));
        assert_ne!(tag, challenge_digest(&[2; 32], &user, "reset", "123456"));
        user.destination = "other@example.invalid".into();
        assert_ne!(tag, challenge_digest(&[1; 32], &user, "reset", "123456"));
        user.destination = user.email.clone();
        user.recovery_revision += 1;
        assert_ne!(tag, challenge_digest(&[1; 32], &user, "reset", "123456"));
        user.recovery_revision = 0;
        user.password = "hash2".into();
        assert_ne!(tag, challenge_digest(&[1; 32], &user, "reset", "123456"));
    }

    async fn call(
        router: &Router,
        method: &str,
        path: &str,
        payload: Value,
        token: Option<&str>,
    ) -> (StatusCode, Value, HeaderMap) {
        let mut req = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json");
        if let Some(token) = token {
            req = req.header("authorization", format!("Bearer {token}"));
        }
        let response = router
            .clone()
            .oneshot(req.body(Body::from(payload.to_string())).unwrap())
            .await
            .unwrap();
        let (parts, body) = response.into_parts();
        let json =
            serde_json::from_slice(&to_bytes(body, 65536).await.unwrap()).unwrap_or(Value::Null);
        (parts.status, json, parts.headers)
    }

    // Run against isolated PostgreSQL and Redis only (CI starts both).
    // No real Brevo call, no production data or credentials.
    #[tokio::test]
    #[ignore = "requires disposable PostgreSQL and Redis; CI runs this separately"]
    async fn recovery_http_round_trip() {
        let db = sqlx::PgPool::connect(&std::env::var("PFA_RECOVERY_DATABASE_URL").unwrap())
            .await
            .unwrap();
        // The production Docker build context contains only auth-service.
        // Load the real repo migrations when this ignored integration test runs,
        // not at compile time when the ordinary container tests are built.
        // Use a runtime path: the ignored test may reuse a compiled binary.
        let migrations = std::env::var_os("PFA_RECOVERY_MIGRATIONS_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from("../db-init"));
        for name in [
            "007_create_auth_users.sql",
            "029_recovery_email.sql",
            "030_refresh_sessions.sql",
            "031_recovery_address.sql",
        ] {
            let sql = std::fs::read_to_string(migrations.join(name))
                .unwrap_or_else(|error| panic!("read test migration {name}: {error}"));
            sqlx::raw_sql(&sql).execute(&db).await.unwrap();
        }
        let redis = redis::aio::ConnectionManager::new(
            redis::Client::open(std::env::var("PFA_RECOVERY_REDIS_URL").unwrap()).unwrap(),
        )
        .await
        .unwrap();
        let (sent, mut inbox) = mpsc::channel::<Value>(16);
        let deliveries = Arc::new(AtomicUsize::new(0));
        let count = deliveries.clone();
        const MOCK_PROVIDER_PATH: &str = "/v3/smtp/email";
        let mail = Router::new().route(
            MOCK_PROVIDER_PATH,
            post(move |headers: HeaderMap, Json(message): Json<Value>| {
                let sent = sent.clone();
                let count = count.clone();
                async move {
                    assert_eq!(headers.get("api-key").unwrap(), "test-key");
                    count.fetch_add(1, Ordering::SeqCst);
                    sent.send(message).await.unwrap();
                    StatusCode::CREATED
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v3/smtp/email", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, mail).await.unwrap() });
        let app = App {
            db,
            redis,
            key: vec![7; 32],
            mailer: Some(Mailer::for_test(endpoint)),
            hash_slots: Arc::new(Semaphore::new(4)),
            metrics: metrics_exporter_prometheus::PrometheusBuilder::new()
                .build_recorder()
                .handle(),
            rate_limit_disabled: true,
        };
        let (router, _) = crate::routes::routers(app.clone());
        let suffix = Uuid::new_v4().simple().to_string();
        let email = format!("{}@example.invalid", &suffix[..16]);
        let name = &suffix[..16];
        let old_pw = "old-password-1";
        let new_pw = "new-password-2";
        // Existing pre-OTP account: seed directly, never mislabel it verified.
        sqlx::query(
            "INSERT INTO auth.users (email,username,password,role) VALUES ($1,$2,$3,'USER')",
        )
        .bind(&email)
        .bind(name)
        .bind(hash(&app, old_pw.into()).await.unwrap())
        .execute(&app.db)
        .await
        .unwrap();
        // A separate new account must actually prove the registration email.
        let new_email = format!("new-{}@example.invalid", &suffix[..12]);
        let new_name = format!("new_{}", &suffix[..12]);
        let mut registration = json!({"email":new_email,"username":new_name,"password":old_pw});
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/register",
                registration.clone(),
                None
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
        assert!(account(&app, &new_email).await.unwrap().is_none());
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/register/otp",
                json!({"email":new_email}),
                None
            )
            .await
            .0,
            StatusCode::OK
        );
        let registration_mail = tokio::time::timeout(Duration::from_secs(3), inbox.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(registration_mail["to"][0]["email"], new_email);
        let registration_code = registration_mail["textContent"]
            .as_str()
            .unwrap()
            .split_whitespace()
            .nth(4)
            .unwrap()
            .trim_end_matches('.');
        let wrong = if registration_code == "000000" {
            "000001"
        } else {
            "000000"
        };
        registration["otp"] = json!(wrong);
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/register",
                registration.clone(),
                None
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
        registration["otp"] = json!(registration_code);
        let mut other_address = registration.clone();
        other_address["email"] = json!("other@example.invalid");
        assert_eq!(
            call(&router, "POST", "/api/auth/register", other_address, None)
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
        assert!(account(&app, &new_email).await.unwrap().is_none());
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/register",
                registration.clone(),
                None
            )
            .await
            .0,
            StatusCode::CREATED
        );
        assert!(
            account(&app, &new_email)
                .await
                .unwrap()
                .unwrap()
                .recovery_email_verified
        );
        assert_eq!(
            call(&router, "POST", "/api/auth/register", registration, None)
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
        deliveries.store(0, Ordering::SeqCst);
        let (code, session, headers) = call(
            &router,
            "POST",
            "/api/auth/login",
            json!({"email":email,"password":old_pw}),
            None,
        )
        .await;
        assert_eq!(code, StatusCode::OK);
        let access = session["token"].as_str().unwrap();
        let refresh = headers["set-cookie"]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .strip_prefix("pfa_refresh=")
            .unwrap();

        // Simulate switching runtimes with the same PostgreSQL data but
        // a separate Redis database and a different signing key.
        let mut destination = app.clone();
        let mut info = redis::Client::open(std::env::var("PFA_RECOVERY_REDIS_URL").unwrap())
            .unwrap()
            .get_connection_info()
            .clone();
        info.redis.db = 1;
        destination.redis = redis::aio::ConnectionManager::new(redis::Client::open(info).unwrap())
            .await
            .unwrap();
        destination.key = vec![8; 32];
        let (switched, _) = crate::routes::routers(destination);
        // Concurrent refreshes must converge even if the clients retry.
        let rotate = || {
            call(
                &switched,
                "POST",
                "/api/auth/refresh",
                json!({"refreshToken":refresh}),
                None,
            )
        };
        let (first, second) = tokio::join!(rotate(), rotate());
        assert_eq!(first.0, StatusCode::OK);
        assert_eq!(second.0, StatusCode::OK);
        assert_eq!(first.2["set-cookie"], second.2["set-cookie"]);
        let refresh = first.2["set-cookie"]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .strip_prefix("pfa_refresh=")
            .unwrap();

        let (_, unverified, _) = call(
            &router,
            "POST",
            "/api/auth/password/forgot",
            json!({"email":email}),
            None,
        )
        .await;
        let (_, unknown, _) = call(
            &router,
            "POST",
            "/api/auth/password/forgot",
            json!({"email":"unknown@example.invalid"}),
            None,
        )
        .await;
        assert_eq!(unverified, unknown);
        assert_eq!(deliveries.load(Ordering::SeqCst), 0);
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/recovery/enroll",
                json!({"currentPassword":old_pw}),
                None
            )
            .await
            .0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/recovery/enroll",
                json!({"currentPassword":"wrong"}),
                Some(access)
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/recovery/enroll",
                json!({"currentPassword":old_pw}),
                Some(access)
            )
            .await
            .0,
            StatusCode::OK
        );

        let mail = tokio::time::timeout(Duration::from_secs(3), inbox.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(mail["to"][0]["email"], email);
        let enrollment_otp = mail["textContent"]
            .as_str()
            .unwrap()
            .split_whitespace()
            .nth(4)
            .unwrap();
        let enrollment_otp = enrollment_otp.trim_end_matches('.');
        assert_eq!(enrollment_otp.len(), 6);
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/recovery/verify",
                json!({"otp":enrollment_otp}),
                Some(access)
            )
            .await
            .0,
            StatusCode::OK
        );

        let alternate = format!("backup-{email}");
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/recovery/enroll",
                json!({"currentPassword":old_pw,"email":alternate}),
                Some(access)
            )
            .await
            .0,
            StatusCode::OK
        );
        let change_mail = tokio::time::timeout(Duration::from_secs(3), inbox.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(change_mail["to"][0]["email"], alternate);
        let change_code = change_mail["textContent"]
            .as_str()
            .unwrap()
            .split_whitespace()
            .nth(4)
            .unwrap()
            .trim_end_matches('.');
        assert_ne!(
            call(
                &router,
                "POST",
                "/api/auth/recovery/verify",
                json!({"otp":change_code,"email":"different@example.invalid"}),
                Some(access)
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            account(&app, &email).await.unwrap().unwrap().destination,
            email
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/recovery/verify",
                json!({"otp":change_code,"email":alternate}),
                Some(access)
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            call(
                &router,
                "GET",
                "/api/auth/recovery/status",
                json!({}),
                Some(access)
            )
            .await
            .1["recoveryEmail"],
            alternate
        );

        // Artificially advance the per-address send cooldown in this isolated
        // test, and prove the actual request was throttled before advancing it.
        let (_, before_cooldown, _) = call(
            &router,
            "POST",
            "/api/auth/password/forgot",
            json!({"email":email}),
            None,
        )
        .await;
        assert_eq!(before_cooldown, unknown);
        assert_eq!(deliveries.load(Ordering::SeqCst), 2);
        let key = digest(&app.key, &["send-limit", &alternate]);
        let mut conn = app.redis.clone();
        redis::cmd("DEL")
            .arg(format!("recovery:cooldown:{key}"))
            .query_async::<i64>(&mut conn)
            .await
            .unwrap();
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/password/forgot",
                json!({"email":email}),
                None
            )
            .await
            .1,
            unknown
        );
        let mail = tokio::time::timeout(Duration::from_secs(3), inbox.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(mail["to"][0]["email"], alternate);
        let code = mail["textContent"]
            .as_str()
            .unwrap()
            .split_whitespace()
            .nth(4)
            .unwrap()
            .trim_end_matches('.');
        let wrong = if code == "000000" { "000001" } else { "000000" };
        let payload = json!({"email":email,"otp":code});

        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/password/verify-otp",
                json!({"email":email,"otp":wrong}),
                None
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
        let (a, b) = tokio::join!(
            call(
                &router,
                "POST",
                "/api/auth/password/verify-otp",
                payload.clone(),
                None
            ),
            call(
                &router,
                "POST",
                "/api/auth/password/verify-otp",
                payload,
                None
            ),
        );
        let (winner, loser) = if a.0 == StatusCode::OK {
            (a, b)
        } else {
            (b, a)
        };
        assert_eq!(winner.0, StatusCode::OK);
        assert_eq!(loser.0, StatusCode::BAD_REQUEST);
        let grant = winner.1["resetToken"].as_str().unwrap();
        let reset_payload = json!({"email":email,"resetToken":grant,"newPassword":new_pw});
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/password/reset",
                json!({"email":"unknown@example.invalid","resetToken":grant,"newPassword":new_pw}),
                None
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/password/reset",
                reset_payload.clone(),
                None
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/password/reset",
                reset_payload,
                None
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            call(&router, "GET", "/api/auth/me", Value::Null, Some(access))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/refresh",
                json!({"refreshToken":refresh}),
                None
            )
            .await
            .0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/login",
                json!({"email":email,"password":old_pw}),
                None
            )
            .await
            .0,
            StatusCode::UNAUTHORIZED
        );
        let (status, _, independent) = call(
            &router,
            "POST",
            "/api/auth/login",
            json!({"email":email,"password":new_pw}),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let other = independent["set-cookie"]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .strip_prefix("pfa_refresh=")
            .unwrap();

        let (_, logged_in, cookies) = call(
            &router,
            "POST",
            "/api/auth/login",
            json!({"email":email,"password":new_pw}),
            None,
        )
        .await;
        let device = cookies["set-cookie"]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .strip_prefix("pfa_refresh=")
            .unwrap();
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/logout",
                json!({"refreshToken":device}),
                logged_in["token"].as_str()
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "/api/auth/refresh",
                json!({"refreshToken":device}),
                None
            )
            .await
            .0,
            StatusCode::UNAUTHORIZED
        );

        let other_refresh = || {
            call(
                &switched,
                "POST",
                "/api/auth/refresh",
                json!({"refreshToken":other}),
                None,
            )
        };
        assert_eq!(other_refresh().await.0, StatusCode::OK);
        sqlx::query(
            "UPDATE auth.refresh_sessions SET expires_at=now()-interval '1 second'
                     WHERE user_id=(SELECT id FROM auth.users WHERE email=$1)",
        )
        .bind(&email)
        .execute(&app.db)
        .await
        .unwrap();
        assert_eq!(other_refresh().await.0, StatusCode::UNAUTHORIZED);

        // Verify attempt exhaustion and expiry are enforced atomically.
        let user = account(&app, &email).await.unwrap().unwrap();
        let tag = challenge_digest(&app.key, &user, "reset", "123456");
        let challenge = otp_key(&user, "reset");
        redis::cmd("HSET")
            .arg(&challenge)
            .arg("digest")
            .arg(tag)
            .arg("attempts")
            .arg(5)
            .query_async::<i64>(&mut conn)
            .await
            .unwrap();
        for _ in 0..5 {
            assert!(
                !verify_code(&app, &user, "reset", "000001", "grant")
                    .await
                    .unwrap()
            );
        }
        assert!(
            !verify_code(&app, &user, "reset", "123456", "grant")
                .await
                .unwrap()
        );
        redis::cmd("HSET")
            .arg(&challenge)
            .arg("digest")
            .arg(challenge_digest(&app.key, &user, "reset", "123456"))
            .arg("attempts")
            .arg(5)
            .query_async::<i64>(&mut conn)
            .await
            .unwrap();
        redis::cmd("PEXPIRE")
            .arg(&challenge)
            .arg(1)
            .query_async::<bool>(&mut conn)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert!(
            !verify_code(&app, &user, "reset", "123456", "grant")
                .await
                .unwrap()
        );
        server.abort();
    }
}
