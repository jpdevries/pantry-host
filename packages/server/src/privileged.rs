//! The few things pantry-server needs root for, done by a separate process.
//!
//! On the Pi image the server runs as its own user with no sudo rights and
//! `NoNewPrivileges`, so nothing it starts can become root. Joining a WiFi
//! network, linking Tailscale and installing an update do. For those it connects to a Unix
//! socket that only it can open. systemd starts one short-lived root process
//! per connection (`pantry-server --privileged-helper`, see
//! `scripts/pantry-helper@.service`), which reads a single [`Request`], checks
//! it, runs fixed commands and answers.
//!
//! The helper must treat everything it reads as hostile: a compromised server
//! can send whatever it likes. So the requests name *what* to do and never how.
//! No program, option, file path or profile name ever comes from the caller.
//!
//! Wire format, one JSON object per line: a [`Request`] in, then any number of
//! `{"line": …}` followed by one `{"done": {"ok": …, "message": …}}` out.
//!
//! The socket's path comes from `PANTRY_HELPER_SOCKET`. Without it (dev, or a
//! Pi set up by hand or from an older image) the callers use `sudo -n` as they
//! always have.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

/// Command-line flag that turns the binary into the helper.
pub const HELPER_FLAG: &str = "--privileged-helper";

/// Longest request we read. The largest real one is well under 1 KB.
const MAX_REQUEST: u64 = 4096;

/// No `Debug`: `WifiConnect` holds a password, which must not reach a log.
#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    /// List visible networks, rescanning first if the list is stale.
    WifiScan,
    /// Join a network and save it.
    WifiConnect { ssid: String, psk: String },
    /// Start tailscaled, link this device, and keep tailscaled on from then on.
    TailscaleUp { hostname: String },
    /// Serve `http://127.0.0.1:<port>` over HTTPS on the tailnet.
    TailscaleServe { port: u16 },
    /// Install the release the server has downloaded. Carries nothing: where it
    /// is and whether it may be installed are not the server's to say.
    InstallUpdate,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Reply {
    Line(String),
    Done { ok: bool, message: String },
}

/// The helper's socket, when this install has one.
pub fn socket() -> Option<PathBuf> {
    std::env::var_os("PANTRY_HELPER_SOCKET")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Send `request` to the helper and wait for it to finish, passing each line of
/// output to `on_line` as it arrives. Blocking.
pub fn call(
    socket: &Path,
    request: &Request,
    on_line: impl FnMut(String),
) -> Result<String, String> {
    let stream = UnixStream::connect(socket)
        .map_err(|e| format!("could not reach the system helper: {e}"))?;
    converse(stream, request, on_line)
}

fn converse(
    mut stream: UnixStream,
    request: &Request,
    mut on_line: impl FnMut(String),
) -> Result<String, String> {
    let mut body = serde_json::to_string(request).map_err(|e| e.to_string())?;
    body.push('\n');
    stream
        .write_all(body.as_bytes())
        .map_err(|e| format!("could not reach the system helper: {e}"))?;
    for line in BufReader::new(stream).lines() {
        let line = line.map_err(|e| format!("lost the system helper: {e}"))?;
        match serde_json::from_str(&line) {
            Ok(Reply::Line(text)) => on_line(text),
            Ok(Reply::Done { ok: true, message }) => return Ok(message),
            Ok(Reply::Done { ok: false, message }) => return Err(message),
            Err(e) => return Err(format!("unexpected answer from the system helper: {e}")),
        }
    }
    Err("the system helper stopped before finishing".to_string())
}

/// Programs the helper runs. Absolute, so PATH has no say in what root executes.
struct Tools {
    nmcli: PathBuf,
    systemctl: PathBuf,
    tailscale: PathBuf,
}

/// Entry point for `pantry-server --privileged-helper`. systemd passes the
/// accepted connection as stdin and stdout; stderr goes to the journal.
pub fn run_helper() -> anyhow::Result<()> {
    let tools = Tools {
        nmcli: "/usr/bin/nmcli".into(),
        systemctl: "/usr/bin/systemctl".into(),
        tailscale: "/usr/bin/tailscale".into(),
    };
    serve_one(std::io::stdin().lock(), std::io::stdout(), &tools)?;
    Ok(())
}

/// Answer the one request on `input`.
fn serve_one(input: impl Read, mut output: impl Write, tools: &Tools) -> std::io::Result<()> {
    let mut line = String::new();
    BufReader::new(input.take(MAX_REQUEST)).read_line(&mut line)?;
    let result = match serde_json::from_str::<Request>(&line) {
        // serde's message can quote the input, which may hold a password.
        Err(_) => Err("the request was not understood".to_string()),
        Ok(request) => {
            let mut send = |text: &str| {
                // The server may have gone away; the work still has to finish.
                let _ = write_reply(&mut output, &Reply::Line(text.to_string()));
            };
            perform(&request, tools, &mut send)
        }
    };
    let (ok, message) = match result {
        Ok(message) => (true, message),
        Err(message) => (false, message),
    };
    write_reply(&mut output, &Reply::Done { ok, message })
}

fn write_reply(output: &mut impl Write, reply: &Reply) -> std::io::Result<()> {
    let mut body = serde_json::to_string(reply)?;
    body.push('\n');
    output.write_all(body.as_bytes())?;
    output.flush()
}

fn perform(
    request: &Request,
    tools: &Tools,
    send: &mut dyn FnMut(&str),
) -> Result<String, String> {
    match request {
        Request::WifiScan => {
            eprintln!("wifi: scan");
            let out = run(&tools.nmcli, &crate::wifi::SCAN_ARGS)?;
            out.lines().for_each(send);
            Ok(String::new())
        }
        Request::WifiConnect { ssid, psk } => {
            check_ssid(ssid)?;
            check_psk(psk)?;
            eprintln!("wifi: joining {ssid:?}");
            crate::wifi::join_network(ssid, psk, |args| command(&tools.nmcli, args).output())?;
            Ok(format!("Connected to {ssid}."))
        }
        Request::TailscaleUp { hostname } => {
            check_hostname(hostname)?;
            eprintln!("tailscale: linking as {hostname:?}");
            run(&tools.systemctl, &["start", "tailscaled.service"])?;
            // No --operator. An operator can relink the device to a tailnet of
            // their choosing and turn on Tailscale SSH, which adds up to root.
            crate::tailscale::run_up(&tools.tailscale, hostname, &[], |line| send(&line))?;
            // Here and not in the server, so it happens even if the server was
            // restarted while the user was logging in.
            run(&tools.systemctl, &["enable", "tailscaled.service"])?;
            Ok("Tailscale connected.".to_string())
        }
        Request::TailscaleServe { port } => {
            eprintln!("tailscale: serving port {port}");
            let target = crate::tailscale::serve_target(*port);
            run(&tools.tailscale, &crate::tailscale::serve_args(&target))
        }
        Request::InstallUpdate => {
            eprintln!("update: starting");
            // Its own unit, because it needs to write where this one may not,
            // and because it outlives the server that asked. Don't wait: the
            // server is about to be stopped.
            run(
                &tools.systemctl,
                &["start", "--no-block", "pantry-update.service"],
            )
        }
    }
}

fn command(bin: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new(bin);
    // Not inherited: stdin and stdout are the caller's connection.
    cmd.args(args).stdin(Stdio::null());
    cmd
}

/// Run to completion; stdout on success, stderr (or a stand-in) on failure.
fn run(bin: &Path, args: &[&str]) -> Result<String, String> {
    let name = bin.file_name().unwrap_or_default().to_string_lossy();
    let out = command(bin, args)
        .output()
        .map_err(|e| format!("could not run {name}: {e}"))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if stderr.is_empty() {
        format!("{name} failed ({})", out.status)
    } else {
        stderr
    })
}

/// 802.11 caps a network name at 32 bytes.
fn check_ssid(ssid: &str) -> Result<(), String> {
    if ssid.is_empty() || ssid.len() > 32 || ssid.chars().any(char::is_control) {
        return Err("that isn't a usable network name".to_string());
    }
    Ok(())
}

/// Empty for an open network. Otherwise only an upper bound (64 is a raw WPA
/// key); NetworkManager gives a better message for a password that's too short.
fn check_psk(psk: &str) -> Result<(), String> {
    if psk.len() > 64 || psk.chars().any(char::is_control) {
        return Err("that isn't a usable WiFi password".to_string());
    }
    Ok(())
}

fn check_hostname(name: &str) -> Result<(), String> {
    let ok = !name.is_empty()
        && name.len() <= 253
        && !name.starts_with(['-', '.'])
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'));
    if ok {
        Ok(())
    } else {
        Err(format!("{name:?} isn't a usable device name"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// Stand-ins for the real programs. Each appends its arguments to `log`,
    /// one call per line and arguments split by `|`, then runs `body`.
    struct Fakes {
        dir: PathBuf,
        tools: Tools,
    }

    impl Fakes {
        fn new(nmcli: &str, tailscale: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("pantry-helper-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&dir).unwrap();
            let make = |name: &str, body: &str| {
                let path = dir.join(name);
                let log = dir.join("log");
                let script = format!(
                    "#!/bin/sh\n{{ printf '%s' {name}; printf '|%s' \"$@\"; echo; }} >> '{}'\n{body}\n",
                    log.display()
                );
                std::fs::write(&path, script).unwrap();
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
                path
            };
            let tools = Tools {
                nmcli: make("nmcli", nmcli),
                systemctl: make("systemctl", ""),
                tailscale: make("tailscale", tailscale),
            };
            Fakes { dir, tools }
        }

        fn calls(&self) -> Vec<String> {
            std::fs::read_to_string(self.dir.join("log"))
                .unwrap_or_default()
                .lines()
                .map(String::from)
                .collect()
        }

        /// A whole exchange over a real socket pair.
        fn exchange(&self, request: &Request) -> (Result<String, String>, Vec<String>) {
            let (client, server) = UnixStream::pair().unwrap();
            std::thread::scope(|s| {
                s.spawn(move || serve_one(&server, &server, &self.tools).unwrap());
                let mut lines = Vec::new();
                let result = converse(client, request, |l| lines.push(l));
                (result, lines)
            })
        }

        fn raw(&self, input: &str) -> String {
            let mut out = Vec::new();
            serve_one(input.as_bytes(), &mut out, &self.tools).unwrap();
            String::from_utf8(out).unwrap()
        }
    }

    impl Drop for Fakes {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn join(ssid: &str, psk: &str) -> Request {
        Request::WifiConnect {
            ssid: ssid.into(),
            psk: psk.into(),
        }
    }

    #[test]
    fn joins_a_network_under_its_own_profile_name() {
        let f = Fakes::new("", "");
        let (result, _) = f.exchange(&join("Home; $(id) 5G", "hunter2 hunter2"));
        assert_eq!(result.unwrap(), "Connected to Home; $(id) 5G.");
        assert_eq!(
            f.calls(),
            ["nmcli|--wait|45|device|wifi|connect|Home; $(id) 5G|name|pantry-Home; $(id) 5G|password|hunter2 hunter2"]
        );
    }

    #[test]
    fn a_failed_join_removes_only_its_own_profile() {
        let f = Fakes::new("[ \"$1\" = connection ] || { echo 'bad password' >&2; exit 4; }", "");
        let (result, _) = f.exchange(&join("Home", "wrong-password"));
        assert_eq!(result.unwrap_err(), "bad password");
        assert_eq!(f.calls()[1..], ["nmcli|connection|delete|id|pantry-Home"]);
    }

    #[test]
    fn scan_output_comes_back_line_by_line() {
        let f = Fakes::new("printf 'Home:80:WPA2\\nCafe\\\\:1:40:\\n'", "");
        let (result, lines) = f.exchange(&Request::WifiScan);
        assert!(result.is_ok());
        assert_eq!(lines, ["Home:80:WPA2", "Cafe\\:1:40:"]);
    }

    #[test]
    fn linking_streams_the_login_url_then_enables_the_daemon() {
        let f = Fakes::new("", "echo '  https://login.tailscale.com/a/abc' >&2");
        let (result, lines) = f.exchange(&Request::TailscaleUp {
            hostname: "pantry".into(),
        });
        assert_eq!(result.unwrap(), "Tailscale connected.");
        assert_eq!(lines, ["  https://login.tailscale.com/a/abc"]);
        assert_eq!(
            f.calls(),
            [
                "systemctl|start|tailscaled.service",
                "tailscale|up|--hostname|pantry|--timeout|0s",
                "systemctl|enable|tailscaled.service",
            ]
        );
    }

    #[test]
    fn an_abandoned_link_leaves_the_daemon_off_at_boot() {
        let f = Fakes::new("", "exit 1");
        let (result, _) = f.exchange(&Request::TailscaleUp {
            hostname: "pantry".into(),
        });
        assert!(result.is_err());
        assert!(!f.calls().iter().any(|c| c.contains("enable")));
    }

    #[test]
    fn serve_only_ever_points_at_this_device() {
        let f = Fakes::new("", "");
        let (result, _) = f.exchange(&Request::TailscaleServe { port: 80 });
        assert!(result.is_ok());
        assert_eq!(
            f.calls(),
            ["tailscale|serve|--bg|--https=443|http://127.0.0.1:80"]
        );
    }

    #[test]
    fn an_update_only_starts_the_unit_and_takes_no_details() {
        let f = Fakes::new("", "");
        assert!(f.exchange(&Request::InstallUpdate).0.is_ok());
        let starts = ["systemctl|start|--no-block|pantry-update.service"];
        assert_eq!(f.calls(), starts);
        for input in [
            r#"{"op":"install_update","path":"/tmp/evil"}"#,
            r#"{"op":"install_update","version":"9.9.9"}"#,
        ] {
            f.raw(input);
        }
        // An extra field is either refused or ignored, never acted on.
        assert!(f.calls().iter().all(|c| c == starts[0]));
    }

    #[test]
    fn bad_values_run_nothing() {
        let f = Fakes::new("", "");
        let long = "x".repeat(65);
        let host = |h: &str| Request::TailscaleUp { hostname: h.into() };
        for request in [
            join("", ""),
            join(&long, ""),
            join("a\nb", ""),
            join("Home", &long),
            join("Home", "pass\0word"),
            host(""),
            host("--ssh"),
            host("a b"),
            host("a\n--ssh"),
        ] {
            assert!(f.exchange(&request).0.is_err());
        }
        assert!(f.calls().is_empty());
    }

    #[test]
    fn malformed_requests_run_nothing_and_echo_nothing() {
        let f = Fakes::new("", "");
        let huge = format!("{{\"op\":\"wifi_connect\",\"ssid\":\"{}", "a".repeat(10_000));
        for input in [
            "",
            "hunter2",
            r#"{"op":"run","command":"hunter2"}"#,
            r#"{"op":"wifi_connect","ssid":"Home","psk":"hunter2","profile":"other"}"#,
            r#"{"op":"tailscale_serve","port":"/etc/hunter2"}"#,
            huge.as_str(),
        ] {
            let out = f.raw(input);
            assert!(out.contains(r#""ok":false"#), "{out}");
            assert!(!out.contains("hunter2"), "{out}");
        }
        assert!(f.calls().is_empty());
    }

    #[test]
    fn a_helper_that_dies_is_an_error_not_a_hang() {
        let (client, server) = UnixStream::pair().unwrap();
        drop(server);
        assert!(converse(client, &Request::WifiScan, |_| ()).is_err());
    }
}
