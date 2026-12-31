//! Tailscale integration: boot-time probe + status/connect/serve helpers.
//!
//! At startup we run `tailscale --version` once and stash the result in
//! [`TailscaleInfo`]. If the binary is missing, every downstream operation
//! short-circuits to `Unavailable` and the installer UI degrades to the
//! "tailscaled not detected" path.
//!
//! State machine surfaced to the SPA (see `routes::tailscale`):
//!
//! ```text
//!   Unavailable                       (no binary)
//!   NotConnected                      (binary present, BackendState != Running)
//!   AwaitingAuth { auth_url, .. }     (tailscale up in flight, login URL captured)
//!   ConnectedNoServe { tailnet, .. }  (Running, but serve doesn't expose our port
//!                                      under the device's current name)
//!   Configured { url, tailnet }       (Running + serve exposes :443 → 127.0.0.1:$port)
//! ```
//!
//! We never call `tailscale up` synchronously — login can take a human
//! minute to complete. `start_connect` spawns a child, captures stderr to
//! pull out the login URL, and updates a shared `ConnectState` so the UI
//! can poll. See `routes::tailscale` for the HTTP plumbing.

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::privileged::{self, Request};

/// Resolved tailscale binary location + version string, captured once at boot.
/// `None` everywhere if the binary isn't on PATH.
#[derive(Debug, Clone)]
pub struct TailscaleInfo {
    pub path: PathBuf,
    pub version: String,
}

impl TailscaleInfo {
    /// Look up the binary and run `--version`. Returns `None` if either
    /// fails — we treat any failure as "not installed" rather than
    /// surfacing the error, since the installer just needs to know
    /// whether the integration is available.
    pub fn probe() -> Option<Self> {
        let path = which_tailscale()?;
        let version = Command::new(&path)
            .arg("--version")
            .output()
            .ok()
            .and_then(|out| {
                if !out.status.success() {
                    return None;
                }
                // First line of `tailscale --version` is the short version,
                // e.g. "1.96.5". Subsequent lines are commit/go metadata
                // we don't care about.
                let s = String::from_utf8_lossy(&out.stdout).to_string();
                s.lines().next().map(|l| l.trim().to_string())
            })?;
        Some(TailscaleInfo { path, version })
    }
}

/// Run `sudo -n <args>` and report whether it succeeded. Only for installs
/// without the root helper (see [`crate::privileged`]), and best-effort by
/// design: on a Pi whose service user has passwordless sudo these succeed; in
/// dev there's no systemd (macOS) or no NOPASSWD rule (`-n` then fails fast
/// instead of prompting), and we simply carry on. All fds are detached so a
/// blocking notify-type start can't deadlock on stdio.
fn sudo(args: &[&str]) -> bool {
    let res = Command::new("sudo")
        .arg("-n")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    match res {
        Ok(s) if s.success() => {
            tracing::info!("sudo {} ok", args.join(" "));
            true
        }
        Ok(s) => {
            tracing::debug!("sudo {} exited: {s}", args.join(" "));
            false
        }
        Err(e) => {
            tracing::debug!("sudo {} not run: {e}", args.join(" "));
            false
        }
    }
}

/// Ensure tailscaled is running, and takes orders from us, before we talk to
/// its socket. The Pi image ships tailscaled *disabled at boot* (it adds ~8s to
/// a Zero W boot and is dead weight until the device is linked, see
/// packages/image/customize.sh), so the first `tailscale up` would otherwise
/// fail with "tailscaled doesn't appear to be running". A notify-type `start`
/// blocks until the daemon is ready; it's a no-op if already active.
///
/// tailscaled refuses `tailscale up` ("checkprefs access denied") from anyone
/// but root or its configured operator, so set that too. Retried briefly in
/// case the daemon isn't answering yet, and skipped when we couldn't start the
/// service (dev, or a host that manages tailscaled itself).
fn ensure_daemon_running(bin: &std::path::Path, operator_arg: &str) {
    if !sudo(&["systemctl", "start", "tailscaled.service"]) {
        return;
    }
    let bin = bin.to_string_lossy();
    for _ in 0..5 {
        if sudo(&[&bin, "set", operator_arg]) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    tracing::warn!("could not set the tailscale operator; `tailscale up` may be refused");
}

/// Persist tailscaled across reboots once a node is actually linked, so a
/// configured device restores its tunnel on every later boot. Called only
/// after `tailscale up` succeeds — abandoning setup leaves the daemon
/// un-enabled, keeping subsequent boots fast.
fn persist_daemon_enabled() {
    sudo(&["systemctl", "enable", "tailscaled.service"]);
}

fn which_tailscale() -> Option<PathBuf> {
    // `which` shells out to PATH; portable enough for macOS + Linux which
    // is everything we care about (Pi + dev). Could grow into a manual
    // PATH walk if we ever ship to a system without `which`, but the Pi
    // images we target all have it.
    let out = Command::new("which").arg("tailscale").output().ok()?;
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

/// Shared in-process state for an in-flight `tailscale up` invocation.
///
/// Held behind a `Mutex` on AppState. There's only ever one connect flow
/// running at a time (the UI is a single wizard step) so we don't bother
/// with a richer concurrency model.
#[derive(Debug, Default, Clone)]
pub struct ConnectState {
    /// Login URL parsed out of `tailscale up`'s stderr, once it appears.
    /// `None` between "we kicked off `up`" and "stderr produced a URL".
    pub auth_url: Option<String>,
    /// Last status line from the child (for debug/UI text).
    pub last_message: Option<String>,
    /// True while the child is alive.
    pub in_flight: bool,
}

pub type ConnectStateHandle = Arc<Mutex<ConnectState>>;

/// Public-facing tailscale state returned by /api/tailscale/status (and
/// folded into /api/setup-status).
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum TailscaleState {
    Unavailable {
        reason: String,
    },
    NotConnected,
    AwaitingAuth {
        auth_url: String,
    },
    ConnectedNoServe {
        tailnet: String,
        /// The address that worked before the device was renamed.
        #[serde(skip_serializing_if = "Option::is_none")]
        previous_url: Option<String>,
        /// Enabling HTTPS would replace something else served there.
        replaces_other: bool,
    },
    Configured {
        url: String,
        tailnet: String,
    },
}

/// Subset of `tailscale status --json` we care about. The full schema is
/// huge and version-volatile; only pull what we need.
#[derive(Debug, Deserialize)]
struct StatusJson {
    #[serde(rename = "BackendState")]
    backend_state: String,
    #[serde(rename = "Self")]
    self_node: Option<SelfNode>,
    #[serde(rename = "MagicDNSSuffix", default)]
    magic_dns_suffix: String,
}

#[derive(Debug, Deserialize)]
struct SelfNode {
    #[serde(rename = "DNSName", default)]
    dns_name: String,
    #[serde(rename = "HostName", default)]
    host_name: String,
}

/// Subset of `tailscale serve status --json`. Layout (as of 1.x):
/// `{ "TCP": {"443": {"HTTPS": true}}, "Web": {"<host>:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:4001"}}}} }`.
/// We only need to know which entries proxy our local port. See [`check_serve`].
#[derive(Debug, Deserialize, Default)]
struct ServeStatusJson {
    #[serde(rename = "Web", default)]
    web: serde_json::Map<String, serde_json::Value>,
}

/// Synchronously read tailscale's current state. Safe to call from a
/// blocking context (uses `Command::output`); axum handlers should wrap
/// it in `tokio::task::spawn_blocking`.
pub fn read_status(
    info: Option<&TailscaleInfo>,
    connect: &ConnectStateHandle,
    graphql_port: u16,
) -> TailscaleState {
    let Some(info) = info else {
        return TailscaleState::Unavailable {
            reason: "tailscale binary not found on PATH".to_string(),
        };
    };

    // If a `tailscale up` flow is in flight and produced a login URL,
    // surface it regardless of what `status` says — the user is mid-login
    // and we want the UI to keep showing the link until backend flips to
    // Running.
    {
        let guard = connect.lock().expect("connect state mutex poisoned");
        if let (true, Some(url)) = (guard.in_flight, guard.auth_url.clone()) {
            return TailscaleState::AwaitingAuth { auth_url: url };
        }
    }

    let status: StatusJson = match run_json(&info.path, &["status", "--json"]) {
        Ok(v) => v,
        Err(_) => return TailscaleState::NotConnected,
    };

    if status.backend_state != "Running" {
        return TailscaleState::NotConnected;
    }

    let tailnet = pretty_tailnet(&status);
    let serve: ServeStatusJson =
        run_json(&info.path, &["serve", "status", "--json"]).unwrap_or_default();
    let found = check_serve(&serve, graphql_port, &status);

    match found.url {
        Some(url) => TailscaleState::Configured { url, tailnet },
        None => TailscaleState::ConnectedNoServe {
            tailnet,
            previous_url: found.previous_url,
            replaces_other: found.replaces_other,
        },
    }
}

fn pretty_tailnet(s: &StatusJson) -> String {
    // Prefer the MagicDNS hostname (`pantry-host.tail-1234.ts.net`) when
    // available; fall back to the bare hostname for self-hosted control
    // planes that don't run MagicDNS.
    if let Some(self_node) = &s.self_node {
        if !self_node.dns_name.is_empty() {
            return self_node.dns_name.trim_end_matches('.').to_string();
        }
        if !self_node.host_name.is_empty() && !s.magic_dns_suffix.is_empty() {
            return format!(
                "{}.{}",
                self_node.host_name,
                s.magic_dns_suffix.trim_end_matches('.')
            );
        }
        if !self_node.host_name.is_empty() {
            return self_node.host_name.clone();
        }
    }
    s.magic_dns_suffix.trim_end_matches('.').to_string()
}

/// What `tailscale serve` has for us, as far as the UI cares.
#[derive(Debug, Default, PartialEq)]
struct ServeCheck {
    /// The working HTTPS address, on the name the device has now.
    url: Option<String>,
    /// An address on a name the device no longer has.
    previous_url: Option<String>,
    /// Something else answers at the root of the HTTPS address, and
    /// [`enable_serve`] would replace it.
    replaces_other: bool,
}

/// Look for our port among the served entries, each keyed `<host>:<port>` with
/// a Handlers map of `<path>` → `{ Proxy: "..." }`.
///
/// `tailscale serve` files an entry under the name the device had at the time
/// and leaves it there when the device is renamed. Certificates are only issued
/// for the current name, so an entry under any other one is dead. Serving again
/// adds an entry for the new name beside the old one, which is harmless.
fn check_serve(serve: &ServeStatusJson, graphql_port: u16, s: &StatusJson) -> ServeCheck {
    let needle = serve_target(graphql_port);
    let dns_name = s
        .self_node
        .as_ref()
        .map(|n| n.dns_name.trim_end_matches('.'))
        .unwrap_or("");
    let mut found = ServeCheck::default();
    for (host_key, val) in serve.web.iter() {
        let Some(handlers) = val.get("Handlers").and_then(|h| h.as_object()) else {
            continue;
        };
        let (host, port) = host_key.rsplit_once(':').unwrap_or((host_key, ""));
        let is_ours = handlers
            .values()
            .any(|h| h.get("Proxy").and_then(|v| v.as_str()) == Some(needle.as_str()));
        // With no name to compare against, take the entry's word for it.
        let is_current =
            dns_name.is_empty() || host.is_empty() || host.eq_ignore_ascii_case(dns_name);

        if is_ours && is_current {
            let host = if host.is_empty() {
                pretty_tailnet(s)
            } else {
                host.to_string()
            };
            if !host.is_empty() {
                return ServeCheck {
                    url: Some(format!("https://{host}")),
                    ..Default::default()
                };
            }
        } else if is_ours {
            found.previous_url = Some(format!("https://{host}"));
        } else if is_current && port == "443" && handlers.contains_key("/") {
            found.replaces_other = true;
        }
    }
    found
}

fn run_json<T: for<'de> Deserialize<'de>>(
    bin: &std::path::Path,
    args: &[&str],
) -> anyhow::Result<T> {
    let out = Command::new(bin).args(args).output()?;
    if !out.status.success() {
        anyhow::bail!(
            "{} {:?} exited {}",
            bin.display(),
            args,
            out.status.code().unwrap_or(-1)
        );
    }
    Ok(serde_json::from_slice(&out.stdout)?)
}

/// Spawn `tailscale up` in the background. Captures stderr (where the login
/// URL is printed) and updates `connect` as the URL appears and as the
/// child eventually exits.
///
/// Idempotent: if a connect is already in flight, this is a no-op. If
/// tailscale is already in `Running` state, `up` returns immediately with
/// no URL — the caller should call `read_status` afterward to confirm.
///
/// Returns immediately after spawning; reading stderr happens on a
/// background thread (cheap — one thread per connect attempt, which the
/// UI rate-limits to one at a time).
pub fn start_connect(info: &TailscaleInfo, connect: &ConnectStateHandle, hostname: &str) {
    {
        let mut guard = connect.lock().expect("connect state mutex poisoned");
        if guard.in_flight {
            return;
        }
        // Fresh attempt: clear any URL from a prior cancelled flow.
        guard.auth_url = None;
        guard.last_message = None;
        guard.in_flight = true;
    }

    let bin = info.path.clone();
    let hostname = hostname.to_string();
    let connect = Arc::clone(connect);

    std::thread::spawn(move || {
        let on_line = |line: String| {
            let mut guard = connect.lock().expect("connect state mutex poisoned");
            if guard.auth_url.is_none() {
                if let Some(url) = extract_login_url(&line) {
                    tracing::info!("tailscale login URL captured");
                    guard.auth_url = Some(url);
                }
            }
            guard.last_message = Some(line);
        };

        let result = match privileged::socket() {
            Some(socket) => {
                privileged::call(&socket, &Request::TailscaleUp { hostname }, on_line).map(|_| ())
            }
            None => up_with_sudo(&bin, &hostname, on_line),
        };

        let mut guard = connect.lock().expect("connect state mutex poisoned");
        guard.in_flight = false;
        guard.auth_url = None;
        guard.last_message = Some(match result {
            Ok(()) => "Tailscale connected.".to_string(),
            Err(e) => {
                tracing::warn!("tailscale up failed: {e}");
                e
            }
        });
    });
}

/// Link the device on an install without the root helper: `sudo` for the
/// daemon, and `tailscale up` as ourselves.
fn up_with_sudo(
    bin: &std::path::Path,
    hostname: &str,
    on_line: impl FnMut(String),
) -> Result<(), String> {
    // `--operator` lets the named local user run `tailscale` CLI commands
    // (status, logout, set, etc.) without sudo. We default to the systemd
    // unit's User= but honor TAILSCALE_OPERATOR so a deployment can override it.
    let operator = std::env::var("TAILSCALE_OPERATOR")
        .ok()
        .or_else(|| std::env::var("USER").ok())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "pi".to_string());
    let operator_arg = format!("--operator={operator}");

    // tailscaled may be kept off the boot path, so it may not be running yet on
    // the very first link. Start it (blocks until ready) before we hand it work.
    ensure_daemon_running(bin, &operator_arg);
    run_up(bin, hostname, &[&operator_arg], on_line)?;
    // Node is linked: make tailscaled survive reboots so the tunnel comes back
    // automatically from here on.
    persist_daemon_enabled();
    Ok(())
}

/// Run `tailscale up`, passing each line it prints to `on_line`. The login URL
/// is one of them:
///   "To authenticate, visit:\n\n        https://login.tailscale.com/a/XXXXXXXX\n\n"
///
/// Blocks until auth succeeds or it errors out. We don't impose a timeout
/// because the human user is the rate-limiting step.
pub fn run_up(
    bin: &std::path::Path,
    hostname: &str,
    extra_args: &[&str],
    mut on_line: impl FnMut(String),
) -> Result<(), String> {
    let mut child = Command::new(bin)
        .args(["up", "--hostname", hostname, "--timeout", "0s"])
        .args(extra_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to spawn tailscale: {e}"))?;
    if let Some(stderr) = child.stderr.take() {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            on_line(line);
        }
    }
    match child.wait() {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!(
            "tailscale up exited with code {}",
            s.code().unwrap_or(-1)
        )),
        Err(e) => Err(format!("tailscale up wait failed: {e}")),
    }
}

fn extract_login_url(line: &str) -> Option<String> {
    // tailscale prints the URL on its own line, indented with spaces.
    // Match the first `https://` token to be tolerant of upstream format
    // tweaks across versions.
    let idx = line.find("https://")?;
    let tail = &line[idx..];
    let end = tail
        .find(|c: char| c.is_whitespace())
        .unwrap_or(tail.len());
    Some(tail[..end].to_string())
}

/// Enable `tailscale serve --bg --https=443` proxying to the local
/// GraphQL port. Synchronous + blocking; wrap in `spawn_blocking` from
/// async contexts. Returns the updated TailscaleState so the caller can
/// hand it back to the UI in one round trip.
pub fn enable_serve(info: &TailscaleInfo, graphql_port: u16) -> anyhow::Result<()> {
    if let Some(socket) = privileged::socket() {
        let request = Request::TailscaleServe { port: graphql_port };
        privileged::call(&socket, &request, |_| ())
            .map_err(|e| anyhow::anyhow!("tailscale serve failed: {e}"))?;
        return Ok(());
    }
    let out = Command::new(&info.path)
        .args(serve_args(&serve_target(graphql_port)))
        .output()?;
    if !out.status.success() {
        anyhow::bail!(
            "tailscale serve failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

/// The address `tailscale serve` proxies to, always on this device.
pub fn serve_target(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

pub fn serve_args(target: &str) -> [&str; 4] {
    ["serve", "--bg", "--https=443", target]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const OURS: &str = "http://127.0.0.1:80";

    fn status(dns_name: &str) -> StatusJson {
        serde_json::from_value(json!({
            "BackendState": "Running",
            "Self": { "DNSName": dns_name, "HostName": "pantry" },
            "MagicDNSSuffix": "example.ts.net",
        }))
        .unwrap()
    }

    /// `tailscale serve status --json` with these `Web` entries.
    fn check(web: serde_json::Value, dns_name: &str) -> ServeCheck {
        let serve = json!({ "TCP": { "443": { "HTTPS": true } }, "Web": web });
        check_serve(
            &serde_json::from_value(serve).unwrap(),
            80,
            &status(dns_name),
        )
    }

    fn root(proxy: &str) -> serde_json::Value {
        json!({ "Handlers": { "/": { "Proxy": proxy } } })
    }

    fn url(url: &str) -> ServeCheck {
        ServeCheck {
            url: Some(url.into()),
            ..Default::default()
        }
    }

    #[test]
    fn an_entry_for_the_current_name_counts() {
        let web = json!({ "new-name.example.ts.net:443": root(OURS) });
        let expected = url("https://new-name.example.ts.net");
        assert_eq!(check(web.clone(), "new-name.example.ts.net."), expected);
        assert_eq!(check(web, "New-Name.example.ts.net"), expected);
    }

    #[test]
    fn an_entry_for_an_old_name_does_not() {
        let web = json!({ "old-name.example.ts.net:443": root(OURS) });
        assert_eq!(
            check(web, "new-name.example.ts.net."),
            ServeCheck {
                previous_url: Some("https://old-name.example.ts.net".into()),
                ..Default::default()
            }
        );
    }

    #[test]
    fn a_repaired_device_uses_the_current_name_whichever_comes_first() {
        for (old, new) in [("a-name", "b-name"), ("b-name", "a-name")] {
            let mut web = serde_json::Map::new();
            web.insert(format!("{old}.example.ts.net:443"), root(OURS));
            web.insert(format!("{new}.example.ts.net:443"), root(OURS));
            assert_eq!(
                check(web.into(), &format!("{new}.example.ts.net.")),
                url(&format!("https://{new}.example.ts.net"))
            );
        }
    }

    #[test]
    fn without_a_dns_name_any_entry_counts() {
        let web = json!({ "some-name.example.ts.net:443": root(OURS) });
        assert_eq!(check(web, ""), url("https://some-name.example.ts.net"));
    }

    #[test]
    fn an_entry_without_handlers_is_skipped() {
        let web = json!({
            "a-name.example.ts.net:8443": {},
            "new-name.example.ts.net:443": root(OURS),
        });
        assert_eq!(
            check(web, "new-name.example.ts.net."),
            url("https://new-name.example.ts.net")
        );
    }

    #[test]
    fn notices_what_enabling_https_would_replace() {
        let replaces = |web| check(web, "new-name.example.ts.net.").replaces_other;
        let other = "http://127.0.0.1:9000";
        assert!(replaces(
            json!({ "new-name.example.ts.net:443": root(other) })
        ));
        // Neither another port, another path nor a dead name is in the way.
        assert!(!replaces(
            json!({ "new-name.example.ts.net:8443": root(other) })
        ));
        assert!(!replaces(
            json!({ "old-name.example.ts.net:443": root(other) })
        ));
        assert!(!replaces(json!({
            "new-name.example.ts.net:443": { "Handlers": { "/app": { "Proxy": other } } }
        })));
        assert_eq!(
            check(json!({}), "new-name.example.ts.net."),
            ServeCheck::default()
        );
    }

    #[test]
    fn a_rename_then_enabling_again_end_to_end() {
        use std::os::unix::fs::PermissionsExt;
        // A stand-in that files served entries under its current name, as
        // `tailscale serve` does, and keeps the old one.
        let dir = std::env::temp_dir().join(format!("pantry-tailscale-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("tailscale");
        let script = r#"#!/bin/sh
old='"old-name.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:80"}}}'
new='"new-name.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:80"}}}'
case "$*" in
  "status --json") echo '{"BackendState":"Running","Self":{"DNSName":"new-name.example.ts.net."}}' ;;
  "serve status --json")
    if [ -e "$0.served" ]; then echo "{\"Web\":{$old,$new}}"; else echo "{\"Web\":{$old}}"; fi ;;
  "serve --bg --https=443 http://127.0.0.1:80") : > "$0.served" ;;
  *) exit 1 ;;
esac
"#;
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let info = TailscaleInfo {
            path,
            version: "test".into(),
        };
        let read = || json!(read_status(Some(&info), &ConnectStateHandle::default(), 80));

        assert_eq!(
            read(),
            json!({
                "state": "connected_no_serve",
                "tailnet": "new-name.example.ts.net",
                "previous_url": "https://old-name.example.ts.net",
                "replaces_other": false,
            })
        );
        enable_serve(&info, 80).unwrap();
        assert_eq!(
            read(),
            json!({
                "state": "configured",
                "tailnet": "new-name.example.ts.net",
                "url": "https://new-name.example.ts.net",
            })
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
