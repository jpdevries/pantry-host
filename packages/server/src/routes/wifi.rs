//! HTTP surface for the installer's WiFi step.
//!
//!   GET  /api/wifi/status   → WifiState (public; the SPA polls this during a
//!                             connect flow and to render the panel before
//!                             owner creds are known)
//!   GET  /api/wifi/scan     → { networks: [WifiNetwork] }; owner-gated
//!   POST /api/wifi/connect  → start `nmcli ... connect`; owner-gated, idempotent
//!
//! The scan + connect endpoints are owner-gated via `crate::auth::is_owner` —
//! the same gate `routes::tailscale` / `routes::bluesky` use. Note what that
//! gate means on the shipped Pi image: the unit sets `PANTRY_TRUST_LAN=true`,
//! so `is_owner` treats *every* LAN visitor as the owner (see `auth.rs` — this
//! is the deliberate single-user home-device posture, identical to every other
//! `/api/*` write). So this gate keeps off-LAN/un-trusted callers out and
//! matches the rest of the surface; it does not, by itself, distinguish one LAN
//! visitor from another. Status stays public so the panel can render and poll
//! without creds.

use std::sync::Arc;

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::json;

use crate::auth::is_owner;
use crate::wifi::{read_status, scan as do_scan, start_connect, WifiState};
use crate::AppState;

pub async fn status(State(state): State<Arc<AppState>>) -> Response {
    let s = compute_status(&state).await;
    json_response(StatusCode::OK, json!(s))
}

pub async fn scan(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !is_owner(&headers) {
        return forbidden();
    }
    let Some(info) = state.wifi.clone() else {
        return json_response(
            StatusCode::CONFLICT,
            json!({ "error": "NetworkManager (nmcli) not available" }),
        );
    };
    let res = tokio::task::spawn_blocking(move || do_scan(&info)).await;
    match res {
        Ok(Ok(networks)) => json_response(StatusCode::OK, json!({ "networks": networks })),
        Ok(Err(e)) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": format!("{e}") }),
        ),
        Err(e) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": format!("join error: {e}") }),
        ),
    }
}

#[derive(Deserialize)]
pub struct ConnectBody {
    pub ssid: String,
    #[serde(default)]
    pub psk: String,
}

pub async fn connect(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Option<Json<ConnectBody>>,
) -> Response {
    if !is_owner(&headers) {
        return forbidden();
    }
    let Some(Json(body)) = body else {
        return json_response(StatusCode::BAD_REQUEST, json!({ "error": "Missing ssid" }));
    };
    let ssid = body.ssid.trim();
    if ssid.is_empty() {
        return json_response(StatusCode::BAD_REQUEST, json!({ "error": "ssid is empty" }));
    }
    let Some(info) = state.wifi.clone() else {
        return json_response(
            StatusCode::CONFLICT,
            json!({ "error": "NetworkManager (nmcli) not available" }),
        );
    };
    start_connect(&info, &state.wifi_connect, ssid, &body.psk);
    // Hand back the freshly-updated status so the SPA can short-circuit its
    // first poll (most likely `connecting`); it keeps polling /status to pick
    // up the connected/disconnected transition.
    let s = compute_status(&state).await;
    json_response(StatusCode::ACCEPTED, json!(s))
}

async fn compute_status(state: &Arc<AppState>) -> WifiState {
    let info = state.wifi.clone();
    let connect = Arc::clone(&state.wifi_connect);
    tokio::task::spawn_blocking(move || read_status(info.as_ref(), &connect))
        .await
        .unwrap_or(WifiState::Unavailable {
            reason: "status read task panicked".to_string(),
        })
}

fn json_response(code: StatusCode, body: serde_json::Value) -> Response {
    (code, [("cache-control", "private, no-store")], Json(body)).into_response()
}

fn forbidden() -> Response {
    json_response(
        StatusCode::FORBIDDEN,
        json!({ "error": "Not available to guests" }),
    )
}
