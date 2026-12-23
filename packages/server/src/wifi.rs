//! WiFi integration: boot-time probe + status/scan/connect helpers.
//!
//! The in-app counterpart to the OS-level captive portal
//! (`packages/image/wifi-portal/`). The portal gathers the *first* network
//! before pantry-server even runs; this module lets the running server show
//! the current connection and reconfigure it later from the installer's WiFi
//! step. Both drive `nmcli`; they exist separately because the portal must
//! work before any network and before pantry-server is up, while this is the
//! React UI served once the device is on the LAN.
//!
//! At startup we resolve `nmcli` on PATH once and stash it in [`WifiInfo`]. If
//! it's missing — or NetworkManager isn't running, which is exactly the case on
//! the *baked-creds* image where customize.sh masks NM — every operation
//! degrades to `Unavailable { reason }` and the WiFi step shows that gracefully.
//!
//! State machine surfaced to the SPA (see `routes::wifi`):
//!
//! ```text
//!   Unavailable { reason }                 (no nmcli, or NM not running)
//!   Connecting  { ssid }                   (a connect attempt is in flight)
//!   Connected   { ssid, signal, conn. }    (associated to `ssid`)
//!   Failed      { ssid, reason }           (last connect failed; still offline)
//!   Disconnected                           (NM up, no active WiFi, no error)
//! ```
//!
//! Self-disconnect caveat: changing networks over the same WiFi link drops the
//! caller's connection, so `connect` is best-effort and reports through the
//! shared `ConnectState` rather than the (dropped) HTTP socket — same shape as
//! `tailscale::start_connect`. Reading status + scanning is the primary in-app
//! use; the OS portal handles the no-network-yet bootstrap.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::privileged::{self, Request};

/// nmcli arguments for the list [`scan`] parses.
pub const SCAN_ARGS: [&str; 8] = [
    "-t", "-f", "SSID,SIGNAL,SECURITY", "device", "wifi", "list", "--rescan", "auto",
];

/// Resolved `nmcli` location, captured once at boot. `None` everywhere if the
/// binary isn't on PATH (dev machines, or an image without NetworkManager).
#[derive(Debug, Clone)]
pub struct WifiInfo {
    pub path: PathBuf,
}

impl WifiInfo {
    /// Look up `nmcli`. Returns `None` if it isn't on PATH — treated as "WiFi
    /// management unavailable" rather than an error, since the installer just
    /// needs to know whether the integration can do anything.
    pub fn probe() -> Option<Self> {
        Some(WifiInfo {
            path: which_nmcli()?,
        })
    }
}

fn which_nmcli() -> Option<PathBuf> {
    // Shell out to `which` — same approach as `tailscale::which_tailscale`;
    // portable across the Pi + dev macOS we care about.
    let out = Command::new("which").arg("nmcli").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
        None
    } else {
        Some(PathBuf::from(path))
    }
}

/// One visible access point. `signal` is 0–100; `security` is a friendly token
/// (`open` when nmcli reports none).
#[derive(Debug, Clone, Serialize)]
pub struct WifiNetwork {
    pub ssid: String,
    pub signal: u8,
    pub security: String,
}

/// Public-facing WiFi state returned by /api/wifi/status (and folded into
/// /api/setup-status). Snake-case tag for parity with TailscaleState.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum WifiState {
    Unavailable { reason: String },
    Connecting { ssid: String },
    Connected {
        ssid: String,
        signal: Option<u8>,
        connectivity: String,
    },
    /// The last connect attempt failed and the device is still offline (a bad
    /// password, out of range, …). Carries the message so the UI can show it —
    /// otherwise a failed connect is invisible. Yields to a real `Connected`
    /// reading (e.g. NM fell back to the prior network).
    Failed {
        ssid: Option<String>,
        reason: String,
    },
    Disconnected,
}

/// Shared in-process state for an in-flight `nmcli ... connect`. Held behind a
/// `Mutex` on AppState; only ever one connect flow at a time (single wizard
/// step), so no richer concurrency model — mirrors `tailscale::ConnectState`.
#[derive(Debug, Default, Clone)]
pub struct ConnectState {
    /// SSID of the network being joined; surfaced as `Connecting { ssid }`.
    pub ssid: Option<String>,
    /// Last success line, for debug/UI text.
    pub last_message: Option<String>,
    /// Last failure message (bad PSK, out of range, …).
    pub error: Option<String>,
    /// True while the connect child is alive.
    pub in_flight: bool,
}

pub type ConnectStateHandle = Arc<Mutex<ConnectState>>;

/// Synchronously read NetworkManager's current WiFi state. Safe to call from a
/// blocking context (uses `Command::output`); axum handlers wrap it in
/// `tokio::task::spawn_blocking`.
pub fn read_status(info: Option<&WifiInfo>, connect: &ConnectStateHandle) -> WifiState {
    let Some(info) = info else {
        return WifiState::Unavailable {
            reason: "nmcli not found on PATH".to_string(),
        };
    };

    // Snapshot the shared connect state once: a connect in flight wins (the
    // network is mid-switch and the active-SSID read below would briefly show
    // the old or no network), and a recorded error lets us surface Failed when
    // the attempt left the device offline.
    let (in_flight, conn_ssid, conn_error) = {
        let guard = connect.lock().expect("wifi connect mutex poisoned");
        (guard.in_flight, guard.ssid.clone(), guard.error.clone())
    };
    if in_flight {
        if let Some(ssid) = conn_ssid {
            return WifiState::Connecting { ssid };
        }
    }

    // `nmcli general` failing == NetworkManager isn't running (e.g. masked on
    // the baked-creds image). Degrade to Unavailable so the UI can say so.
    let general = match run_lines(&info.path, &["-t", "-f", "STATE,CONNECTIVITY", "general"]) {
        Ok(s) => s,
        Err(e) => {
            return WifiState::Unavailable {
                reason: format!("NetworkManager unavailable: {e}"),
            };
        }
    };
    // `STATE:CONNECTIVITY`; neither field contains a colon (STATE strings like
    // "connected (site only)" have spaces, not colons).
    let connectivity = general
        .lines()
        .next()
        .and_then(|l| l.split(':').nth(1))
        .unwrap_or("unknown")
        .to_string();

    // Active SSID + signal from the WiFi device list. `ACTIVE:SSID:SIGNAL`,
    // where ACTIVE (yes/no) and SIGNAL (digits) bracket an SSID that may itself
    // contain an escaped colon — so peel SIGNAL off the right, ACTIVE off the
    // left, and the remainder is the (escaped) SSID.
    if let Ok(out) = run_lines(&info.path, &["-t", "-f", "ACTIVE,SSID,SIGNAL", "device", "wifi"]) {
        for line in out.lines() {
            let Some((rest, signal_str)) = line.rsplit_once(':') else {
                continue;
            };
            let Some((active, ssid_esc)) = rest.split_once(':') else {
                continue;
            };
            if active == "yes" {
                let ssid = unescape(ssid_esc);
                // An associated AP with an empty SSID is a hidden network — the
                // device is still online, so report Connected with a placeholder
                // rather than falling through to Disconnected.
                let label = if ssid.is_empty() {
                    "(hidden network)".to_string()
                } else {
                    ssid
                };
                return WifiState::Connected {
                    ssid: label,
                    signal: signal_str.parse::<u8>().ok(),
                    connectivity,
                };
            }
        }
    }

    // Not connected. If the last connect attempt recorded an error, surface it
    // so the UI can show "couldn't join" instead of a bare Disconnected.
    if let Some(reason) = conn_error {
        return WifiState::Failed {
            ssid: conn_ssid,
            reason,
        };
    }

    WifiState::Disconnected
}

/// Rescan and return a de-duplicated, signal-sorted list of visible networks.
/// Synchronous + blocking; wrap in `spawn_blocking` from async contexts.
///
/// Through the root helper when there is one: NetworkManager refuses a rescan
/// from a service user, and without one a connected device lists little more
/// than the network it's already on.
pub fn scan(info: &WifiInfo) -> anyhow::Result<Vec<WifiNetwork>> {
    let out = match privileged::socket() {
        Some(socket) => {
            let mut out = String::new();
            privileged::call(&socket, &Request::WifiScan, |line| {
                out.push_str(&line);
                out.push('\n');
            })
            .map_err(anyhow::Error::msg)?;
            out
        }
        None => run_lines(&info.path, &SCAN_ARGS)?,
    };
    let mut best: BTreeMap<String, WifiNetwork> = BTreeMap::new();
    for line in out.lines() {
        if line.is_empty() {
            continue;
        }
        // SECURITY + SIGNAL never contain colons; peel them off the right so an
        // SSID with an (escaped) colon survives intact.
        let Some((rest, security)) = line.rsplit_once(':') else {
            continue;
        };
        let Some((ssid_esc, signal_str)) = rest.rsplit_once(':') else {
            continue;
        };
        let ssid = unescape(ssid_esc);
        if ssid.is_empty() {
            continue; // hidden network (empty SSID)
        }
        let signal = signal_str.parse::<u8>().unwrap_or(0);
        let security = if security.is_empty() || security == "--" {
            "open".to_string()
        } else {
            security.to_string()
        };
        let replace = best.get(&ssid).map_or(true, |n| signal > n.signal);
        if replace {
            best.insert(
                ssid.clone(),
                WifiNetwork {
                    ssid,
                    signal,
                    security,
                },
            );
        }
    }
    let mut nets: Vec<WifiNetwork> = best.into_values().collect();
    nets.sort_by(|a, b| b.signal.cmp(&a.signal));
    Ok(nets)
}

/// Join `ssid` and save it, using `nmcli` to run nmcli with the given arguments.
/// Needs root, so it's called from the helper, or with a `sudo` wrapper.
///
/// The profile gets an explicit, owned name (`pantry-<ssid>`) so the cleanup
/// after a failure deletes *exactly* the profile this attempt created: never a
/// saved `<ssid>` profile the user made, and never missing the name-suffixed
/// (`<ssid> 1`) one nmcli would create on a collision. Mirrors the captive
/// portal's `pantry-<ssid>` namespacing.
pub fn join_network(
    ssid: &str,
    psk: &str,
    mut nmcli: impl FnMut(&[&str]) -> std::io::Result<Output>,
) -> Result<(), String> {
    let profile = format!("pantry-{ssid}");
    let mut args = vec![
        "--wait", "45", "device", "wifi", "connect", ssid, "name", &profile,
    ];
    if !psk.is_empty() {
        args.extend(["password", psk]);
    }
    let out = nmcli(&args).map_err(|e| format!("failed to run nmcli: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    // A half-saved profile with a bad password would autoconnect, and strand
    // the device on the next boot.
    let _ = nmcli(&["connection", "delete", "id", &profile]);
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if stderr.is_empty() {
        format!("Could not connect to {ssid}")
    } else {
        stderr
    })
}

/// Join a network in the background. Returns immediately; the result lands in
/// `connect`. Idempotent: a no-op if a connect is already in flight.
///
/// nmcli writes a *system* connection, which polkit denies to a service user,
/// so this goes through the root helper (see [`crate::privileged`]). Installs
/// without one use `sudo -n`, which fails fast where no NOPASSWD rule exists.
pub fn start_connect(info: &WifiInfo, connect: &ConnectStateHandle, ssid: &str, psk: &str) {
    {
        let mut guard = connect.lock().expect("wifi connect mutex poisoned");
        if guard.in_flight {
            return;
        }
        guard.in_flight = true;
        guard.ssid = Some(ssid.to_string());
        guard.last_message = None;
        guard.error = None;
    }

    let nmcli = info.path.clone();
    let ssid = ssid.to_string();
    let psk = psk.to_string();
    let connect = Arc::clone(connect);

    std::thread::spawn(move || {
        let result = match privileged::socket() {
            Some(socket) => {
                let request = Request::WifiConnect {
                    ssid: ssid.clone(),
                    psk,
                };
                privileged::call(&socket, &request, |_| ()).map(|_| ())
            }
            None => join_network(&ssid, &psk, |args| {
                Command::new("sudo")
                    .arg("-n")
                    .arg(&nmcli)
                    .args(args)
                    .stdin(Stdio::null())
                    .output()
            }),
        };

        let mut guard = connect.lock().expect("wifi connect mutex poisoned");
        guard.in_flight = false;
        match result {
            Ok(()) => {
                tracing::info!("nmcli connected to {ssid}");
                guard.last_message = Some(format!("Connected to {ssid}."));
                guard.error = None;
            }
            Err(msg) => {
                tracing::warn!("nmcli connect to {ssid} failed: {msg}");
                guard.error = Some(msg);
            }
        }
    });
}

/// Undo nmcli `-t` terse escaping (`\:` → `:`, `\\` → `\`).
fn unescape(field: &str) -> String {
    field.replace("\\:", ":").replace("\\\\", "\\")
}

fn run_lines(bin: &std::path::Path, args: &[&str]) -> anyhow::Result<String> {
    let out = Command::new(bin).args(args).output()?;
    if !out.status.success() {
        anyhow::bail!(
            "{} {:?} exited {}: {}",
            bin.display(),
            args,
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}
