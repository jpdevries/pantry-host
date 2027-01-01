#!/usr/bin/env bash
# build-homebox.sh — build HomeBox for a Raspberry Pi (Pi 2 or newer).
#
#   ./homebox/build-homebox.sh ~/src/homebox            # → work/homebox/homebox-armv7
#   ./build.sh --with-homebox work/homebox/homebox-armv7
#
#   ./homebox/build-homebox.sh --arch arm64 ~/src/homebox   # 64-bit, for a Pi 5
#   ./build.sh --target pi5 --with-homebox work/homebox/homebox-arm64
#
# Takes a HomeBox git checkout and builds whatever is checked out there.
# HomeBox publishes no 32-bit ARM download, but its Dockerfile has the settings
# for one: no cgo, and the `nodynamic` tag. Needs Go, Node and corepack.
set -euo pipefail

IMAGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
die() { echo "error: $*" >&2; exit 1; }

ARCH=armv7
if [ "${1:-}" = "--arch" ]; then ARCH="${2:-}"; shift 2 || die "--arch needs armv7 or arm64"; fi
case "$ARCH" in
  armv7) GO_ARCH=( GOARCH=arm GOARM=7 ) ;;
  arm64) GO_ARCH=( GOARCH=arm64 ) ;;
  *) die "unknown architecture: $ARCH (armv7 or arm64)" ;;
esac

[ $# -eq 1 ] || { sed -n '2,/^set /p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 2; }
SRC="$(cd "$1" && pwd)" || die "no such directory: $1"
[ -f "$SRC/backend/go.mod" ] && [ -f "$SRC/frontend/package.json" ] || die "$SRC is not a HomeBox checkout"
[ -z "$(git -C "$SRC" status --porcelain --untracked-files=no)" ] \
  || die "$SRC has uncommitted changes; commit them, so the build can be traced to a commit"

OUT="$IMAGE_DIR/work/homebox"
mkdir -p "$OUT"
VERSION="$(git -C "$SRC" describe --tags --abbrev=0)"
COMMIT="$(git -C "$SRC" rev-parse HEAD)"

echo "==> building the HomeBox frontend"
( cd "$SRC/frontend"
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
  corepack pnpm install --frozen-lockfile
  corepack pnpm run build )

# The backend embeds the frontend from here. Everything but .gitkeep is ignored
# by git, so clearing it first leaves no files from an earlier version behind.
STATIC="$SRC/backend/app/api/static/public"
find "$STATIC" -mindepth 1 ! -name .gitkeep -delete
cp -R "$SRC/frontend/.output/public/." "$STATIC/"

echo "==> cross-compiling HomeBox $VERSION (${COMMIT:0:7}) for $ARCH"
( cd "$SRC/backend"
  env CGO_ENABLED=0 GOOS=linux "${GO_ARCH[@]}" go build -tags nodynamic -trimpath \
    -ldflags "-s -w -X main.version=$VERSION -X main.commit=$COMMIT -X main.buildTime=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    -o "$OUT/homebox-$ARCH" ./app/api )

printf 'version=%s\ncommit=%s\n' "$VERSION" "$COMMIT" > "$OUT/homebox-$ARCH.txt"
ls -lh "$OUT/homebox-$ARCH"
