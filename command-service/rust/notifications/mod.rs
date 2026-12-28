//! Notification routes. Inbox reads, durable change feed, SSE delivery and OCR callbacks have separate modules.

use crate::{App, Result, bad};
use axum::{Router, http::HeaderMap, routing as rt};
use uuid::Uuid;

pub mod changes;
pub mod events;
mod inbox;
mod ocr;

pub(crate) use changes::record_change;
pub(crate) use events::{BatchNotification, Events, send_batch, spawn_pubsub_listener};
pub(crate) use ocr::deliver_ocr_result;

pub fn routes() -> Router<App> {
    Router::new()
        .route(
            "/notifications",
            rt::get(inbox::inbox)
                .delete(inbox::clear_all)
                .patch(inbox::mutate_observed),
        )
        .route(
            "/notifications/stream",
            rt::get(inbox::stream_notifications),
        )
        .route("/notifications/changes", rt::get(inbox::list_changes))
        .route("/notifications/{id}/read", rt::post(inbox::mark_read))
        .route("/notifications/read-all", rt::post(inbox::mark_all_read))
        .route("/internal/ocr-admission", rt::get(ocr::ocr_admission))
        .route("/internal/ocr-complete", rt::post(ocr::ocr_complete))
        .route(
            "/internal/batch-ocr-complete",
            rt::post(ocr::batch_ocr_complete),
        )
}

fn user_header(h: &HeaderMap) -> Result<Uuid> {
    let raw = h
        .get("x-user-id")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| bad("Invalid user context"))?;
    Uuid::parse_str(raw).map_err(|_| bad("Invalid user context"))
}

fn session_header(h: &HeaderMap) -> Option<Uuid> {
    h.get("x-session-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| Uuid::parse_str(v.trim()).ok())
}
