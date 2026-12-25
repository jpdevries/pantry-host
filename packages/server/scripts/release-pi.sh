#!/usr/bin/env bash
# Build, checksum and sign Pantry Host server binaries for release.
#
#   ./scripts/release-pi.sh                      # armv6, build + sign + check
#   ./scripts/release-pi.sh --targets armv6,arm64
#   ./scripts/release-pi.sh --no-build           # sign what's already in dist/pi
#   ./scripts/release-pi.sh --upload v0.10.2     # also attach to an EXISTING release
#
# This script never creates a tag and never creates a release. --upload attaches
# assets to a release that already exists and refuses if it does not, because
# cutting a release is a decision, not a build step.
#
# What it produces, per target, in dist/release/v<version>/:
#
#   pantry-server-<target>          the binary
#   pantry-server-<target>.minisig  its signature
#   SHA256SUMS, SHA256SUMS.minisig  the same hashes, for checking by hand
#
# The signature's *trusted comment* carries artifact, version, target, commit,
# build time and hash. That comment is covered by the signature, which is what
# lets a Pi refuse an old release replayed at it: it reads the version the
# publisher signed rather than the file name it was handed. See src/release.rs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$SERVER_DIR/../.." && pwd)"
DIST_PI="$SERVER_DIR/dist/pi"
PUBLIC_KEY="$SERVER_DIR/release-signing-key.pub"
SECRET_KEY="${PANTRY_RELEASE_SECRET_KEY:-$HOME/.pantry-host/release-signing-key.key}"
NOT_GENERATED="NOT-YET-GENERATED"

TARGETS="armv6"
DO_BUILD=1
DO_SELF_CHECK=1
UPLOAD_TAG=""
VERSION=""

usage() {
  sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'
}

die() { echo "error: $*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --targets)        TARGETS="${2:?--targets needs a value}"; shift 2 ;;
    --version)        VERSION="${2:?--version needs a value}"; shift 2 ;;
    --upload)         UPLOAD_TAG="${2:?--upload needs a tag}"; shift 2 ;;
    --no-build)       DO_BUILD=0; shift ;;
    --no-self-check)  DO_SELF_CHECK=0; shift ;;
    -h|--help)        usage; exit 0 ;;
    *)                die "unknown argument: $1" ;;
  esac
done

IFS=',' read -r -a TARGET_LIST <<< "$TARGETS"
for t in "${TARGET_LIST[@]}"; do
  case "$t" in
    armv6|armv7|arm64) ;;
    *) die "unknown target '$t' (want armv6, armv7 or arm64)" ;;
  esac
done

# --- preflight ---------------------------------------------------------------

command -v minisign >/dev/null 2>&1 || die "minisign is not installed (brew install minisign)"
command -v shasum    >/dev/null 2>&1 || command -v sha256sum >/dev/null 2>&1 \
  || die "need shasum or sha256sum"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

grep -q "$NOT_GENERATED" "$PUBLIC_KEY" 2>/dev/null \
  && die "no release signing key yet — run ./scripts/release-keygen.sh first"
[ -f "$PUBLIC_KEY" ] || die "missing $PUBLIC_KEY"
[ -f "$SECRET_KEY" ] || die "no secret key at $SECRET_KEY
  It is deliberately outside the repository. Point PANTRY_RELEASE_SECRET_KEY at
  it, or restore it from your backup — the Pis in the field trust this key alone."

# Version: both manifests must already agree, so a release can't be cut from a
# tree that is half-bumped.
CARGO_VERSION="$(awk -F'"' '/^version = /{print $2; exit}' "$SERVER_DIR/Cargo.toml")"
NPM_VERSION="$(awk -F'"' '/^  "version":/{print $4; exit}' "$REPO_ROOT/package.json")"
[ -n "$CARGO_VERSION" ] || die "could not read version from packages/server/Cargo.toml"
[ "$CARGO_VERSION" = "$NPM_VERSION" ] \
  || die "version mismatch: packages/server/Cargo.toml says $CARGO_VERSION, package.json says $NPM_VERSION"
VERSION="${VERSION:-$CARGO_VERSION}"
# The binary reports the Cargo version whatever it is signed as, and a Pi
# refuses one that calls itself something else. Bump the manifests instead.
[ "$VERSION" = "$CARGO_VERSION" ] \
  || die "--version $VERSION, but this tree builds $CARGO_VERSION: no Pi would install that"

COMMIT="$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
BUILT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
if ! git -C "$REPO_ROOT" diff --quiet HEAD -- 2>/dev/null; then
  echo "warning: the working tree has uncommitted changes, so commit=$COMMIT does"
  echo "         not describe what is about to be signed." >&2
fi

# The bare base64 line of the public key, as it appears verbatim in any binary
# that embedded it.
PUBKEY_B64="$(awk 'NR==2' "$PUBLIC_KEY")"
[ -n "$PUBKEY_B64" ] || die "could not read the public key from $PUBLIC_KEY"

OUT_DIR="$SERVER_DIR/dist/release/v$VERSION"
mkdir -p "$OUT_DIR"

echo "==> Pantry Host $VERSION  (commit $COMMIT, targets: ${TARGET_LIST[*]})"
echo "    signing key: $SECRET_KEY"
echo "    output:      $OUT_DIR"
echo
echo "    minisign will ask for your passphrase once per asset"
echo "    (${#TARGET_LIST[@]} binaries + SHA256SUMS = $(( ${#TARGET_LIST[@]} + 1 )) times)."
echo

# --- build -------------------------------------------------------------------

if (( DO_BUILD )); then
  echo "==> building: npm run build:pi ${TARGET_LIST[*]}"
  ( cd "$REPO_ROOT" && DOCKER_DEFAULT_PLATFORM=linux/amd64 npm run build:pi -- "${TARGET_LIST[@]}" )
fi

# --- stage + hash + sign -------------------------------------------------------

: > "$OUT_DIR/SHA256SUMS"

for target in "${TARGET_LIST[@]}"; do
  src="$DIST_PI/pantry-server-$target"
  [ -f "$src" ] || die "no binary at $src (drop --no-build, or build it first)"

  # build-pi.sh's wrapper can exit 0 having left a stale artifact behind when
  # Docker quits mid-run, and a stale binary that gets signed is a signed lie.
  if (( DO_BUILD )); then
    age=$(( $(date +%s) - $(stat -f %m "$src" 2>/dev/null || stat -c %Y "$src") ))
    (( age < 3600 )) || die "$src is ${age}s old — the build did not refresh it"
  fi

  # The binary must embed the very key we are about to sign with. src/release.rs
  # bakes release-signing-key.pub in at compile time, so one built before the key
  # was generated — or against a different key — ships unable to verify any
  # update at all. Nothing downstream catches that: such a binary installs and
  # runs perfectly and only fails the first time an update arrives, on a Pi in
  # someone else's house.
  grep -aqF "$PUBKEY_B64" "$src" || die "$src does not embed the current release signing key.
  It was built before the key existed, or against a different one. Rebuild it
  (drop --no-build) — signing this would publish an update no Pi can check."

  dest="$OUT_DIR/pantry-server-$target"
  cp "$src" "$dest"
  hash="$(sha256_of "$dest")"
  size="$(wc -c < "$dest" | tr -d ' ')"
  echo "$hash  pantry-server-$target" >> "$OUT_DIR/SHA256SUMS"

  # Every field here is covered by the signature. src/release.rs requires
  # artifact, version and target, and treats the rest as metadata.
  comment="artifact=pantry-server version=$VERSION target=$target commit=$COMMIT built=$BUILT sha256=$hash"

  echo "==> signing pantry-server-$target  ($size bytes)"
  minisign -S -s "$SECRET_KEY" -m "$dest" -x "$dest.minisig" \
    -t "$comment" \
    -c "Pantry Host $VERSION for $target — verify: pantry-server --verify-release"
done

echo "==> signing SHA256SUMS"
minisign -S -s "$SECRET_KEY" -m "$OUT_DIR/SHA256SUMS" -x "$OUT_DIR/SHA256SUMS.minisig" \
  -t "artifact=SHA256SUMS version=$VERSION target=any commit=$COMMIT built=$BUILT" \
  -c "Pantry Host $VERSION checksums"

cp "$PUBLIC_KEY" "$OUT_DIR/release-signing-key.pub"

# --- check what we just made ---------------------------------------------------

echo
echo "==> checking every signature with minisign -V"
for target in "${TARGET_LIST[@]}"; do
  minisign -V -q -p "$PUBLIC_KEY" \
    -x "$OUT_DIR/pantry-server-$target.minisig" \
    -m "$OUT_DIR/pantry-server-$target" \
    || die "pantry-server-$target failed its own signature check"
  echo "    ok  pantry-server-$target"
done
minisign -V -q -p "$PUBLIC_KEY" -x "$OUT_DIR/SHA256SUMS.minisig" -m "$OUT_DIR/SHA256SUMS" \
  || die "SHA256SUMS failed its own signature check"
echo "    ok  SHA256SUMS"

if (( DO_SELF_CHECK )); then
  # The check that matters most: run the asset past the *same code the Pi runs*,
  # built from this tree, so it uses the public key that will be baked into the
  # binaries we are about to publish. Catches signing with the wrong key, and
  # forgetting to commit a regenerated public key — either of which ships
  # updates no Pi will ever accept.
  echo
  echo "==> checking with this tree's own verifier (cargo build, first run is slow)"
  ( cd "$SERVER_DIR" && cargo build --quiet --bin pantry-server )
  verifier="$REPO_ROOT/target/debug/pantry-server"
  for target in "${TARGET_LIST[@]}"; do
    "$verifier" --verify-release \
      "$OUT_DIR/pantry-server-$target" "$OUT_DIR/pantry-server-$target.minisig" "$target" \
      || die "pantry-server-$target was rejected by the verifier this tree ships"
  done
fi

# --- summary --------------------------------------------------------------------

echo
echo "==> assets in $OUT_DIR"
ls -lh "$OUT_DIR" | sed 's/^/    /'
echo
if [ -n "$UPLOAD_TAG" ]; then
  command -v gh >/dev/null 2>&1 || die "gh is not installed"
  gh release view "$UPLOAD_TAG" >/dev/null 2>&1 \
    || die "no release tagged $UPLOAD_TAG exists.
  This script does not create releases. Cut it first, then re-run with --upload."
  echo "==> attaching assets to release $UPLOAD_TAG"
  gh release upload "$UPLOAD_TAG" "$OUT_DIR"/* --clobber
  echo "    done: $(gh release view "$UPLOAD_TAG" --json url -q .url)"
else
  echo "Nothing has been published. To attach these to an existing release:"
  echo
  echo "  gh release upload <tag> $OUT_DIR/* --clobber"
  echo
  echo "Recipients can check a download without any of our tooling:"
  echo
  echo "  minisign -V -p release-signing-key.pub -m pantry-server-armv6"
fi
