#!/usr/bin/env bash
# Generate the Pantry Host release signing key. Run this ONCE, ever.
#
# The key this creates is what every Pantry Host Pi will trust to replace its
# own server binary. Whoever holds the secret half can run code as root in
# someone else's kitchen, so:
#
#   * it is generated here, on a trusted machine, and never leaves it;
#   * it is NEVER committed, never copied into an image, and never given to CI
#     — a signing key reachable by anyone who can push a workflow is not a
#     signing key;
#   * it is protected by a passphrase, which minisign will ask you for. You type
#     it; nothing else should ever know it.
#
# Losing it is not a small thing: Pis already in other people's homes trust this
# key and no other, so a lost key means no further updates reach them without
# re-flashing their cards by hand. Back up the secret key somewhere durable
# (a password manager, an encrypted volume) the moment it exists.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# Outside the repository on purpose: a secret key that is never under a git root
# cannot be committed by accident.
SECRET_KEY="${PANTRY_RELEASE_SECRET_KEY:-$HOME/.pantry-host/release-signing-key.key}"
PUBLIC_KEY="$SERVER_DIR/release-signing-key.pub"
NOT_GENERATED="NOT-YET-GENERATED"

command -v minisign >/dev/null 2>&1 || {
  echo "error: minisign is not installed." >&2
  echo "  brew install minisign" >&2
  exit 1
}

if [ -e "$SECRET_KEY" ]; then
  echo "error: a secret key already exists at $SECRET_KEY" >&2
  echo "  Refusing to overwrite it. Every Pi in the field trusts the matching" >&2
  echo "  public key; replacing it strands them. To roll the key deliberately," >&2
  echo "  move the old one aside by hand and re-flash or re-key every card." >&2
  exit 1
fi

if ! grep -q "$NOT_GENERATED" "$PUBLIC_KEY" 2>/dev/null; then
  echo "error: $PUBLIC_KEY already holds a real key, but $SECRET_KEY is missing." >&2
  echo "  That means the secret half is somewhere else (another machine, a" >&2
  echo "  backup) — find it rather than generating a second key, or no Pi built" >&2
  echo "  from this tree will accept what you sign." >&2
  exit 1
fi

mkdir -p "$(dirname "$SECRET_KEY")"
chmod 700 "$(dirname "$SECRET_KEY")"

echo "==> generating an Ed25519 release signing key"
echo "    secret -> $SECRET_KEY   (never commit, never copy into an image)"
echo "    public -> $PUBLIC_KEY   (committed, baked into every binary)"
echo
echo "    minisign will ask for a passphrase. Choose one you can retrieve in a"
echo "    year: you will need it for every release."
echo
# -E picks Ed25519. minisign 2.x defaults to post-quantum SLH-DSA, whose
# signatures are ~7 KB instead of 64 bytes and much slower to check on an ARMv6
# Pi Zero; Ed25519 is also the only algorithm every minisign in circulation can
# verify, which matters when the point is that a recipient can audit a download
# without our tooling. -f overwrites the committed placeholder public key.
minisign -G -f -E \
  -s "$SECRET_KEY" \
  -p "$PUBLIC_KEY"

chmod 600 "$SECRET_KEY"

echo
echo "==> done. Public key now committed-ready at:"
echo
sed 's/^/    /' "$PUBLIC_KEY"
echo
echo "Next:"
echo "  1. Back up $SECRET_KEY somewhere durable, now."
echo "  2. Commit the public key:"
echo "       git add packages/server/release-signing-key.pub"
echo "  3. Rebuild and re-flash any card that must trust it — a Pi only trusts"
echo "     the key that was baked into the binary it is running."
