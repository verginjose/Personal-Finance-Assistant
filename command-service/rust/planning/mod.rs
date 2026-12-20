//! Goal, budget and subscription write routes, with shared request validation.

use crate::format::parse_amount;
use crate::{App, JsonBody, Params, Result, bad, forbidden, idempotency};
use axum::{Router, extract::State, http::HeaderMap, response::Response, routing as rt};
use uuid::Uuid;

mod budgets;
mod goals;
mod subscriptions;

const PERIODS: &[&str] = &["DAILY", "WEEKLY", "MONTHLY", "YEARLY"];

pub fn routes() -> Router<App> {
    Router::new()
        .route("/command/planning/replay", rt::post(replay))
        .route("/command/goals", rt::post(goals::create_goal))
        .route(
            "/command/goals/{id}/contribute",
            rt::patch(goals::contribute),
        )
        .route("/command/goals/{id}", rt::delete(goals::delete_goal))
        .route("/command/budgets", rt::post(budgets::create_budget))
        .route("/command/budgets/{id}", rt::delete(budgets::delete_budget))
        .route(
            "/command/subscriptions/{id}",
            rt::put(subscriptions::update_subscription),
        )
        .route(
            "/command/subscriptions/{id}/deactivate",
            rt::delete(subscriptions::deactivate_subscription),
        )
}

/// Optional key for a direct planning write. The web client uses the same
/// `varavu-planning:<uuid>` key whether it posts online or queues a replay, so
/// a lost response cannot duplicate a goal, budget or contribution.
fn planning_key(h: &HeaderMap) -> Result<Option<&str>> {
    match idempotency::online_key(h)? {
        Some(key) => match key.strip_prefix("varavu-planning:") {
            Some(id) if Uuid::parse_str(id).is_ok() => Ok(Some(key)),
            Some(_) => Err(bad("Invalid planning operation key")),
            // Older clients may send an unrelated key to these routes. They
            // ignored it before, so keep doing that rather than rejecting them.
            None => Ok(None),
        },
        None => Ok(None),
    }
}

fn actor(h: &HeaderMap) -> Result<Uuid> {
    let raw = h
        .get("x-user-id")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| bad("Invalid user context"))?;
    Uuid::parse_str(raw).map_err(|_| bad("Invalid user context"))
}

fn same_user(h: &HeaderMap, body_user: Option<Uuid>) -> Result<Uuid> {
    let uid = body_user.ok_or_else(|| bad("userId is required"))?;
    if actor(h)? != uid {
        return Err(forbidden("User ID mismatch"));
    }
    Ok(uid)
}

fn query_user(h: &HeaderMap, q: &Params) -> Result<Uuid> {
    let uid = actor(h)?;
    let raw = q
        .get("userId")
        .ok_or_else(|| bad("Required request parameter 'userId' is missing"))?;
    let parsed = Uuid::parse_str(raw).map_err(|_| bad("Invalid userId"))?;
    if parsed != uid {
        return Err(forbidden("User ID mismatch"));
    }
    Ok(uid)
}

#[derive(serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Replay {
    CreateGoal {
        body: goals::GoalRequest,
    },
    Contribute {
        goal: i64,
        body: goals::ContributionRequest,
    },
    CreateBudget {
        body: budgets::BudgetRequest,
    },
}

async fn replay(
    State(a): State<App>,
    h: HeaderMap,
    JsonBody(intent): JsonBody<Replay>,
) -> Result<Response> {
    let key = planning_key(&h)?.ok_or_else(|| bad("A planning operation key is required"))?;
    let user = actor(&h)?;
    match intent {
        Replay::CreateGoal { body } => {
            same_user(&h, body.user_id)?;
            goals::create(&a, user, body, Some(key)).await
        }
        Replay::Contribute { goal, body } => {
            goals::add_contribution(&a, user, goal, body, Some(key)).await
        }
        Replay::CreateBudget { body } => {
            same_user(&h, body.user_id)?;
            budgets::create(&a, user, body, Some(key)).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::planning_key;
    use axum::http::{HeaderMap, HeaderValue};

    fn headers(key: Option<&str>) -> HeaderMap {
        let mut map = HeaderMap::new();
        if let Some(key) = key {
            map.insert("x-idempotency-key", HeaderValue::from_str(key).unwrap());
        }
        map
    }

    #[test]
    fn accepts_a_planning_key() {
        let key = "varavu-planning:11111111-1111-4111-8111-111111111111";
        assert_eq!(planning_key(&headers(Some(key))).unwrap(), Some(key));
    }

    #[test]
    fn ignores_absent_or_unrelated_keys() {
        assert_eq!(planning_key(&headers(None)).unwrap(), None);
        assert_eq!(
            planning_key(&headers(Some("legacy-online-key"))).unwrap(),
            None
        );
    }

    #[test]
    fn rejects_a_malformed_planning_key() {
        assert!(planning_key(&headers(Some("varavu-planning:not-a-uuid"))).is_err());
    }

    #[test]
    fn rejects_offline_ledger_keys() {
        assert!(planning_key(&headers(Some("varavu-offline:create:abc"))).is_err());
    }
}
