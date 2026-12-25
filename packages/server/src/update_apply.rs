//! The root half of an update: check the staged release, swap it in, and put
//! the old one back if the new one doesn't come up.
//!
//! `update.rs` is the other half. It runs inside the unprivileged server, talks
//! to the internet, and leaves two files in the server's own directory. This
//! half runs as root in `scripts/pantry-update.service`, which can reach nothing
//! but this device, and treats those two files as hostile: the server that wrote
//! them may be compromised. It believes only what the release signature covers,
//! and it checks the very bytes it goes on to install.
//!
//! The order below is what makes a pulled plug survivable:
//!
//!   1. Verify. Copy the new binary in beside the old one and ask it its version.
//!   2. Keep a copy of the old binary. Stop the server, copy the database.
//!   3. Write `pending.json`. From here on an interrupted update gets finished
//!      or undone at the next boot (`scripts/pantry-update-recover.service`,
//!      which runs the *old* binary, since the new one may not run at all).
//!   4. Rename the new binary over the old one and start it.
//!   5. Answers with the right version? Delete `pending.json`. Otherwise put the
//!      old database and binary back.
//!
//! The database is copied because the new version migrates it on first start,
//! and the old version may not be able to read the result. Uploads aren't: they
//! are only ever added, and can be most of the card.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use minisign_verify::PublicKey;
use serde::{Deserialize, Serialize};

use crate::release;

/// Install what the server staged. Run by `pantry-update.service`.
pub const APPLY_FLAG: &str = "--apply-update";
/// Finish or undo an update that was cut off. Run at boot, only if there is one.
pub const FINISH_FLAG: &str = "--finish-update";
/// Print the version and exit. How step 1 asks a new binary what it is.
pub const VERSION_FLAG: &str = "--version";

/// Names of the staged files, inside the directory `update.rs` writes to.
pub const STAGED_BINARY: &str = "pantry-server";
pub const STAGED_SIGNATURE: &str = "pantry-server.minisig";

/// Largest binary and signature we will read. Today's are 13 MB and 463 bytes.
pub const MAX_BINARY: u64 = 64 * 1024 * 1024;
pub const MAX_SIGNATURE: u64 = 4096;

/// Where root keeps its notes. The server can read `last.json` and nothing else
/// here matters to it.
pub const RECORD_DIR: &str = "/var/lib/pantry-update";

const DATABASE: &str = "pantry.db";
/// Everything SQLite may have on disk for one database. A leftover `-wal` next
/// to a restored database would corrupt it, so the three move together.
const DATABASE_FILES: [&str; 3] = [DATABASE, "pantry.db-wal", "pantry.db-shm"];

/// How the last update went, for the settings page.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct LastUpdate {
    pub outcome: Outcome,
    /// The version that was being installed. Absent if we never got that far.
    pub version: Option<String>,
    pub message: String,
    /// Unix seconds.
    pub at: i64,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Installed,
    /// Turned down before anything changed.
    Refused,
    /// Installed, didn't come up, and the old version was put back.
    RolledBack,
}

#[derive(Serialize, Deserialize)]
struct Pending {
    version: String,
    previous: String,
}

struct Layout {
    /// Root-owned; holds the binary root itself runs.
    lib: PathBuf,
    /// The server's own directory. Nothing in it can be trusted.
    state: PathBuf,
    staged: PathBuf,
    record: PathBuf,
}

impl Layout {
    fn binary(&self) -> PathBuf {
        self.lib.join("pantry-server")
    }
    fn incoming(&self) -> PathBuf {
        self.lib.join("pantry-server.incoming")
    }
    fn previous(&self) -> PathBuf {
        self.lib.join("pantry-server.previous")
    }
    fn pending(&self) -> PathBuf {
        self.record.join("pending.json")
    }
    fn backup(&self) -> PathBuf {
        self.record.join("backup")
    }
}

/// What the update does to the running system. A trait so the tests can stand
/// in a server that won't start.
trait System {
    fn stop(&self) -> Result<(), String>;
    fn start(&self) -> Result<(), String>;
    /// Wait until the server answers as one of `versions`, and say which.
    fn comes_up_as<'a>(&self, versions: &[&'a str]) -> Option<&'a str>;
    /// Run a binary with `--version`.
    fn version_of(&self, binary: &Path) -> Result<String, String>;
}

/// Entry point for [`APPLY_FLAG`].
pub fn run_apply() -> anyhow::Result<()> {
    let layout = installed_layout();
    let system = Systemd::from_env();
    // Only reachable if the boot-time unit was skipped. Settle that one first.
    if layout.pending().exists() {
        report(&layout, finish(&layout, &system));
    }
    let key = release::public_key()?;
    let running = env!("CARGO_PKG_VERSION");
    exit_with(report(&layout, apply(&layout, &system, &key, running, release::TARGET)))
}

/// Entry point for [`FINISH_FLAG`].
pub fn run_finish() -> anyhow::Result<()> {
    let layout = installed_layout();
    if !layout.pending().exists() {
        return Ok(());
    }
    exit_with(report(&layout, finish(&layout, &Systemd::from_env())))
}

fn installed_layout() -> Layout {
    // Fixed, not configurable: nothing outside this file decides what root
    // overwrites. `customize.sh` and the units use the same paths.
    Layout {
        lib: "/usr/local/lib/pantry-host".into(),
        state: "/var/lib/pantry-host".into(),
        staged: "/var/lib/pantry-host/updates".into(),
        record: RECORD_DIR.into(),
    }
}

fn exit_with(last: LastUpdate) -> anyhow::Result<()> {
    if last.outcome != Outcome::Installed {
        std::process::exit(1);
    }
    Ok(())
}

/// Log how it went and leave it where the settings page can find it.
fn report(layout: &Layout, last: LastUpdate) -> LastUpdate {
    eprintln!("update: {:?}: {}", last.outcome, last.message);
    let written = serde_json::to_vec(&last)
        .map_err(|e| e.to_string())
        .and_then(|body| replace(&layout.record.join("last.json"), &body, 0o644));
    if let Err(e) = written {
        eprintln!("update: could not record that: {e}");
    }
    last
}

fn outcome(outcome: Outcome, version: Option<&str>, message: impl Into<String>) -> LastUpdate {
    LastUpdate {
        outcome,
        version: version.map(String::from),
        message: message.into(),
        at: chrono::Utc::now().timestamp(),
    }
}

fn apply(
    layout: &Layout,
    system: &dyn System,
    key: &PublicKey,
    running: &str,
    target: &str,
) -> LastUpdate {
    // Steps 1 and 2. Nothing has changed yet, so any error is just a refusal.
    let version = match prepare(layout, system, key, running, target) {
        Ok(version) => version,
        Err((version, message)) => {
            let _ = std::fs::remove_file(layout.incoming());
            return outcome(Outcome::Refused, version.as_deref(), message);
        }
    };
    let refuse = |message: String| {
        // The server was stopped for the copy. Whatever went wrong, the old
        // version is still in place, so bring it back.
        let _ = std::fs::remove_file(layout.incoming());
        let message = match system.start() {
            Ok(()) => message,
            Err(e) => format!("{message}; and the server would not restart: {e}"),
        };
        outcome(Outcome::Refused, Some(&version), message)
    };
    if let Err(e) = system.stop() {
        return refuse(format!("could not stop the server: {e}"));
    }
    if let Err(e) = back_up_database(layout) {
        return refuse(format!("could not back up the database: {e}"));
    }

    // Step 3.
    let pending = Pending {
        version: version.clone(),
        previous: running.to_string(),
    };
    let noted = serde_json::to_vec(&pending)
        .map_err(|e| e.to_string())
        .and_then(|body| replace(&layout.pending(), &body, 0o600));
    if let Err(e) = noted {
        let _ = std::fs::remove_file(layout.pending());
        return refuse(format!("could not note the update: {e}"));
    }

    // Step 4. Renaming is atomic: there is always a whole binary at that path.
    let swapped = std::fs::rename(layout.incoming(), layout.binary())
        .map_err(|e| e.to_string())
        .and_then(|()| sync_dir(&layout.lib))
        .and_then(|()| system.start());
    if let Err(e) = swapped {
        eprintln!("update: could not start {version}: {e}");
        return roll_back(layout, system, &pending);
    }

    // Step 5.
    settle(layout, system, &pending)
}

/// Pick up an update that was interrupted after step 3.
fn finish(layout: &Layout, system: &dyn System) -> LastUpdate {
    let pending = std::fs::read(layout.pending())
        .map_err(|e| e.to_string())
        .and_then(|b| serde_json::from_slice::<Pending>(&b).map_err(|e| e.to_string()));
    match pending {
        Ok(pending) => {
            let either = [pending.version.as_str(), pending.previous.as_str()];
            if system.comes_up_as(&either) != Some(pending.previous.as_str()) {
                return settle(layout, system, &pending);
            }
            // Cut off before the swap, or after the old version was back. The
            // database matches in both cases, so there is nothing to undo, and
            // restoring the copy could throw away something added since.
            if let Err(e) = remove_pending(layout) {
                eprintln!("update: could not clear the pending note: {e}");
            }
            outcome(
                Outcome::Refused,
                Some(&pending.version),
                format!(
                    "The update to {} was interrupted. Still on {}.",
                    pending.version, pending.previous
                ),
            )
        }
        // `replace` writes it whole or not at all, so this is a damaged card.
        // The binary in place is one or the other, both ours: leave it running.
        Err(e) => {
            let _ = std::fs::remove_file(layout.pending());
            outcome(
                Outcome::Refused,
                None,
                format!("could not read what was being installed: {e}"),
            )
        }
    }
}

fn settle(layout: &Layout, system: &dyn System, pending: &Pending) -> LastUpdate {
    if system.comes_up_as(&[&pending.version]).is_none() {
        eprintln!("update: {} did not come up", pending.version);
        return roll_back(layout, system, pending);
    }
    if let Err(e) = remove_pending(layout) {
        eprintln!("update: could not clear the pending note: {e}");
    }
    outcome(
        Outcome::Installed,
        Some(&pending.version),
        format!("Updated from {} to {}.", pending.previous, pending.version),
    )
}

/// Safe to repeat: if the power goes during this too, the next boot does it all
/// again from the same copies. The database goes back before the binary, so the
/// old version never starts on a database the new one has changed. And once both
/// are back `pending.json` goes, whether or not the server then answers:
/// restoring the same copy at every boot would keep erasing newer recipes.
fn roll_back(layout: &Layout, system: &dyn System, pending: &Pending) -> LastUpdate {
    let restore = || -> Result<(), String> {
        system.stop()?;
        restore_database(layout)?;
        copy_binary(&layout.previous(), &layout.incoming())?;
        std::fs::rename(layout.incoming(), layout.binary()).map_err(|e| e.to_string())?;
        sync_dir(&layout.lib)?;
        remove_pending(layout)
    };
    let restored = restore();
    // Even if part of that failed, a running server beats a stopped one.
    let started = system.start();
    let (new, old) = (&pending.version, &pending.previous);
    let message = match restored.and(started) {
        Err(e) => format!("{new} didn't start, and going back to {old} failed: {e}"),
        Ok(()) if system.comes_up_as(&[old]).is_none() => {
            format!("{new} didn't start. {old} was put back but isn't answering either.")
        }
        Ok(()) => format!("{new} didn't start, so {old} was put back."),
    };
    outcome(Outcome::RolledBack, Some(new), message)
}

fn remove_pending(layout: &Layout) -> Result<(), String> {
    std::fs::remove_file(layout.pending()).map_err(|e| e.to_string())?;
    sync_dir(&layout.record)
}

/// Step 1 and the binary half of step 2. The error carries the version once the
/// signature has vouched for it.
fn prepare(
    layout: &Layout,
    system: &dyn System,
    key: &PublicKey,
    running: &str,
    target: &str,
) -> Result<String, (Option<String>, String)> {
    let early = |message: String| (None, message);
    if target.is_empty() {
        return Err(early("this build doesn't know which release it is".into()));
    }
    let binary = read_untrusted(&layout.staged.join(STAGED_BINARY), MAX_BINARY).map_err(early)?;
    let signature =
        read_untrusted(&layout.staged.join(STAGED_SIGNATURE), MAX_SIGNATURE).map_err(early)?;
    let signature = String::from_utf8(signature)
        .map_err(|_| early("the signature file isn't text".into()))?;

    let info = release::verify_with(key, &binary, &signature).map_err(|e| early(e.to_string()))?;
    let version = info.version.clone();
    let signed = |message: String| (Some(version.clone()), message);
    info.require(release::ARTIFACT, Some(target))
        .map_err(|e| signed(e.to_string()))?;
    // A signature is good forever, so an old release with a known hole is still
    // "signed by us". Only ever go forwards.
    match info.is_newer_than(running) {
        Ok(true) => {}
        Ok(false) => {
            return Err(signed(format!(
                "{version} is not newer than {running}, which is already installed"
            )))
        }
        Err(e) => return Err(signed(e.to_string())),
    }

    // Write the bytes that were just checked, not the file they came from: the
    // server could have changed that file in between.
    let _ = std::fs::remove_file(layout.incoming());
    write_new(&layout.incoming(), &mut binary.as_slice(), 0o755).map_err(signed)?;

    // Does it run here, and does it agree about its version? A binary built as
    // 0.10.1 and signed as 0.10.2 would install, still call itself 0.10.1, and
    // take the same "update" again every day.
    let says = system
        .version_of(&layout.incoming())
        .map_err(|e| signed(format!("the new version doesn't run on this device: {e}")))?;
    if says != version {
        return Err(signed(format!(
            "it was signed as {version} but calls itself {says}"
        )));
    }

    let fresh = layout.lib.join("pantry-server.previous.new");
    copy_binary(&layout.binary(), &fresh)
        .and_then(|()| std::fs::rename(&fresh, layout.previous()).map_err(|e| e.to_string()))
        .and_then(|()| sync_dir(&layout.lib))
        .map_err(|e| signed(format!("could not keep a copy of the current version: {e}")))?;
    Ok(version)
}

/// Open a file in a directory someone else controls. No symlinks (the server
/// could point one at a file only root can read), and nothing that isn't a plain
/// file (opening a FIFO would hang here for good).
fn open_untrusted(path: &Path) -> std::io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::other("not a regular file"));
    }
    Ok(file)
}

fn read_untrusted(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let file = open_untrusted(path).map_err(|e| format!("could not read the staged {name}: {e}"))?;
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("could not read the staged {name}: {e}"))?;
    if bytes.len() as u64 > limit {
        return Err(format!("the staged {name} is too large"));
    }
    Ok(bytes)
}

/// Create `path`, which must not exist, and get its contents onto the card.
fn write_new(path: &Path, from: &mut dyn Read, mode: u32) -> Result<(), String> {
    let mut write = || -> std::io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)?;
        std::io::copy(from, &mut file)?;
        file.sync_all()
    };
    write().map_err(|e| format!("could not write {}: {e}", path.display()))
}

/// Swap in a small file so that a reader, or a power cut, sees all or nothing.
fn replace(path: &Path, body: &[u8], mode: u32) -> Result<(), String> {
    let fresh = path.with_extension("new");
    let _ = std::fs::remove_file(&fresh);
    write_new(&fresh, &mut &*body, mode)?;
    std::fs::rename(&fresh, path).map_err(|e| e.to_string())?;
    sync_dir(path.parent().unwrap_or(Path::new("/")))
}

fn copy_binary(from: &Path, to: &Path) -> Result<(), String> {
    let _ = std::fs::remove_file(to);
    let mut source = File::open(from).map_err(|e| e.to_string())?;
    write_new(to, &mut source, 0o755)
}

fn sync_dir(dir: &Path) -> Result<(), String> {
    File::open(dir)
        .and_then(|d| d.sync_all())
        .map_err(|e| format!("could not sync {}: {e}", dir.display()))
}

/// Copy the stopped server's database somewhere it can't reach.
fn back_up_database(layout: &Layout) -> Result<(), String> {
    let backup = layout.backup();
    if backup.exists() {
        std::fs::remove_dir_all(&backup).map_err(|e| e.to_string())?;
    }
    std::os::unix::fs::DirBuilderExt::mode(&mut std::fs::DirBuilder::new(), 0o700)
        .create(&backup)
        .map_err(|e| e.to_string())?;
    for name in DATABASE_FILES {
        match open_untrusted(&layout.state.join(name)) {
            Ok(mut file) => write_new(&backup.join(name), &mut file, 0o600)?,
            // A cleanly closed database has no -wal or -shm. One with no
            // pantry.db has nothing in it to lose, but then something is off.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && name != DATABASE => {}
            Err(e) => return Err(format!("{name}: {e}")),
        }
    }
    sync_dir(&backup)
}

/// Put the copy back, owned by whoever owns the directory (the server).
fn restore_database(layout: &Layout) -> Result<(), String> {
    let owner = std::fs::metadata(&layout.state).map_err(|e| e.to_string())?;
    // First, so an interruption can't leave the new version's -wal beside the
    // old version's database.
    for name in &DATABASE_FILES[1..] {
        match std::fs::remove_file(layout.state.join(name)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
    }
    // pantry.db last: until it lands, the next attempt starts over anyway.
    for name in DATABASE_FILES.iter().rev() {
        let mut source = match File::open(layout.backup().join(name)) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && *name != DATABASE => continue,
            Err(e) => return Err(format!("{name}: {e}")),
        };
        // Created fresh and renamed over, never opened in place: `pantry.db`
        // could have been turned into a link to a file only root can write.
        let fresh = layout.state.join(format!(".{name}.restore"));
        match std::fs::remove_file(&fresh) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
        write_new(&fresh, &mut source, 0o640)?;
        std::os::unix::fs::lchown(&fresh, Some(owner.uid()), Some(owner.gid()))
            .map_err(|e| e.to_string())?;
        std::fs::rename(&fresh, layout.state.join(name)).map_err(|e| e.to_string())?;
    }
    sync_dir(&layout.state)
}

struct Systemd {
    port: u16,
}

impl Systemd {
    fn from_env() -> Self {
        let port = std::env::var("GRAPHQL_PORT").ok();
        Systemd {
            port: port.and_then(|p| p.parse().ok()).unwrap_or(80),
        }
    }

    fn systemctl(args: &[&str]) -> Result<(), String> {
        let out = Command::new("/usr/bin/systemctl")
            .args(args)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("could not run systemctl: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }

    /// `true` if the server says it is `version` and can read its database.
    fn answers_as(&self, version: &str) -> bool {
        let says = request(self.port, "GET /api/version", None)
            .and_then(|body| serde_json::from_str::<serde_json::Value>(&body).ok());
        if says.as_ref().and_then(|v| v["version"].as_str()) != Some(version) {
            return false;
        }
        request(self.port, "POST /graphql", Some(r#"{"query":"{kitchens{slug}}"}"#))
            .and_then(|body| serde_json::from_str::<serde_json::Value>(&body).ok())
            .is_some_and(|v| v["data"]["kitchens"].is_array())
    }
}

/// A Pi Zero W answers within about 6 s of a restart. Leave a lot of room for a
/// slow card and a long migration: giving up early undoes a good update.
const COME_UP_TIMEOUT: Duration = Duration::from_secs(180);

impl System for Systemd {
    fn stop(&self) -> Result<(), String> {
        Self::systemctl(&["stop", "pantry-server.service"])
    }

    fn start(&self) -> Result<(), String> {
        // A new version that crash-looped may have used up its restarts.
        let _ = Self::systemctl(&["reset-failed", "pantry-server.service"]);
        // Skip the unit's dependencies. One is the WiFi setup hotspot, which
        // would run first and, if the router happens to be off, sit there
        // waiting for a person while the update looks like it failed.
        Self::systemctl(&[
            "start",
            "--job-mode=ignore-dependencies",
            "pantry-server.service",
        ])
    }

    fn comes_up_as<'a>(&self, versions: &[&'a str]) -> Option<&'a str> {
        let deadline = Instant::now() + COME_UP_TIMEOUT;
        while Instant::now() < deadline {
            if let Some(version) = versions.iter().find(|v| self.answers_as(v)) {
                return Some(version);
            }
            std::thread::sleep(Duration::from_secs(2));
        }
        None
    }

    fn version_of(&self, binary: &Path) -> Result<String, String> {
        let out = Command::new(binary)
            .arg(VERSION_FLAG)
            .env_clear()
            .stdin(Stdio::null())
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(out.status.to_string());
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }
}

/// Just enough HTTP to ask our own server a question. `reqwest` would bring an
/// async runtime into a root process that has no other use for one.
fn request(port: u16, line: &str, body: Option<&str>) -> Option<String> {
    let mut stream = std::net::TcpStream::connect_timeout(
        &([127, 0, 0, 1], port).into(),
        Duration::from_secs(5),
    )
    .ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(20))).ok()?;
    let body = body.unwrap_or_default();
    write!(
        stream,
        "{line} HTTP/1.0\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )
    .ok()?;
    let mut answer = String::new();
    stream.take(1 << 20).read_to_string(&mut answer).ok()?;
    let (head, body) = answer.split_once("\r\n\r\n")?;
    head.split(' ').nth(1).filter(|code| *code == "200")?;
    Some(body.to_string())
}

/// Read what [`report`] left. Called by the server for the settings page.
pub fn read_last(record_dir: &Path) -> Option<LastUpdate> {
    serde_json::from_slice(&std::fs::read(record_dir.join("last.json")).ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::os::unix::fs::{symlink, PermissionsExt};

    /// A pretend device. A "binary" is a text file holding the version it
    /// reports; starting one writes that version into the database, the way a
    /// migration would.
    struct Device {
        root: PathBuf,
        layout: Layout,
        key: minisign::KeyPair,
        /// Versions that install but never answer.
        broken: Vec<&'static str>,
        /// Pull the plug (panic) on the nth call into the system.
        unplug_at: Option<usize>,
        calls: RefCell<Vec<String>>,
        up: RefCell<bool>,
    }

    impl Device {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("pantry-update-{}", uuid::Uuid::new_v4()));
            let layout = Layout {
                lib: root.join("lib"),
                state: root.join("state"),
                staged: root.join("state/updates"),
                record: root.join("record"),
            };
            for dir in [&layout.lib, &layout.staged, &layout.record] {
                std::fs::create_dir_all(dir).unwrap();
            }
            std::fs::write(layout.binary(), "0.10.2").unwrap();
            std::fs::write(layout.state.join(DATABASE), "recipes").unwrap();
            let key =
                minisign::KeyPair::generate_unencrypted_keypair(minisign::KeyAlgorithm::Ed25519)
                    .unwrap();
            Device {
                root,
                layout,
                key,
                broken: vec![],
                unplug_at: None,
                calls: RefCell::default(),
                up: RefCell::new(true),
            }
        }

        fn stage(&self, says: &str, signed_as: &str) {
            self.stage_with(&self.key, says, signed_as);
        }

        fn stage_with(&self, key: &minisign::KeyPair, says: &str, signed_as: &str) {
            let comment = format!("artifact=pantry-server version={signed_as} target=armv6");
            let signature =
                minisign::sign(Some(&key.pk), &key.sk, says.as_bytes(), Some(&comment), None)
                    .unwrap();
            let staged = &self.layout.staged;
            std::fs::write(staged.join(STAGED_BINARY), says).unwrap();
            std::fs::write(staged.join(STAGED_SIGNATURE), signature.to_string()).unwrap();
        }

        fn apply(&self) -> LastUpdate {
            let key = PublicKey::from_base64(&self.key.pk.to_base64()).unwrap();
            apply(&self.layout, self, &key, "0.10.2", "armv6")
        }

        /// What the next boot does: the server starts, then the recovery unit
        /// runs if its condition holds.
        fn reboot(&mut self) -> Option<LastUpdate> {
            self.unplug_at = None;
            self.start().unwrap();
            self.layout
                .pending()
                .exists()
                .then(|| finish(&self.layout, self))
        }

        fn installed(&self) -> String {
            std::fs::read_to_string(self.layout.binary()).unwrap()
        }

        fn database(&self) -> String {
            std::fs::read_to_string(self.layout.state.join(DATABASE)).unwrap()
        }

        fn note(&self, call: &str) {
            let mut calls = self.calls.borrow_mut();
            calls.push(call.to_string());
            if self.unplug_at == Some(calls.len()) {
                drop(calls);
                std::panic::panic_any("unplugged");
            }
        }

        fn assert_untouched(&self) {
            assert_eq!(self.installed(), "0.10.2");
            assert_eq!(self.database(), "recipes");
            assert!(*self.up.borrow(), "the server was left stopped");
            assert!(!self.layout.pending().exists());
            assert!(!self.layout.incoming().exists());
        }
    }

    impl Drop for Device {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    impl System for Device {
        fn stop(&self) -> Result<(), String> {
            self.note("stop");
            *self.up.borrow_mut() = false;
            Ok(())
        }
        fn start(&self) -> Result<(), String> {
            self.note("start");
            *self.up.borrow_mut() = true;
            let version = self.installed();
            if version != "0.10.2" {
                let db = self.layout.state.join(DATABASE);
                std::fs::write(db, format!("recipes, migrated by {version}")).unwrap();
                std::fs::write(self.layout.state.join("pantry.db-wal"), &version).unwrap();
            }
            Ok(())
        }
        fn comes_up_as<'a>(&self, versions: &[&'a str]) -> Option<&'a str> {
            self.note("wait");
            let running = self.installed();
            if !*self.up.borrow() || self.broken.contains(&running.as_str()) {
                return None;
            }
            versions.iter().find(|v| **v == running).copied()
        }
        fn version_of(&self, binary: &Path) -> Result<String, String> {
            let mode = std::fs::metadata(binary).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o755);
            std::fs::read_to_string(binary).map_err(|e| e.to_string())
        }
    }

    #[test]
    fn installs_a_newer_release() {
        let d = Device::new();
        d.stage("0.10.3", "0.10.3");
        let last = d.apply();
        assert_eq!(last.outcome, Outcome::Installed, "{}", last.message);
        assert_eq!(d.installed(), "0.10.3");
        assert_eq!(d.database(), "recipes, migrated by 0.10.3");
        assert_eq!(*d.calls.borrow(), ["stop", "start", "wait"]);
        assert!(!d.layout.pending().exists());
        let kept = std::fs::read_to_string(d.layout.previous()).unwrap();
        assert_eq!(kept, "0.10.2");
    }

    #[test]
    fn puts_everything_back_when_the_new_version_does_not_come_up() {
        let mut d = Device::new();
        d.broken = vec!["0.10.3"];
        d.stage("0.10.3", "0.10.3");
        let last = d.apply();
        assert_eq!(last.outcome, Outcome::RolledBack);
        assert_eq!(last.message, "0.10.3 didn't start, so 0.10.2 was put back.");
        assert_eq!(last.version.as_deref(), Some("0.10.3"));
        d.assert_untouched();
        // The new version's journal would corrupt the old database.
        assert!(!d.layout.state.join("pantry.db-wal").exists());
    }

    #[test]
    fn survives_the_plug_being_pulled_at_any_point() {
        for broken in [vec![], vec!["0.10.3"]] {
            // A good update makes 3 calls and a rolled-back one 6; go past both.
            for unplug_at in 1..=7 {
                let mut d = Device::new();
                d.broken = broken.clone();
                d.unplug_at = Some(unplug_at);
                d.stage("0.10.3", "0.10.3");
                let run = std::panic::AssertUnwindSafe(|| d.apply());
                let _ = std::panic::catch_unwind(run);
                d.reboot();
                let context = format!("broken: {broken:?}, unplugged at call {unplug_at}");
                assert!(!d.layout.pending().exists(), "{context}");
                assert!(*d.up.borrow(), "{context}");
                if d.installed() == "0.10.3" {
                    assert!(broken.is_empty(), "left on a broken version; {context}");
                    assert_eq!(d.database(), "recipes, migrated by 0.10.3", "{context}");
                } else {
                    assert_eq!(d.installed(), "0.10.2", "{context}");
                    assert_eq!(d.database(), "recipes", "{context}");
                }
            }
        }
    }

    #[test]
    fn an_interruption_before_the_swap_keeps_recipes_added_since() {
        let mut d = Device::new();
        d.stage("0.10.3", "0.10.3");
        back_up_database(&d.layout).unwrap();
        let note = r#"{"version":"0.10.3","previous":"0.10.2"}"#;
        std::fs::write(d.layout.pending(), note).unwrap();
        std::fs::write(d.layout.state.join(DATABASE), "recipes and one more").unwrap();
        let last = d.reboot().unwrap();
        assert_eq!(last.outcome, Outcome::Refused);
        assert_eq!(d.database(), "recipes and one more");
        assert!(!d.layout.pending().exists());
    }

    #[test]
    fn a_rollback_happens_once_even_if_the_old_version_is_silent_too() {
        let mut d = Device::new();
        d.broken = vec!["0.10.2", "0.10.3"];
        d.stage("0.10.3", "0.10.3");
        let last = d.apply();
        assert_eq!(last.outcome, Outcome::RolledBack);
        assert!(last.message.contains("isn't answering either"));
        std::fs::write(d.layout.state.join(DATABASE), "newer recipes").unwrap();
        assert!(d.reboot().is_none());
        assert_eq!(d.database(), "newer recipes");
    }

    #[test]
    fn refuses_without_stopping_the_server() {
        let stranger =
            minisign::KeyPair::generate_unencrypted_keypair(minisign::KeyAlgorithm::Ed25519)
                .unwrap();
        type Setup<'a> = Box<dyn Fn(&Device) + 'a>;
        let cases: Vec<(&str, Setup)> = vec![
            ("not newer", Box::new(|d| d.stage("0.10.2", "0.10.2"))),
            ("not newer", Box::new(|d| d.stage("0.9.9", "0.9.9"))),
            // The trap: built as one version, signed as the next.
            ("calls itself 0.10.2", Box::new(|d| d.stage("0.10.2", "0.10.3"))),
            (
                "different key",
                Box::new(|d| d.stage_with(&stranger, "0.10.3", "0.10.3")),
            ),
            (
                "does not match",
                Box::new(|d| {
                    d.stage("0.10.3", "0.10.3");
                    std::fs::write(d.layout.staged.join(STAGED_BINARY), "0.10.4").unwrap();
                }),
            ),
            ("could not read", Box::new(|_| ())),
            (
                "too large",
                Box::new(|d| {
                    d.stage("0.10.3", "0.10.3");
                    let big = vec![b' '; MAX_SIGNATURE as usize + 1];
                    std::fs::write(d.layout.staged.join(STAGED_SIGNATURE), big).unwrap();
                }),
            ),
        ];
        for (expected, setup) in cases {
            let d = Device::new();
            setup(&d);
            let last = d.apply();
            assert_eq!(last.outcome, Outcome::Refused, "{expected}");
            assert!(last.message.contains(expected), "{expected}: {}", last.message);
            assert!(d.calls.borrow().is_empty(), "{expected}");
            d.assert_untouched();
        }
    }

    #[test]
    fn refuses_a_build_for_another_device() {
        let d = Device::new();
        d.stage("0.10.3", "0.10.3");
        let key = PublicKey::from_base64(&d.key.pk.to_base64()).unwrap();
        for target in ["arm64", ""] {
            let last = apply(&d.layout, &d, &key, "0.10.2", target);
            assert_eq!(last.outcome, Outcome::Refused);
            d.assert_untouched();
        }
    }

    #[test]
    fn does_not_follow_links_the_server_planted() {
        // Reading: a staged file that points somewhere only root can read.
        let d = Device::new();
        d.stage("0.10.3", "0.10.3");
        let secret = d.root.join("secret");
        std::fs::write(&secret, "0.10.3").unwrap();
        let staged = d.layout.staged.join(STAGED_BINARY);
        std::fs::remove_file(&staged).unwrap();
        symlink(&secret, &staged).unwrap();
        assert_eq!(d.apply().outcome, Outcome::Refused);
        d.assert_untouched();

        // Backing up: the same trick with the database. The server is already
        // stopped by then, so this also checks that it comes back.
        let d = Device::new();
        d.stage("0.10.3", "0.10.3");
        let secret = d.root.join("secret");
        std::fs::write(&secret, "secret").unwrap();
        let wal = d.layout.state.join("pantry.db-wal");
        symlink(&secret, &wal).unwrap();
        let last = d.apply();
        assert_eq!(last.outcome, Outcome::Refused, "{}", last.message);
        d.assert_untouched();
        assert_eq!(*d.calls.borrow(), ["stop", "start"]);
    }

    #[test]
    fn restoring_replaces_a_planted_link_instead_of_writing_through_it() {
        let d = Device::new();
        back_up_database(&d.layout).unwrap();
        let target = d.root.join("only-root-writes-this");
        std::fs::write(&target, "safe").unwrap();
        for name in ["pantry.db", ".pantry.db.restore", "pantry.db-wal"] {
            let path = d.layout.state.join(name);
            let _ = std::fs::remove_file(&path);
            symlink(&target, &path).unwrap();
        }
        restore_database(&d.layout).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "safe");
        assert_eq!(d.database(), "recipes");
        let db = d.layout.state.join(DATABASE);
        assert!(std::fs::symlink_metadata(db).unwrap().is_file());
    }

    #[test]
    fn a_fifo_is_refused_not_waited_on() {
        let d = Device::new();
        d.stage("0.10.3", "0.10.3");
        let staged = d.layout.staged.join(STAGED_BINARY);
        std::fs::remove_file(&staged).unwrap();
        let made = Command::new("mkfifo").arg(&staged).status().unwrap();
        assert!(made.success());
        assert_eq!(d.apply().outcome, Outcome::Refused);
        d.assert_untouched();
    }

    #[test]
    fn the_settings_page_can_read_the_result() {
        let d = Device::new();
        d.stage("0.10.3", "0.10.3");
        let last = report(&d.layout, d.apply());
        assert_eq!(read_last(&d.layout.record), Some(last));
    }
}
