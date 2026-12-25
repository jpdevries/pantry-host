//! Verifying a signed Pantry Host release.
//!
//! A gift Pi sits in someone else's home, on their network, holding their
//! photos. Whatever can replace `pantry-server` there decides what runs as the
//! service user — and, through the privileged helper, what runs as root. An
//! unauthenticated update channel is therefore a remote-code-execution path
//! into a stranger's kitchen, which is why every release asset is signed on a
//! trusted machine and nothing installs a binary it cannot trace back to that
//! key. See `packages/server/scripts/release-pi.sh` for the signing side.
//!
//! # Who verifies
//!
//! Whoever is about to *install*, never whoever downloaded. On the Pi image the
//! unprivileged server fetches an asset into its own state directory
//! ([`crate::update`]) and then asks root to install it; the root process
//! ([`crate::update_apply`]) reads the staged file and verifies it itself,
//! against the key compiled into its own binary. A server that has been taken over can stage
//! whatever bytes it likes and gain nothing by it. Moving this check to the
//! caller's side would hand that attacker root, so don't.
//!
//! # What is trusted
//!
//! Only the bytes and the signature's *trusted comment*, both of which the
//! signature covers. The file name, the URL it arrived from, the GitHub release
//! it hung off and every HTTP header are attacker-controlled and tell us
//! nothing. That is the whole reason the version and target live in the trusted
//! comment: an attacker who can serve any past release still cannot dress an
//! old armv6 build up as a new one, because [`ReleaseInfo`] reads what the
//! publisher signed, not what the server was told.
//!
//! The content hash is *not* re-checked here. The signature already covers
//! every byte, so hashing them again proves nothing extra; `sha256` rides along
//! in the trusted comment so a person can match an asset against the published
//! `SHA256SUMS` by eye.

use minisign_verify::{PublicKey, Signature};

/// The public half of the release signing key, embedded at compile time so a
/// verifying binary carries its own trust anchor and never has to read one off
/// a filesystem an attacker may already own.
///
/// The private half lives on a trusted machine and is never committed, never
/// copied into an image and never given to CI — a signing key reachable by
/// anyone who can push a workflow is not a signing key. Until it is generated
/// this file is a placeholder and verification fails closed with
/// [`Error::NoSigningKey`].
const PUBLIC_KEY_FILE: &str = include_str!("../release-signing-key.pub");

/// Marks the committed placeholder, so a build with no key yet says so plainly
/// instead of reporting a corrupt one.
const NOT_GENERATED: &str = "NOT-YET-GENERATED";

/// The artifact name this crate's own binary is published under.
pub const ARTIFACT: &str = "pantry-server";

/// Which release asset this build is: `armv6`, `armv7`, `arm64`, or empty for a
/// build that isn't one of them. Set by `build.rs`.
pub const TARGET: &str = env!("PANTRY_RELEASE_TARGET");

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(
        "this build carries no release signing key, so it cannot verify an update \
         (see packages/server/scripts/release-pi.sh)"
    )]
    NoSigningKey,
    #[error("the release signing key built into this binary is unreadable: {0}")]
    BadSigningKey(String),
    #[error("that signature file could not be read: {0}")]
    BadSignature(String),
    #[error("the signature does not match these bytes ({0})")]
    NotVerified(String),
    #[error(
        "this signature was made with a different key than the one this build trusts \
         — check that release-signing-key.pub is the key that signed it"
    )]
    WrongKey,
    #[error(
        "this signature is not in the prehashed Ed25519 form releases use (legacy or \
         unsupported algorithm); re-sign it with a current minisign and no -l"
    )]
    WrongSignatureFormat,
    #[error("the signature's trusted comment has no `{0}` field")]
    MissingField(&'static str),
    #[error("this is a signed `{found}`, not the `{want}` that was expected")]
    WrongArtifact { want: String, found: String },
    #[error("this is a signed build for `{found}`, not for `{want}`")]
    WrongTarget { want: String, found: String },
    #[error("`{0}` is not a version number this can compare")]
    BadVersion(String),
}

/// What a verified release says about itself.
///
/// Every field is read from the signature's trusted comment, so reaching this
/// struct at all means the publisher signed these exact bytes *and* this exact
/// description of them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseInfo {
    /// Which artifact this is — [`ARTIFACT`] for the server binary. Guards
    /// against a signed *something else* being installed as the server.
    pub artifact: String,
    /// The release version, e.g. `0.10.2`.
    pub version: String,
    /// The build target, in `build-pi.sh`'s spelling: `armv6`, `armv7`, `arm64`.
    pub target: String,
    /// Commit the release was built from, when the publisher recorded one.
    pub commit: Option<String>,
    /// ISO 8601 build time, when the publisher recorded one.
    pub built: Option<String>,
    /// Hex SHA-256 of the signed bytes, for matching against `SHA256SUMS` by
    /// eye. Not re-checked — see the module docs.
    pub sha256: Option<String>,
}

/// The release signing key this binary was built with.
pub fn public_key() -> Result<PublicKey, Error> {
    if PUBLIC_KEY_FILE.contains(NOT_GENERATED) {
        return Err(Error::NoSigningKey);
    }
    PublicKey::decode(PUBLIC_KEY_FILE).map_err(|e| Error::BadSigningKey(e.to_string()))
}

/// Verify `bin` against `signature_text` (the contents of a `.minisig` file)
/// using the key built into this binary.
pub fn verify(bin: &[u8], signature_text: &str) -> Result<ReleaseInfo, Error> {
    verify_with(&public_key()?, bin, signature_text)
}

/// What a signature file *says* it signs, without checking that it did.
///
/// For deciding whether a 13 MB download is worth starting, and nothing else:
/// anyone who can answer for the download server can write this. The install
/// path verifies the real thing.
pub fn claimed(signature_text: &str) -> Result<ReleaseInfo, Error> {
    let signature =
        Signature::decode(signature_text).map_err(|e| Error::BadSignature(e.to_string()))?;
    ReleaseInfo::parse(signature.trusted_comment())
}

/// Verify against a caller-supplied key. Only the tests and the
/// `--verify-release` subcommand should need this; everything that installs
/// passes [`public_key`] so the trust anchor cannot be swapped out.
pub fn verify_with(
    key: &PublicKey,
    bin: &[u8],
    signature_text: &str,
) -> Result<ReleaseInfo, Error> {
    let signature =
        Signature::decode(signature_text).map_err(|e| Error::BadSignature(e.to_string()))?;

    // `allow_legacy: false` refuses minisign's pre-0.6 non-prehashed mode. We
    // have never published one, every current signer produces the prehashed
    // form, and accepting both would mean accepting the weaker of the two on an
    // attacker's say-so.
    // Tell these apart: "wrong bytes", "wrong key" and "wrong format" need
    // completely different fixes, and a release that silently reports the first
    // for all three is a long afternoon.
    key.verify(bin, &signature, false).map_err(|e| match e {
        minisign_verify::Error::UnexpectedKeyId => Error::WrongKey,
        minisign_verify::Error::UnexpectedAlgorithm
        | minisign_verify::Error::UnsupportedAlgorithm
        | minisign_verify::Error::UnsupportedLegacyMode => Error::WrongSignatureFormat,
        other => Error::NotVerified(other.to_string()),
    })?;

    ReleaseInfo::parse(signature.trusted_comment())
}

impl ReleaseInfo {
    /// Read the `key=value` fields out of a *verified* trusted comment.
    ///
    /// Only ever call this with a comment whose signature already checked out:
    /// minisign's untrusted comment carries the same shape and none of the
    /// guarantees.
    fn parse(trusted_comment: &str) -> Result<Self, Error> {
        let field = |name: &'static str| -> Option<String> {
            trusted_comment
                .split_whitespace()
                .find_map(|pair| pair.strip_prefix(name)?.strip_prefix('='))
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        };
        Ok(ReleaseInfo {
            artifact: field("artifact").ok_or(Error::MissingField("artifact"))?,
            version: field("version").ok_or(Error::MissingField("version"))?,
            target: field("target").ok_or(Error::MissingField("target"))?,
            // Recorded by the release script but not required, so adding a
            // field later cannot invalidate assets already in the wild.
            commit: field("commit"),
            built: field("built"),
            sha256: field("sha256"),
        })
    }

    /// Fail unless this is the artifact — and, where one is given, the target —
    /// that the caller is about to install.
    ///
    /// A signature proves a release is *ours*; it says nothing about whether it
    /// belongs on *this* machine. Without the target check an armv6 Pi would
    /// happily accept a correctly signed arm64 build and fail to start it. Pass
    /// `None` only when inspecting an asset, never on an install path.
    pub fn require(&self, artifact: &str, target: Option<&str>) -> Result<(), Error> {
        if self.artifact != artifact {
            return Err(Error::WrongArtifact {
                want: artifact.to_string(),
                found: self.artifact.clone(),
            });
        }
        if let Some(target) = target {
            if self.target != target {
                return Err(Error::WrongTarget {
                    want: target.to_string(),
                    found: self.target.clone(),
                });
            }
        }
        Ok(())
    }

    /// Whether this release is strictly newer than `current`.
    ///
    /// The guard against a downgrade attack: an old release carries a valid
    /// signature forever, so "signed by us" is never on its own a reason to
    /// install something. Errors rather than guessing when either version is
    /// unparseable, so an unreadable version can't be read as "go ahead".
    ///
    /// Pre-release and build suffixes are ignored, which makes `0.11.0-rc1` and
    /// `0.11.0` compare equal: ship an rc as its own patch number if a Pi needs
    /// to move between them.
    pub fn is_newer_than(&self, current: &str) -> Result<bool, Error> {
        let (theirs, ours) = (version_parts(&self.version)?, version_parts(current)?);
        let width = theirs.len().max(ours.len());
        for i in 0..width {
            let (t, o) = (
                theirs.get(i).copied().unwrap_or(0),
                ours.get(i).copied().unwrap_or(0),
            );
            if t != o {
                return Ok(t > o);
            }
        }
        Ok(false)
    }
}

/// `0.10.2` → `[0, 10, 2]`, ignoring any `-rc1` / `+build` suffix.
fn version_parts(version: &str) -> Result<Vec<u64>, Error> {
    let core = version
        .trim()
        .split(['-', '+'])
        .next()
        .unwrap_or_default()
        .trim();
    let bad = || Error::BadVersion(version.to_string());
    if core.is_empty() {
        return Err(bad());
    }
    core.split('.')
        .map(|part| part.parse::<u64>().map_err(|_| bad()))
        .collect()
}

/// Command-line flag that checks an asset and exits, instead of serving.
pub const VERIFY_FLAG: &str = "--verify-release";

/// `pantry-server --verify-release <binary> <binary>.minisig`
///
/// Lets anyone holding an asset check it by hand, through the same code the
/// updater will use — a recipient should never have to take our word for a
/// download, and a release that fails here must not be published.
pub fn run_verify_cli() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(2).collect();
    let (bin_path, sig_path, want_target) = match args.as_slice() {
        [bin, sig] => (bin, sig, None),
        [bin, sig, target] => (bin, sig, Some(target.as_str())),
        _ => {
            eprintln!("usage: pantry-server {VERIFY_FLAG} <binary> <binary>.minisig [target]");
            eprintln!("       target is armv6, armv7 or arm64; given, the asset must match it");
            std::process::exit(2);
        }
    };

    let bin =
        std::fs::read(bin_path).map_err(|e| anyhow::anyhow!("could not read {bin_path}: {e}"))?;
    let sig = std::fs::read_to_string(sig_path)
        .map_err(|e| anyhow::anyhow!("could not read {sig_path}: {e}"))?;

    let info = match verify(&bin, &sig) {
        Ok(info) => info,
        Err(e) => {
            eprintln!("REJECTED: {e}");
            std::process::exit(1);
        }
    };

    let running = env!("CARGO_PKG_VERSION");
    println!("signature ok — signed by the Pantry Host release key");
    println!("  artifact  {}", info.artifact);
    println!("  version   {}", info.version);
    println!("  target    {}", info.target);
    for (label, value) in [
        ("commit  ", &info.commit),
        ("built   ", &info.built),
        ("sha256  ", &info.sha256),
    ] {
        if let Some(value) = value {
            println!("  {label}  {value}");
        }
    }

    if let Err(e) = info.require(ARTIFACT, want_target) {
        eprintln!("\nREJECTED: {e}");
        std::process::exit(1);
    }

    match info.is_newer_than(running) {
        Ok(true) => println!("\nnewer than this binary ({running})."),
        Ok(false) => {
            println!("\nnot newer than this binary ({running}); an update would be refused.")
        }
        Err(e) => println!("\ncannot compare with this binary ({running}): {e}"),
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;

    /// A trusted comment of the shape `release-pi.sh` writes.
    const TRUSTED: &str = "artifact=pantry-server version=0.10.2 target=armv6 \
                           commit=380b0c7 built=2026-12-24T21:12:00Z sha256=5f70cbb8";

    /// A real legacy (non-prehashed) Ed25519 signature over `b"test"`, lifted
    /// from minisign-verify's own vectors, with the key that made it.
    const LEGACY_PK: &str = "RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
    const LEGACY_SIG: &str = "untrusted comment: signature from minisign secret key
RWQf6LRCGA9i59SLOFxz6NxvASXDJeRtuZykwQepbDEGt87ig1BNpWaVWuNrm73YiIiJbq71Wi+dP9eKL8OC351vwIasSSbXxwA=
trusted comment: timestamp:1555779966\tfile:test
QtKMXWyYcwdpZAlPF7tE2ENJkRd1ujvKjlj1m9RtHTBnZPa5WKU5uWRs5GoP5M/VqE81QFuMKI5k/SfNQUaOAA==";

    fn keypair() -> minisign::KeyPair {
        minisign::KeyPair::generate_unencrypted_keypair(minisign::KeyAlgorithm::Ed25519)
            .expect("could not generate a test key pair")
    }

    /// The verifying half of a test key pair.
    fn verifier(kp: &minisign::KeyPair) -> PublicKey {
        PublicKey::from_base64(&kp.pk.to_base64()).expect("public key did not round-trip")
    }

    fn sign(kp: &minisign::KeyPair, bin: &[u8], trusted: &str, untrusted: &str) -> String {
        minisign::sign(
            Some(&kp.pk),
            &kp.sk,
            std::io::Cursor::new(bin),
            Some(trusted),
            Some(untrusted),
        )
        .expect("could not sign test data")
        .into_string()
    }

    #[test]
    fn verifies_a_signed_release_and_reads_its_metadata() {
        let kp = keypair();
        let bin = b"a pretend pantry-server binary";
        let sig = sign(&kp, bin, TRUSTED, "pantry-host release");

        let info = verify_with(&verifier(&kp), bin, &sig).expect("a genuine release must verify");

        assert_eq!(info.artifact, "pantry-server");
        assert_eq!(info.version, "0.10.2");
        assert_eq!(info.target, "armv6");
        assert_eq!(info.commit.as_deref(), Some("380b0c7"));
        assert_eq!(info.built.as_deref(), Some("2026-12-24T21:12:00Z"));
        assert_eq!(info.sha256.as_deref(), Some("5f70cbb8"));
    }

    #[test]
    fn rejects_tampered_bytes() {
        let kp = keypair();
        let sig = sign(&kp, b"the binary we signed", TRUSTED, "c");

        let err = verify_with(&verifier(&kp), b"the binary we signed!", &sig)
            .expect_err("a changed byte must not verify");
        assert!(matches!(err, Error::NotVerified(_)), "got {err:?}");
    }

    #[test]
    fn rejects_a_signature_made_with_another_key() {
        let (ours, theirs) = (keypair(), keypair());
        let bin = b"a pretend pantry-server binary";
        // Correctly signed, genuinely prehashed, honest metadata — by the wrong
        // person. This is the whole point of pinning one key.
        let sig = sign(&theirs, bin, TRUSTED, "c");

        let err = verify_with(&verifier(&ours), bin, &sig)
            .expect_err("another key's signature must not verify");
        assert!(matches!(err, Error::WrongKey), "got {err:?}");
    }

    #[test]
    fn rejects_a_legacy_non_prehashed_signature() {
        let key = PublicKey::from_base64(LEGACY_PK).expect("vector key should decode");

        let err = verify_with(&key, b"test", LEGACY_SIG)
            .expect_err("we pass allow_legacy: false, so this must be refused");
        assert!(matches!(err, Error::WrongSignatureFormat), "got {err:?}");
    }

    #[test]
    fn believes_the_trusted_comment_and_not_the_untrusted_one() {
        let kp = keypair();
        let bin = b"a pretend pantry-server binary";
        // The untrusted comment is not covered by the signature: anyone holding
        // the file can rewrite it. Only the trusted comment may be believed.
        let sig = sign(
            &kp,
            bin,
            TRUSTED,
            "artifact=pantry-server version=9.9.9 target=arm64",
        );

        let info = verify_with(&verifier(&kp), bin, &sig).expect("should verify");
        assert_eq!(info.version, "0.10.2", "read the untrusted comment");
        assert_eq!(info.target, "armv6", "read the untrusted comment");
    }

    #[test]
    fn rejects_a_release_built_for_another_target() {
        let kp = keypair();
        let bin = b"an arm64 build";
        let sig = sign(
            &kp,
            bin,
            "artifact=pantry-server version=0.10.2 target=arm64",
            "c",
        );

        let info = verify_with(&verifier(&kp), bin, &sig).expect("signature itself is fine");
        let err = info
            .require(ARTIFACT, Some("armv6"))
            .expect_err("an arm64 build must not install on an armv6 Pi");
        assert!(
            matches!(&err, Error::WrongTarget { want, found } if want == "armv6" && found == "arm64"),
            "got {err:?}"
        );
    }

    #[test]
    fn rejects_a_signed_artifact_that_is_not_the_server() {
        let kp = keypair();
        let bin = b"a signed disk image, say";
        let sig = sign(
            &kp,
            bin,
            "artifact=pantry-host-pi-zero-w.img version=0.10.2 target=armv6",
            "c",
        );

        let info = verify_with(&verifier(&kp), bin, &sig).expect("signature itself is fine");
        let err = info
            .require(ARTIFACT, Some("armv6"))
            .expect_err("only the server binary may replace the server binary");
        assert!(matches!(err, Error::WrongArtifact { .. }), "got {err:?}");
    }

    #[test]
    fn refuses_a_downgrade_and_a_reinstall_of_the_same_version() {
        let at = |v: &str| ReleaseInfo {
            artifact: ARTIFACT.to_string(),
            version: v.to_string(),
            target: "armv6".to_string(),
            commit: None,
            built: None,
            sha256: None,
        };

        assert_eq!(at("0.10.2").is_newer_than("0.10.1").unwrap(), true);
        assert_eq!(at("0.11.0").is_newer_than("0.10.9").unwrap(), true);
        assert_eq!(at("1.0.0").is_newer_than("0.99.99").unwrap(), true);
        // A signature stays valid forever, so an old release is always on offer.
        assert_eq!(at("0.10.0").is_newer_than("0.10.1").unwrap(), false);
        assert_eq!(at("0.10.1").is_newer_than("0.10.1").unwrap(), false);
        // Shorter and longer forms compare by padding with zeros.
        assert_eq!(at("0.11").is_newer_than("0.10.9").unwrap(), true);
        assert_eq!(at("0.10.1").is_newer_than("0.10.1.0").unwrap(), false);
        // Suffixes are ignored, so an rc and its release compare equal.
        assert_eq!(at("0.11.0").is_newer_than("0.11.0-rc1").unwrap(), false);
    }

    #[test]
    fn an_unreadable_version_is_an_error_not_a_yes() {
        let info = ReleaseInfo {
            artifact: ARTIFACT.to_string(),
            version: "christmas-build".to_string(),
            target: "armv6".to_string(),
            commit: None,
            built: None,
            sha256: None,
        };
        assert!(matches!(
            info.is_newer_than("0.10.1"),
            Err(Error::BadVersion(_))
        ));
        // And the same when it's the *running* version that can't be read.
        let ok = ReleaseInfo {
            version: "0.10.2".to_string(),
            ..info
        };
        assert!(matches!(ok.is_newer_than(""), Err(Error::BadVersion(_))));
    }

    #[test]
    fn later_fields_may_be_absent_so_older_assets_keep_verifying() {
        let info = ReleaseInfo::parse("artifact=pantry-server version=0.9.0 target=armv7")
            .expect("the three required fields are enough");
        assert_eq!(info.commit, None);
        assert_eq!(info.built, None);
        assert_eq!(info.sha256, None);
    }

    #[test]
    fn a_trusted_comment_missing_a_required_field_is_rejected() {
        let err = ReleaseInfo::parse("artifact=pantry-server target=armv6")
            .expect_err("no version means no downgrade check, so refuse it");
        assert!(matches!(err, Error::MissingField("version")), "got {err:?}");

        let err = ReleaseInfo::parse("version=0.10.2 target=armv6").expect_err("no artifact");
        assert!(
            matches!(err, Error::MissingField("artifact")),
            "got {err:?}"
        );

        let err =
            ReleaseInfo::parse("artifact=pantry-server version=0.10.2").expect_err("no target");
        assert!(matches!(err, Error::MissingField("target")), "got {err:?}");

        // An empty value is a missing value, not an empty target.
        let err = ReleaseInfo::parse("artifact=pantry-server version=0.10.2 target=")
            .expect_err("empty target");
        assert!(matches!(err, Error::MissingField("target")), "got {err:?}");
    }

    #[test]
    fn minisign_timestamp_comments_are_not_mistaken_for_releases() {
        // What minisign writes when nobody passes `-t`. It must not parse as a
        // release, or an asset signed by hand would skip every check above.
        let err = ReleaseInfo::parse("timestamp:1555779966\tfile:pantry-server-armv6")
            .expect_err("a default minisign comment is not a release description");
        assert!(
            matches!(err, Error::MissingField("artifact")),
            "got {err:?}"
        );
    }

    #[test]
    fn the_committed_public_key_is_either_the_placeholder_or_a_real_key() {
        // Holds before and after the key is generated, and catches a corrupted
        // or half-pasted `release-signing-key.pub` the moment it lands.
        match public_key() {
            Ok(_) => {}
            Err(Error::NoSigningKey) => {}
            Err(e) => panic!("release-signing-key.pub is neither placeholder nor valid key: {e}"),
        }
    }
}
