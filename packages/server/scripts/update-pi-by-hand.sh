#!/usr/bin/env bash
# Install a signed release on a Pi you can log in to, and give it the updater.
#
#   ./scripts/update-pi-by-hand.sh pi@pantry.local dist/release/v0.10.2
#
# For cards made before the updater existed. Once one has it, it can look after
# itself (Settings -> Software updates). Asks for the Pi's password twice: once
# to log in, once for sudo.
#
# Only for images that keep the server in /usr/local/lib/pantry-host. On any
# other layout it stops before changing anything.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
die() { echo "error: $*" >&2; exit 1; }

[ $# -eq 2 ] || { sed -n '2,/^set /p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 2; }
HOST="$1"
RELEASE="$(cd "$2" && pwd)" || die "no such directory: $2"
BINARY="$RELEASE/pantry-server-armv6"
[ -f "$BINARY" ] && [ -f "$BINARY.minisig" ] || die "no signed armv6 build in $RELEASE"

# Checked here, with the key in this checkout: the version on the Pi may be too
# old to know how. The Pi then checks it got the same bytes.
command -v minisign >/dev/null || die "minisign is not installed (brew install minisign)"
minisign -V -q -p "$SERVER_DIR/release-signing-key.pub" -m "$BINARY" -x "$BINARY.minisig" \
  || die "the signature on $BINARY is not ours"
HASH="$(shasum -a 256 "$BINARY" | cut -d' ' -f1)"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp "$BINARY" "$STAGE/pantry-server"
cp "$SCRIPT_DIR"/pantry-update.service "$SCRIPT_DIR"/pantry-update-recover.service \
  "$SCRIPT_DIR"/pantry-update.conf "$SCRIPT_DIR"/pantry-helper@.service \
  "$SCRIPT_DIR"/on-pi-install.sh "$STAGE/"

echo "==> sending $(basename "$RELEASE") to $HOST"
# One login for both steps.
CONTROL=(-o ControlMaster=auto -o "ControlPath=$STAGE/ssh" -o ControlPersist=5m)
# Without the Mac-only extras, which Linux tar complains about.
COPYFILE_DISABLE=1 tar --no-xattrs -C "$STAGE" --exclude ssh -cf - . \
  | ssh "${CONTROL[@]}" "$HOST" 'rm -rf pantry-update && mkdir pantry-update && tar -xf - -C pantry-update'
echo "==> installing"
ssh -t "${CONTROL[@]}" "$HOST" "sudo sh pantry-update/on-pi-install.sh $HASH; code=\$?; rm -rf pantry-update; exit \$code"
