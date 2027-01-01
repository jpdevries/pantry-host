#!/usr/bin/env bash
# build.sh — produce a flashable Pantry Host SD-card image for a Raspberry Pi.
#
#   ./build.sh --target pi5   # 64-bit image for a Pi 5 (default target: zero-w)
#   ./build.sh                # full build: binary + image (cached Pi OS reused)
#   ./build.sh --skip-binary  # reuse packages/server/dist/pi/pantry-server-<arch>
#   ./build.sh --skip-pi-os   # require the cached Pi OS image; never download
#   ./build.sh --force-pi-os  # re-download Pi OS even if a cached copy exists
#   ./build.sh --no-kernel    # ship the stock Pi OS kernel (skip the custom kernel)
#   ./build.sh --skip-kernel  # require the cached custom kernel; never (re)build it
#   ./build.sh --force-kernel # fetch + fully rebuild the custom kernel
#   ./build.sh --no-compress  # leave the raw .img next to the .img.xz (faster dd)
#   ./build.sh --no-shrink    # keep the full ~2.4 GB rootfs (skip the shrink step)
#   ./build.sh --keep-old     # keep previous dist/ images (skip the prune step)
#   ./build.sh --env-file F   # read settings from F instead of .env.image
#   ./build.sh --with-homebox F
#                             # add HomeBox (F: the program homebox/build-homebox.sh
#                             # makes); needs a Pi 2 or newer, implies --no-kernel.
#                             # With --target pi5, build it with --arch arm64
#   ./build.sh --target pi5 --with-bots F
#                             # add the Telegram bots (F: the package
#                             # bots/build-bots.sh makes); off until set up on the Pi
#   ./build.sh --wifi-from-keychain SSID
#                             # macOS: save SSID as the first network, with the
#                             # password read from Keychain (never printed)
#
# Output: packages/image/dist/pantry-host-pi-zero-w-YYYYMMDD-HHMMSS.img(.xz)
#         + matching .sha256 (with HomeBox: pantry-host-homebox-pi3-…;
#         --target pi5: pantry-host-pi5-… or pantry-host-homebox-pi5-…)
#
# The flashing step is up to the user:
#   xzcat dist/<image>.img.xz | sudo dd of=/dev/diskN bs=4M status=progress
#
# WiFi is optional: bake credentials into .env.image for the fast direct-join
# path, or leave them blank to ship the first-boot captive portal (the device
# raises an AP and the user enters their network in a browser).

set -euo pipefail

# ---------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SERVER_DIR="$REPO_ROOT/packages/server"
HARDWARE_DIR="$REPO_ROOT/hardware"   # status-LED overlay + daemon (optional)
PORTAL_DIR="$SCRIPT_DIR/wifi-portal" # captive-portal daemon + unit (no-creds path)
WORK_DIR="$SCRIPT_DIR/work"
DIST_DIR="$SCRIPT_DIR/dist"
ENV_FILE="$SCRIPT_DIR/.env.image"
BUILDER_TAG="pantry-host-image-builder:latest"

mkdir -p "$WORK_DIR/cache" "$DIST_DIR"

log()  { echo "==> $*"; }
warn() { echo "warning: $*" >&2; }
die()  { echo "error: $*" >&2; exit 1; }

# Intermediate artifacts to remove on exit (success or failure): the staging
# .img only. work/cache/ (Pi OS download + decompressed raw, Tailscale .deb)
# and the final dist/ outputs are deliberately preserved.
CLEANUP_PATHS=()
cleanup() {
  local rc=$? p
  if [ "${#CLEANUP_PATHS[@]}" -gt 0 ]; then
    for p in "${CLEANUP_PATHS[@]}"; do
      [ -n "$p" ] && rm -f "$p"
    done
  fi
  exit "$rc"
}
trap cleanup EXIT

# Sweep orphaned staging images from prior runs that were killed before their
# own trap could fire (the current run's staging is tracked via CLEANUP_PATHS).
rm -f "$WORK_DIR"/staging-*.img "$WORK_DIR"/staging-*-pantry-server "$WORK_DIR"/staging-*-homebox "$WORK_DIR"/staging-*-bots.tar

# Flags ---------------------------------------------------------------------

TARGET="zero-w"
SKIP_BINARY=0
SKIP_PI_OS=0
FORCE_PI_OS=0
NO_KERNEL=0
SKIP_KERNEL=0
FORCE_KERNEL=0
COMPRESS=1
SHRINK=1
KEEP_OLD=0
KEYCHAIN_SSID=""
HOMEBOX_BIN=""
BOTS_TAR=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)      [ -n "${2:-}" ] || die "--target needs zero-w or pi5"; TARGET="$2"; shift ;;
    --skip-binary) SKIP_BINARY=1 ;;
    --skip-pi-os)  SKIP_PI_OS=1 ;;
    --force-pi-os) FORCE_PI_OS=1 ;;
    --no-kernel)   NO_KERNEL=1 ;;
    --skip-kernel) SKIP_KERNEL=1 ;;
    --force-kernel) FORCE_KERNEL=1 ;;
    --no-compress) COMPRESS=0 ;;
    --no-shrink)   SHRINK=0 ;;
    --keep-old)    KEEP_OLD=1 ;;
    --env-file)    [ -n "${2:-}" ] || die "--env-file needs a path"; ENV_FILE="$2"; shift ;;
    --with-homebox) [ -n "${2:-}" ] || die "--with-homebox needs the path of a HomeBox program"; HOMEBOX_BIN="$2"; shift ;;
    --with-bots)   [ -n "${2:-}" ] || die "--with-bots needs the path of a bots package"; BOTS_TAR="$2"; shift ;;
    --wifi-from-keychain) [ -n "${2:-}" ] || die "--wifi-from-keychain needs a network name"; KEYCHAIN_SSID="$2"; shift ;;
    -h|--help)
      sed -n '2,/^$/p' "$0" | sed 's|^# \{0,1\}||'
      exit 0
      ;;
    *) die "unknown flag: $1 (use --help)" ;;
  esac
  shift
done

# Target --------------------------------------------------------------------

# Everything that differs per board. The caches carry the architecture in their
# names: a 32-bit OS image left over from another build must never be picked up
# for a 64-bit one.
case "$TARGET" in
  zero-w)
    SERVER_ARCH="armv6"
    DEB_ARCH="armhf"
    DEFAULT_PI_OS_URL="https://downloads.raspberrypi.com/raspios_lite_armhf_latest"
    DEFAULT_PI_OS_SHA256=""
    IMAGE_NAME="pantry-host-pi-zero-w"
    HOMEBOX_IMAGE_NAME="pantry-host-homebox-pi3"
    HOMEBOX_ELF="ELF 32-bit LSB executable, ARM"
    BUILDER_PLATFORM=""
    GROW_MB=0
    ;;
  pi5)
    SERVER_ARCH="arm64"
    DEB_ARCH="arm64"
    # Pinned to Bookworm: customize.sh is written for it, and the _latest
    # redirector now serves Trixie.
    DEFAULT_PI_OS_URL="https://downloads.raspberrypi.com/raspios_oldstable_lite_arm64/images/raspios_oldstable_lite_arm64-2026-12-28/2026-12-28-raspios-bookworm-arm64-lite.img.xz"
    DEFAULT_PI_OS_SHA256="1b00342da50dbc46751d12a841ca5bc79af43bf1f7c57907af4ba07b4a95df62"
    IMAGE_NAME="pantry-host-pi5"
    HOMEBOX_IMAGE_NAME="pantry-host-homebox-pi5"
    HOMEBOX_ELF="ELF 64-bit LSB executable, ARM aarch64"
    # The same architecture as the image, so an Apple silicon Mac customizes it
    # without emulation, whatever DOCKER_DEFAULT_PLATFORM says.
    BUILDER_PLATFORM="linux/arm64"
    BUILDER_TAG="pantry-host-image-builder:arm64"
    # The stock image has almost no free space.
    GROW_MB=2048
    # The custom kernel is ARMv6 only.
    NO_KERNEL=1
    ;;
  *) die "unknown target: $TARGET (zero-w or pi5)" ;;
esac

# .env.image ----------------------------------------------------------------

if [ ! -f "$ENV_FILE" ]; then
  cat >&2 <<EOF
error: $ENV_FILE not found.

This file is gitignored on purpose — it holds your machine's build secrets.
Seed it from the example and edit:

    cp packages/image/.env.image.example packages/image/.env.image
    \$EDITOR packages/image/.env.image

Required: USER_PASSWORD (or SSH_AUTHORIZED_KEYS) — otherwise there's no way
into the Pi. WiFi creds are OPTIONAL: set WIFI_SSID + WIFI_PSK to bake a
network in (fast direct-join), or leave them blank to ship the first-boot
captive portal. WIFI_COUNTRY defaults to US.
EOF
  exit 2
fi

# shellcheck disable=SC1090
set -a; source "$ENV_FILE"; set +a

# WiFi creds are optional: set them to bake a network in (fast wpa_supplicant
# direct-join path), or leave them blank to ship the first-boot captive portal.
: "${WIFI_SSID:=}"
: "${WIFI_PSK:=}"
: "${SEED_WIFI_SSID:=}"
: "${SEED_WIFI_PSK:=}"
: "${WIFI_COUNTRY:=US}"
: "${HOSTNAME:=pantry}"
: "${USERNAME:=pi}"
: "${TIMEZONE:=Etc/UTC}"
: "${KEYBOARD_LAYOUT:=us}"

# Take the first network's password from the Mac's Keychain, so it never has to
# be typed, pasted or kept in an env file. macOS asks the user to approve it.
if [ -n "$KEYCHAIN_SSID" ]; then
  command -v security >/dev/null 2>&1 || die "--wifi-from-keychain only works on macOS"
  [ -z "$SEED_WIFI_SSID$SEED_WIFI_PSK" ] || die "--wifi-from-keychain: clear SEED_WIFI_SSID and SEED_WIFI_PSK in $ENV_FILE first"
  log "WiFi: asking Keychain for the '$KEYCHAIN_SSID' password (approve the macOS prompt)"
  SEED_WIFI_PSK="$(security find-generic-password -D 'AirPort network password' -a "$KEYCHAIN_SSID" -w /Library/Keychains/System.keychain 2>/dev/null)" \
    || die "no password from Keychain for '$KEYCHAIN_SSID' (not saved on this Mac, or the prompt was declined)"
  # WPA passphrases are 8-63 characters; 64 is a raw key. Report only that it's wrong.
  if [ "${#SEED_WIFI_PSK}" -lt 8 ] || [ "${#SEED_WIFI_PSK}" -gt 64 ]; then
    die "what Keychain returned for '$KEYCHAIN_SSID' isn't a usable WiFi password"
  fi
  SEED_WIFI_SSID="$KEYCHAIN_SSID"
  umask 077   # the finished image holds the password, so keep it to this user
fi

if [ -n "$WIFI_SSID" ] && [ -n "$SEED_WIFI_SSID" ]; then
  die "set WIFI_SSID or SEED_WIFI_SSID, not both (WIFI_SSID turns off changing networks later)"
elif [ -n "$SEED_WIFI_SSID" ]; then
  log "WiFi: '$SEED_WIFI_SSID' saved as the first network, captive portal as the fallback"
elif [ -n "$WIFI_SSID" ]; then
  log "WiFi: baking credentials for SSID '$WIFI_SSID' (fast direct-join path)"
else
  log "WiFi: no credentials set — image will ship the first-boot captive portal"
fi

# Fail fast on the one hard requirement (a way into the Pi) — customize.sh also
# enforces this, but only minutes deep inside the QEMU customizer, after the
# cross-compile + kernel + Pi OS download. Catch it here in <1s.
if [ -z "${USER_PASSWORD:-}" ] && [ -z "${SSH_AUTHORIZED_KEYS:-}" ]; then
  die "set USER_PASSWORD or SSH_AUTHORIZED_KEYS in $ENV_FILE — otherwise the Pi has no way in"
fi

# Anything on the network can try to log in with it, the server included, and
# whoever logs in can use sudo.
if [ "${USER_PASSWORD:-}" = "raspberry" ]; then
  warn "USER_PASSWORD is the well-known default. Change it in $ENV_FILE before giving this image to anyone."
fi

# Dependencies --------------------------------------------------------------

need() { command -v "$1" >/dev/null 2>&1 || die "missing dependency: $1"; }
need docker
need curl
need shasum

# HomeBox (optional) --------------------------------------------------------

if [ -n "$HOMEBOX_BIN" ]; then
  need file
  [ -f "$HOMEBOX_BIN" ] || die "no HomeBox program at $HOMEBOX_BIN (make one with homebox/build-homebox.sh)"
  case "$(file -b "$HOMEBOX_BIN")" in
    "$HOMEBOX_ELF"*"statically linked"*) ;;
    *) die "$HOMEBOX_BIN isn't a static program for --target $TARGET (expected: $HOMEBOX_ELF)" ;;
  esac
  IMAGE_NAME="$HOMEBOX_IMAGE_NAME"
  # The custom kernel is ARMv6 only and would stop a Pi 3 from booting.
  (( NO_KERNEL )) || log "--with-homebox: using the stock Pi OS kernel"
  NO_KERNEL=1
fi

# Telegram bots (optional) --------------------------------------------------

if [ -n "$BOTS_TAR" ]; then
  [ "$TARGET" = pi5 ] || die "--with-bots needs --target pi5: Hermes only runs on a 64-bit system"
  [ -f "$BOTS_TAR" ] || die "no bots package at $BOTS_TAR (make one with bots/build-bots.sh)"
fi

# Stage 1 — cross-compile pantry-server -------------------------------------

BINARY_PATH="$SERVER_DIR/dist/pi/pantry-server-$SERVER_ARCH"
if (( ! SKIP_BINARY )) || [ ! -x "$BINARY_PATH" ]; then
  log "cross-compiling pantry-server ($SERVER_ARCH)"
  ( cd "$SERVER_DIR" && ./scripts/build-pi.sh "$SERVER_ARCH" --no-image --no-verify )
fi
[ -x "$BINARY_PATH" ] || die "expected $BINARY_PATH after build-pi.sh"
log "binary: $BINARY_PATH ($(du -h "$BINARY_PATH" | cut -f1))"

# Stage 1.5 — cross-compile a stripped ARMv6 kernel -------------------------

# WiFi (brcmfmac) + root storage drivers are built into the kernel (=y) so they
# initialize during kernel boot instead of via a ~25s-late udev modprobe —
# pulling WiFi association ~20s earlier on the single ARMv6 core. The build runs
# in its own unprivileged container (Dockerfile.kernel); the source tree and
# ccache live in work/cache/ for fast incremental rebuilds. customize.sh injects
# the result as kernel-pantry.img and leaves the stock kernel.img as a fallback.
#   --no-kernel    ship the stock Pi OS kernel (KERNEL_OUT emptied → no inject)
#   --skip-kernel  reuse the cached artifacts; fail if absent
#   --force-kernel git-fetch the ref and rebuild from scratch
KERNEL_SRC="$WORK_DIR/cache/linux"
KERNEL_OUT="$WORK_DIR/cache/kernel-out"
KERNEL_CCACHE="$WORK_DIR/cache/ccache"
KERNEL_IMG="$KERNEL_OUT/kernel-pantry.img"
KERNEL_BUILDER_TAG="pantry-host-kernel-builder:latest"

if (( SKIP_KERNEL && FORCE_KERNEL )); then
  die "--skip-kernel and --force-kernel are mutually exclusive"
fi

if (( NO_KERNEL )); then
  log "skipping custom kernel (--no-kernel) — image ships the stock Pi OS kernel"
  KERNEL_OUT=""
elif (( SKIP_KERNEL )); then
  [ -f "$KERNEL_IMG" ] || die "--skip-kernel given but no cached kernel at $KERNEL_IMG"
  log "reusing cached custom kernel $KERNEL_IMG ($(du -h "$KERNEL_IMG" | cut -f1))"
else
  mkdir -p "$KERNEL_SRC" "$KERNEL_OUT" "$KERNEL_CCACHE"
  log "building kernel-builder container ($KERNEL_BUILDER_TAG)"
  docker build -t "$KERNEL_BUILDER_TAG" -f "$SCRIPT_DIR/Dockerfile.kernel" "$SCRIPT_DIR"
  log "cross-compiling custom kernel (first run clones + full build; later runs incremental)"
  docker run --rm \
    -v "$KERNEL_SRC:/src" \
    -v "$KERNEL_OUT:/out" \
    -v "$KERNEL_CCACHE:/ccache" \
    -e KERNEL_FETCH="$FORCE_KERNEL" \
    "$KERNEL_BUILDER_TAG"
  [ -f "$KERNEL_IMG" ] || die "expected $KERNEL_IMG after kernel build"
  log "kernel: $KERNEL_IMG ($(du -h "$KERNEL_IMG" | cut -f1)), release $(cat "$KERNEL_OUT/kernelrelease" 2>/dev/null || echo '?')"
fi

# Stage 2 — fetch Raspberry Pi OS Lite (Bookworm) ---------------------------

if [ -z "${PI_OS_URL:-}" ]; then
  PI_OS_URL="$DEFAULT_PI_OS_URL"
  PI_OS_SHA256="${PI_OS_SHA256:-$DEFAULT_PI_OS_SHA256}"
fi
# .env.image.example sets the 32-bit address, so a copy of it would otherwise
# build a Pi 5 image from the wrong OS.
case "$TARGET:$PI_OS_URL" in
  pi5:*armhf*) die "PI_OS_URL in $ENV_FILE is a 32-bit OS; clear PI_OS_URL and PI_OS_SHA256 for --target pi5" ;;
  zero-w:*arm64*) die "PI_OS_URL in $ENV_FILE is a 64-bit OS, which --target zero-w can't boot" ;;
esac
PI_OS_XZ="$WORK_DIR/cache/raspios-$DEB_ARCH-lite.img.xz"
PI_OS_RAW="$WORK_DIR/cache/raspios-$DEB_ARCH-lite.img"

# The Pi OS image is ~500 MB and immutable for a given release, so it's cached
# in work/cache/ and reused across runs by default — re-downloading every build
# wastes bandwidth and time. Download only when the cache is missing.
# --force-pi-os re-fetches a fresh copy (e.g. to pick up a newer _latest);
# --skip-pi-os insists on the cache and fails loudly if it isn't there.
if (( SKIP_PI_OS && FORCE_PI_OS )); then
  die "--skip-pi-os and --force-pi-os are mutually exclusive"
fi

if [ -f "$PI_OS_XZ" ] && (( ! FORCE_PI_OS )); then
  log "reusing cached Pi OS image $PI_OS_XZ ($(du -h "$PI_OS_XZ" | cut -f1)); pass --force-pi-os to re-download"
elif (( SKIP_PI_OS )); then
  die "--skip-pi-os given but no cached Pi OS image at $PI_OS_XZ"
else
  log "downloading $PI_OS_URL"
  curl -L --fail --retry 3 -o "$PI_OS_XZ" "$PI_OS_URL"
  if [ -n "${PI_OS_SHA256:-}" ]; then
    log "verifying SHA256 against PI_OS_SHA256"
    echo "$PI_OS_SHA256  $PI_OS_XZ" | shasum -a 256 -c -
  else
    # Try to grab the upstream-published checksum. The _latest_ redirector
    # also serves a .sha256 sibling; the per-release URLs do too.
    if curl -L --fail --retry 2 -s -o "$PI_OS_XZ.sha256" "$PI_OS_URL.sha256"; then
      log "verifying SHA256 against upstream $PI_OS_URL.sha256"
      # Some upstream files are "<hash>  <basename>" — rewrite the basename
      # to match our local path so shasum is happy.
      hash="$(awk '{print $1}' "$PI_OS_XZ.sha256")"
      echo "$hash  $PI_OS_XZ" | shasum -a 256 -c -
    else
      warn "no SHA256 available — proceeding without verification"
    fi
  fi
fi

# Reuse the decompressed raw when it's already current with the .img.xz (the
# .tmp→mv below guarantees a present raw is complete). A fresh download bumps
# the .xz mtime past the raw, which re-triggers decompression.
if [ -f "$PI_OS_RAW" ] && [ "$PI_OS_RAW" -nt "$PI_OS_XZ" ]; then
  log "reusing decompressed Pi OS image $PI_OS_RAW"
else
  log "decompressing Pi OS image"
  xz -dc -k "$PI_OS_XZ" > "$PI_OS_RAW.tmp"
  mv "$PI_OS_RAW.tmp" "$PI_OS_RAW"
fi

# Stage 3 — fetch a Tailscale .deb ------------------------------------------

TAILSCALE_DEB="$WORK_DIR/cache/tailscale-$DEB_ARCH.deb"
if [ -n "${TAILSCALE_DEB_URL:-}" ]; then
  log "downloading Tailscale deb from $TAILSCALE_DEB_URL"
  curl -L --fail --retry 3 -o "$TAILSCALE_DEB" "$TAILSCALE_DEB_URL"
else
  # Discover the latest stable .deb from Tailscale's apt index.
  # Repo layout: pkgs.tailscale.com/stable/raspbian is the apt repo root
  # ("deb https://pkgs.tailscale.com/stable/raspbian bookworm main") so
  # `bookworm` is the suite name, not a path segment. The Packages file
  # lives at dists/bookworm/main/binary-<arch>/.
  #
  # Deliberately broken into discrete steps (curl to file, gunzip, awk) so
  # macOS's bash 3.2 doesn't garble set -e + pipefail + command-substitution
  # semantics — that combination silently exits the script on any sub-failure
  # without printing the trap.
  log "looking up latest Tailscale $DEB_ARCH .deb"
  PKG_BASE="https://pkgs.tailscale.com/stable/raspbian"
  PKG_INDEX_GZ="$PKG_BASE/dists/bookworm/main/binary-$DEB_ARCH/Packages.gz"
  PKG_INDEX_PLAIN="$PKG_BASE/dists/bookworm/main/binary-$DEB_ARCH/Packages"
  PKG_CACHE="$WORK_DIR/cache/tailscale-Packages"

  rm -f "$PKG_CACHE" "$PKG_CACHE.gz"

  log "  GET $PKG_INDEX_GZ"
  set +e
  curl -L --fail --retry 3 -sS -o "$PKG_CACHE.gz" "$PKG_INDEX_GZ"
  curl_gz_rc=$?
  set -e
  if [ "$curl_gz_rc" -eq 0 ] && [ -s "$PKG_CACHE.gz" ]; then
    log "  decompressing Packages.gz"
    gunzip -f "$PKG_CACHE.gz"
  else
    log "  Packages.gz failed (curl exit $curl_gz_rc); trying plain Packages"
    log "  GET $PKG_INDEX_PLAIN"
    curl -L --fail --retry 3 -sS -o "$PKG_CACHE" "$PKG_INDEX_PLAIN"
  fi
  [ -s "$PKG_CACHE" ] || die "tailscale apt index not present at $PKG_CACHE after download"

  # The index lists every version ever published, in no useful order, so the
  # first entry can be years old. Take the highest one.
  TAILSCALE_FILENAME="$(awk '/^Package: tailscale$/{p=1; next} /^Package:/{p=0} p && /^Filename:/{print $2}' "$PKG_CACHE" | sort -V | tail -n 1)"
  [ -n "$TAILSCALE_FILENAME" ] || die "no 'Package: tailscale' / 'Filename:' pair in $PKG_CACHE"
  TAILSCALE_DEB_URL="$PKG_BASE/$TAILSCALE_FILENAME"
  log "downloading $TAILSCALE_DEB_URL"
  curl -L --fail --retry 3 -sS -o "$TAILSCALE_DEB" "$TAILSCALE_DEB_URL"
fi
log "tailscale deb: $TAILSCALE_DEB ($(du -h "$TAILSCALE_DEB" | cut -f1))"

# Stage 4 — register binfmt + build the customizer container ----------------

log "registering qemu binfmt handlers on the host (idempotent)"
docker run --rm --privileged tonistiigi/binfmt --install all >/dev/null 2>&1 \
  || warn "binfmt registration returned non-zero — chroot+qemu may fail"

log "building image-customizer container ($BUILDER_TAG)"
PLATFORM_ARGS=()
[ -z "$BUILDER_PLATFORM" ] || PLATFORM_ARGS=( --platform "$BUILDER_PLATFORM" )
docker build ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} -t "$BUILDER_TAG" -f "$SCRIPT_DIR/Dockerfile.builder" "$SCRIPT_DIR"

# Stage 5 — copy to staging .img + customize --------------------------------

STAMP="$(date -u +%Y%m%d-%H%M%S)"
STAGING_IMG="$WORK_DIR/staging-$STAMP.img"
cp "$PI_OS_RAW" "$STAGING_IMG"
# mv'd to dist/ on success; tracked so a failed/aborted run doesn't leak it.
CLEANUP_PATHS+=("$STAGING_IMG")
log "staging image: $STAGING_IMG ($(du -h "$STAGING_IMG" | cut -f1))"

# Mount a fresh copy of the binary, not dist/ itself. build-pi.sh overwrites that
# file in place, and Docker Desktop can go on reporting the previous build's size
# for it, so the customizer would install a truncated server. The checksum lets
# customize.sh refuse one if it ever happens again.
STAGING_BIN="$WORK_DIR/staging-$STAMP-pantry-server"
CLEANUP_PATHS+=("$STAGING_BIN")
cp "$BINARY_PATH" "$STAGING_BIN"
BINARY_SHA256="$(shasum -a 256 "$BINARY_PATH" | awk '{print $1}')"

# Hand the built kernel to the customizer when we have one. Built as an array
# so --no-kernel (empty KERNEL_OUT) adds nothing; the ${arr[@]+…} guard keeps
# the empty expansion safe under `set -u` on macOS's bash 3.2.
KERNEL_RUN_ARGS=()
if [ -n "${KERNEL_OUT:-}" ]; then
  KERNEL_RUN_ARGS=( -v "$KERNEL_OUT:/work/kernel:ro" -e KERNEL_DIR=/work/kernel )
fi

# Status-LED overlay + daemon (packages/../hardware). Same array guard so a
# checkout without the hardware dir just skips it — customize.sh no-ops then.
HW_RUN_ARGS=()
if [ -d "$HARDWARE_DIR" ]; then
  HW_RUN_ARGS=( -v "$HARDWARE_DIR:/work/hardware:ro" -e HARDWARE_DIR=/work/hardware )
fi

# Captive-portal daemon + unit (packages/image/wifi-portal). Same array guard:
# customize.sh installs it only on the no-creds path (and the dir always exists
# in-tree, so this is effectively always mounted).
PORTAL_RUN_ARGS=()
if [ -d "$PORTAL_DIR" ]; then
  PORTAL_RUN_ARGS=( -v "$PORTAL_DIR:/work/wifi-portal:ro" -e PORTAL_DIR=/work/wifi-portal )
fi

# HomeBox: a fresh copy of the program, for the same reason as pantry-server.
HOMEBOX_RUN_ARGS=()
if [ -n "$HOMEBOX_BIN" ]; then
  STAGING_HOMEBOX="$WORK_DIR/staging-$STAMP-homebox"
  CLEANUP_PATHS+=("$STAGING_HOMEBOX")
  cp "$HOMEBOX_BIN" "$STAGING_HOMEBOX"
  HOMEBOX_RUN_ARGS=(
    -v "$STAGING_HOMEBOX:/work/homebox-bin:ro" -e HOMEBOX_BIN=/work/homebox-bin
    -v "$SCRIPT_DIR/homebox:/work/homebox:ro" -e HOMEBOX_DIR=/work/homebox
    -e HOMEBOX_SHA256="$(shasum -a 256 "$HOMEBOX_BIN" | awk '{print $1}')"
  )
fi

# Telegram bots: the same again.
BOTS_RUN_ARGS=()
if [ -n "$BOTS_TAR" ]; then
  STAGING_BOTS="$WORK_DIR/staging-$STAMP-bots.tar"
  CLEANUP_PATHS+=("$STAGING_BOTS")
  cp "$BOTS_TAR" "$STAGING_BOTS"
  BOTS_RUN_ARGS=(
    -v "$STAGING_BOTS:/work/bots.tar:ro" -e BOTS_TAR=/work/bots.tar
    -v "$SCRIPT_DIR/bots:/work/bots:ro" -e BOTS_DIR=/work/bots
    -e BOTS_SHA256="$(shasum -a 256 "$BOTS_TAR" | awk '{print $1}')"
  )
fi

# Bind-mount paths into the container. /work/image.img must be the same
# device that the host writes to, so the customized data lands back here.
log "running customizer (this takes a few minutes under QEMU)"
# Secrets go by name only (-e NAME), which keeps their values out of `ps`.
export WIFI_PSK SEED_WIFI_PSK USER_PASSWORD="${USER_PASSWORD:-}"
docker run --rm --privileged ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
  -v "$STAGING_IMG:/work/image.img" \
  -v "$STAGING_BIN:/work/pantry-server:ro" \
  -v "$TAILSCALE_DEB:/work/tailscale.deb:ro" \
  -v "$SERVER_DIR:/work/server:ro" \
  ${KERNEL_RUN_ARGS[@]+"${KERNEL_RUN_ARGS[@]}"} \
  ${HW_RUN_ARGS[@]+"${HW_RUN_ARGS[@]}"} \
  ${PORTAL_RUN_ARGS[@]+"${PORTAL_RUN_ARGS[@]}"} \
  ${HOMEBOX_RUN_ARGS[@]+"${HOMEBOX_RUN_ARGS[@]}"} \
  ${BOTS_RUN_ARGS[@]+"${BOTS_RUN_ARGS[@]}"} \
  -e TARGET="$TARGET" \
  -e GROW_MB="$GROW_MB" \
  -e IMAGE_PATH=/work/image.img \
  -e BINARY_PATH=/work/pantry-server \
  -e BINARY_SHA256="$BINARY_SHA256" \
  -e TAILSCALE_DEB_PATH=/work/tailscale.deb \
  -e SERVER_DIR=/work/server \
  -e SHRINK_ROOTFS="$SHRINK" \
  -e WIFI_SSID="$WIFI_SSID" \
  -e WIFI_PSK \
  -e SEED_WIFI_SSID="$SEED_WIFI_SSID" \
  -e SEED_WIFI_PSK \
  -e WIFI_COUNTRY="$WIFI_COUNTRY" \
  -e HOSTNAME="$HOSTNAME" \
  -e USERNAME="$USERNAME" \
  -e USER_PASSWORD \
  -e SSH_AUTHORIZED_KEYS="${SSH_AUTHORIZED_KEYS:-}" \
  -e TIMEZONE="$TIMEZONE" \
  -e KEYBOARD_LAYOUT="$KEYBOARD_LAYOUT" \
  "$BUILDER_TAG"

# Stage 6 — move + checksum + (optional) compress ---------------------------

OUT_BASENAME="$IMAGE_NAME-$STAMP"
OUT_IMG="$DIST_DIR/$OUT_BASENAME.img"
mv "$STAGING_IMG" "$OUT_IMG"
( cd "$DIST_DIR" && shasum -a 256 "$OUT_BASENAME.img" > "$OUT_BASENAME.img.sha256" )

FINAL="$OUT_IMG"
if (( COMPRESS )); then
  log "compressing (xz -T0 -6 — multi-threaded, balanced)"
  xz -T0 -6 -f "$OUT_IMG"
  ( cd "$DIST_DIR" && shasum -a 256 "$OUT_BASENAME.img.xz" > "$OUT_BASENAME.img.xz.sha256" )
  FINAL="$OUT_IMG.xz"
fi

# Prune previous builds — now that this run's image (and checksum) is on disk,
# drop every other image of the same kind from dist/. --keep-old skips.
if (( ! KEEP_OLD )); then
  pruned=0
  shopt -s nullglob
  for f in "$DIST_DIR/$IMAGE_NAME"-*; do
    case "$f" in
      "$DIST_DIR/$OUT_BASENAME"*) continue ;;  # keep the build we just made
    esac
    rm -f "$f" && pruned=$((pruned + 1))
  done
  shopt -u nullglob
  (( pruned )) && log "pruned $pruned old build artifact(s) from $DIST_DIR"
fi

# Wrap up -------------------------------------------------------------------

echo
log "done."
ls -lh "$DIST_DIR"/$OUT_BASENAME*
echo
cat <<EOF
Flash it with the companion script (lists candidate disks, verifies the
checksum, unmounts, dd's, and grows the rootfs to fill the card):

    ./flash.sh                 # newest image in dist/, then pick a disk
    ./flash.sh "$FINAL"        # this specific image

For manual 'dd' instructions and all options: ./flash.sh --help
Then plug the card into the Pi and power on — see the README ("First boot")
for what to expect.
EOF
