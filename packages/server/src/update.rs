//! The unprivileged half of an update: see whether there is a newer release,
//! download it, and ask root to install it.
//!
//! Off until the owner turns it on, and then once a day. Nothing here contacts
//! the internet otherwise, except when the owner presses the button. What it
//! fetches is two public files from this project's GitHub releases; it sends
//! nothing about the device beyond what any download does.
//!
//! Nothing here is trusted either. The signature is not checked on this side,
//! because the answer wouldn't count: `update_apply.rs` runs as root, decides
//! for itself, and assumes this process may have been taken over.
//!
//! Only the Pi image is set up for this (`scripts/pantry-update.conf` sets
//! `PANTRY_UPDATE_DIR`). Everywhere else [`support`] says why not.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::io::AsyncWriteExt;

use crate::privileged;
use crate::release;
use crate::routes::settings::{read_overrides, write_overrides};
use crate::update_apply::{
    read_last, LastUpdate, Outcome, MAX_BINARY, MAX_SIGNATURE, RECORD_DIR, STAGED_BINARY,
    STAGED_SIGNATURE,
};
use crate::AppState;

pub const RUNNING: &str = env!("CARGO_PKG_VERSION");

/// `latest` skips drafts and pre-releases, and needs no API token or quota.
const RELEASES: &str = "https://github.com/jpdevries/pantry-host/releases/latest/download";
const USER_AGENT: &str = "pantry-host-updater";

/// Kept beside the other settings but, like `SETUP_COMPLETE`, not in the list
/// `/api/settings-write` accepts: only the self-updating image has it.
const AUTO_KEY: &str = "AUTO_UPDATE";

const DAY: Duration = Duration::from_secs(24 * 60 * 60);

/// `version` goes out as `next`, since [`Status`] already has a `version`.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Phase {
    #[default]
    Idle,
    Checking,
    UpToDate,
    Available {
        #[serde(rename = "next")]
        version: String,
    },
    Downloading {
        #[serde(rename = "next")]
        version: String,
    },
    /// Handed to root. This process is about to be stopped.
    Installing {
        #[serde(rename = "next")]
        version: String,
        #[serde(skip)]
        since: i64,
    },
    Failed {
        message: String,
    },
}

impl Phase {
    fn busy(&self) -> bool {
        matches!(
            self,
            Phase::Checking | Phase::Downloading { .. } | Phase::Installing { .. }
        )
    }
}

pub type PhaseHandle = Arc<Mutex<Phase>>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub supported: bool,
    /// Why not, when not.
    pub reason: Option<String>,
    pub version: &'static str,
    pub auto: bool,
    /// Whether the owner has answered yet, on or off. Setup suggests "on" only
    /// until they have.
    pub auto_chosen: bool,
    #[serde(flatten)]
    pub phase: Phase,
    pub last: Option<LastUpdate>,
}

struct Support {
    staging: PathBuf,
    helper: PathBuf,
}

fn support() -> Result<Support, String> {
    let staging = std::env::var_os("PANTRY_UPDATE_DIR").filter(|v| !v.is_empty());
    let (Some(staging), Some(helper)) = (staging, privileged::socket()) else {
        return Err("This install is updated by hand.".to_string());
    };
    if release::TARGET.is_empty() {
        return Err("There are no releases for this kind of device.".to_string());
    }
    release::public_key().map_err(|e| e.to_string())?;
    Ok(Support {
        staging: staging.into(),
        helper,
    })
}

pub fn status(state: &AppState) -> Status {
    let support = support();
    let last = support
        .is_ok()
        .then(|| read_last(Path::new(RECORD_DIR)))
        .flatten();
    let mut phase = state.update.lock().unwrap();
    // Still here, and root has reported back since we asked: it said no. Or it
    // never will: the unit is killed after 30 minutes.
    if let Phase::Installing { since, .. } = *phase {
        let answered = last.as_ref().is_some_and(|last| last.at >= since);
        if answered || chrono::Utc::now().timestamp() - since > 40 * 60 {
            *phase = Phase::Idle;
        }
    }
    Status {
        supported: support.is_ok(),
        reason: support.err(),
        version: RUNNING,
        auto: is_auto(state),
        auto_chosen: read_overrides(state).contains_key(AUTO_KEY),
        phase: phase.clone(),
        last,
    }
}

pub fn is_auto(state: &AppState) -> bool {
    read_overrides(state)
        .get(AUTO_KEY)
        .is_some_and(|v| v == "true")
}

pub fn set_auto(state: &AppState, on: bool) -> std::io::Result<()> {
    let mut settings = read_overrides(state);
    settings.insert(AUTO_KEY.to_string(), on.to_string());
    write_overrides(state, &settings)
}

/// Claim the updater for one run. `Err` if a run is already going, or if this
/// install doesn't update itself.
fn begin(state: &AppState) -> Result<Support, String> {
    let support = support()?;
    // Also notices that root has turned the last one down.
    status(state);
    let mut phase = state.update.lock().unwrap();
    if phase.busy() {
        return Err("An update is already in progress.".to_string());
    }
    *phase = Phase::Checking;
    Ok(support)
}

fn set(state: &AppState, phase: Phase) {
    if let Phase::Failed { message } = &phase {
        tracing::warn!("update: {message}");
    }
    *state.update.lock().unwrap() = phase;
}

/// Look, and only look. Returns once the look has started.
pub fn start_check(state: &Arc<AppState>) -> Result<(), String> {
    begin(state)?;
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let phase = match newer_release(&state.http).await {
            Ok(Some((version, _))) => Phase::Available { version },
            Ok(None) => Phase::UpToDate,
            Err(message) => Phase::Failed { message },
        };
        set(&state, phase);
    });
    Ok(())
}

/// Look, download and install. Returns once it has started.
pub fn start_install(state: &Arc<AppState>) -> Result<(), String> {
    let support = begin(state)?;
    let state = Arc::clone(state);
    tokio::spawn(async move { install(&state, support, None).await });
    Ok(())
}

/// Check once a day for as long as the owner has that turned on. The first look
/// comes some minutes after boot: a Pi that is switched off at night would
/// otherwise never get one, and the first minutes are busy enough on one core.
pub fn spawn_daily(state: Arc<AppState>) {
    if support().is_err() {
        return;
    }
    tokio::spawn(async move {
        // Spread out, so Pis that came back from the same power cut don't all
        // ask at once.
        let jitter = uuid::Uuid::new_v4().as_u128() % 1800;
        tokio::time::sleep(Duration::from_secs(300 + jitter as u64)).await;
        loop {
            if is_auto(&state) {
                if let Ok(support) = begin(&state) {
                    // Don't stop the server every day to fail the same way.
                    let bad = read_last(Path::new(RECORD_DIR))
                        .filter(|last| last.outcome == Outcome::RolledBack)
                        .and_then(|last| last.version);
                    install(&state, support, bad).await;
                }
            }
            tokio::time::sleep(DAY).await;
        }
    });
}

async fn install(state: &AppState, support: Support, skip: Option<String>) {
    let run = async {
        let Some((version, signature)) = newer_release(&state.http).await? else {
            return Ok(Phase::UpToDate);
        };
        if skip.as_deref() == Some(version.as_str()) {
            tracing::info!("update: {version} was tried and put back; waiting for the next one");
            return Ok(Phase::Available { version });
        }
        set(
            state,
            Phase::Downloading {
                version: version.clone(),
            },
        );
        download(&state.http, &support.staging, &signature).await?;
        let since = chrono::Utc::now().timestamp();
        set(
            state,
            Phase::Installing {
                version: version.clone(),
                since,
            },
        );
        tracing::info!("update: downloaded {version}; asking to install it");
        let helper = support.helper;
        tokio::task::spawn_blocking(move || {
            privileged::call(&helper, &privileged::Request::InstallUpdate, |_| ())
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(Phase::Installing { version, since })
    };
    let phase = run.await.unwrap_or_else(|message| Phase::Failed { message });
    set(state, phase);
}

/// The latest release's version and signature, if it claims to be newer.
async fn newer_release(http: &reqwest::Client) -> Result<Option<(String, String)>, String> {
    let url = asset_url(".minisig");
    let Some(response) = get(http, &url, Duration::from_secs(30)).await? else {
        // The latest release has no build for this device. Nothing to do.
        return Ok(None);
    };
    let mut body = Vec::new();
    read_capped(response, MAX_SIGNATURE, |chunk| {
        body.extend_from_slice(chunk);
        std::future::ready(Ok(()))
    })
    .await?;
    let text = String::from_utf8(body).map_err(|_| "the release signature isn't text")?;
    let claimed = release::claimed(&text).map_err(|e| e.to_string())?;
    claimed
        .require(release::ARTIFACT, Some(release::TARGET))
        .map_err(|e| e.to_string())?;
    let newer = claimed.is_newer_than(RUNNING).map_err(|e| e.to_string())?;
    Ok(newer.then_some((claimed.version, text)))
}

async fn download(http: &reqwest::Client, staging: &Path, signature: &str) -> Result<(), String> {
    let disk = |e: std::io::Error| format!("could not save the download: {e}");
    // Start clean: whatever is in there is from an earlier run.
    let _ = tokio::fs::remove_dir_all(staging).await;
    tokio::fs::create_dir_all(staging).await.map_err(disk)?;

    // Slow WiFi is normal. The client's own 15 s limit would never do.
    let response = get(http, &asset_url(""), Duration::from_secs(30 * 60))
        .await?
        .ok_or("the release has a signature but no download")?;
    let file = tokio::fs::File::create(staging.join(STAGED_BINARY))
        .await
        .map_err(disk)?;
    let file = Arc::new(tokio::sync::Mutex::new(file));
    read_capped(response, MAX_BINARY, |chunk| {
        let (file, chunk) = (Arc::clone(&file), chunk.to_vec());
        async move { file.lock().await.write_all(&chunk).await.map_err(disk) }
    })
    .await?;
    file.lock().await.sync_all().await.map_err(disk)?;
    tokio::fs::write(staging.join(STAGED_SIGNATURE), signature)
        .await
        .map_err(disk)
}

fn asset_url(suffix: &str) -> String {
    // For trying a release out before it is one. Safe to leave open: whatever
    // comes back still has to carry our signature.
    let base = std::env::var("PANTRY_UPDATE_URL").ok();
    let base = base.as_deref().filter(|b| !b.is_empty());
    format!(
        "{}/{}-{}{suffix}",
        base.unwrap_or(RELEASES).trim_end_matches('/'),
        release::ARTIFACT,
        release::TARGET
    )
}

/// `None` for a 404.
async fn get(
    http: &reqwest::Client,
    url: &str,
    timeout: Duration,
) -> Result<Option<reqwest::Response>, String> {
    let response = http
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .timeout(timeout)
        .send()
        .await
        .map_err(|_| "Couldn't reach the download server. Is the internet working?")?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(format!("The download server answered {}.", response.status()));
    }
    Ok(Some(response))
}

async fn read_capped<F>(
    mut response: reqwest::Response,
    limit: u64,
    mut on_chunk: impl FnMut(&[u8]) -> F,
) -> Result<(), String>
where
    F: std::future::Future<Output = Result<(), String>>,
{
    let mut seen = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "The download was cut off.")?
    {
        seen += chunk.len() as u64;
        if seen > limit {
            return Err("The download is larger than a release should be.".to_string());
        }
        on_chunk(&chunk).await?;
    }
    Ok(())
}
