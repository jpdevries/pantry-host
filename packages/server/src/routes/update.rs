//! HTTP surface for software updates (`crate::update`).
//!
//!   GET  /api/version         → { version, target }; public. The updater reads
//!                               it to see whether a new version came up.
//!   GET  /api/update/status   → update::Status plus `canChange`; public, polled
//!   POST /api/update/auto     → { on: bool }; owner-gated
//!   POST /api/update/check    → look for a newer release; owner-gated
//!   POST /api/update/install  → look, download, install; owner-gated
//!
//! "Owner" on the Pi image is anyone on the LAN (see `routes::wifi`). The worst
//! they can do here is install a genuine newer release.

use std::sync::Arc;

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::is_owner;
use crate::{release, update, AppState};

pub async fn version() -> Response {
    answer(
        StatusCode::OK,
        json!({ "version": update::RUNNING, "target": release::TARGET }),
    )
}

pub async fn status(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    current(&state, &headers, StatusCode::OK)
}

#[derive(Deserialize)]
pub struct AutoBody {
    on: bool,
}

pub async fn auto(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Option<Json<AutoBody>>,
) -> Response {
    if !is_owner(&headers) {
        return forbidden();
    }
    let Some(Json(AutoBody { on })) = body else {
        return answer(StatusCode::BAD_REQUEST, json!({ "error": "Missing on" }));
    };
    match update::set_auto(&state, on) {
        Ok(()) => current(&state, &headers, StatusCode::OK),
        Err(e) => answer(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": format!("Couldn't save that: {e}") }),
        ),
    }
}

pub async fn check(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    start(&state, &headers, update::start_check)
}

pub async fn install(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    start(&state, &headers, update::start_install)
}

fn start(
    state: &Arc<AppState>,
    headers: &HeaderMap,
    begin: fn(&Arc<AppState>) -> Result<(), String>,
) -> Response {
    if !is_owner(headers) {
        return forbidden();
    }
    match begin(state) {
        Ok(()) => current(state, headers, StatusCode::ACCEPTED),
        Err(e) => answer(StatusCode::CONFLICT, json!({ "error": e })),
    }
}

fn current(state: &AppState, headers: &HeaderMap, code: StatusCode) -> Response {
    let mut body = json!(update::status(state));
    body["canChange"] = Value::Bool(is_owner(headers));
    answer(code, body)
}

fn answer(code: StatusCode, body: Value) -> Response {
    (code, [("cache-control", "private, no-store")], Json(body)).into_response()
}

fn forbidden() -> Response {
    answer(
        StatusCode::FORBIDDEN,
        json!({ "error": "Not available to guests" }),
    )
}
