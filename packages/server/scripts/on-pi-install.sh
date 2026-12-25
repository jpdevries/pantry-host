#!/bin/sh
# The half of update-pi-by-hand.sh that runs on the Pi, as root.
# Backs up the server and its database, installs the new ones, and puts the old
# ones back if the server doesn't answer. Then installs the updater's units.
set -eu
WANT=$1
FROM=$(cd "$(dirname "$0")" && pwd)
LIB=/usr/local/lib/pantry-host
STATE=/var/lib/pantry-host
UNITS=/etc/systemd/system
BACKUP=/var/backups/pantry-host/$(date +%Y%m%d-%H%M%S)
TRIES=${TRIES:-90}
say() { echo "==> $*"; }
stop_early() { echo "error: $*. Nothing was changed." >&2; exit 1; }

healthy() {
  n=0
  while [ "$n" -lt "$TRIES" ]; do
    if curl -fs -m 5 -H 'content-type: application/json' -d '{"query":"{kitchens{slug}}"}' \
      http://127.0.0.1/graphql 2>/dev/null | grep -q '"kitchens":\['; then return 0; fi
    n=$((n + 1)); sleep 2
  done
  return 1
}

command -v curl >/dev/null || stop_early "curl is missing"
[ -f "$LIB/pantry-server" ] && [ -f "$STATE/pantry.db" ] \
  || stop_early "this Pi keeps Pantry Host somewhere else (an older image?)"
echo "$WANT  $FROM/pantry-server" | sha256sum -c --quiet - || stop_early "the file arrived damaged"
chmod 755 "$FROM/pantry-server"
VERSION=$("$FROM/pantry-server" --version) || stop_early "the new version doesn't run on this Pi"

armed=0
undo() {
  code=$?
  trap - EXIT
  [ "$armed" = 1 ] || exit "$code"
  say "FAILED. Putting the old version back"
  systemctl stop pantry-server || true
  # Only what this script changed; photos were never touched.
  rm -f "$STATE/pantry.db" "$STATE/pantry.db-wal" "$STATE/pantry.db-shm"
  cp -p "$BACKUP"/pantry.db* "$STATE/"
  cp -p "$BACKUP/pantry-server" "$LIB/pantry-server.incoming"
  mv -f "$LIB/pantry-server.incoming" "$LIB/pantry-server"
  systemctl start pantry-server || true
  if healthy; then say "the old version is running again"; else say "it is NOT answering. The backup is in $BACKUP"; fi
  exit 1
}
trap undo EXIT

say "backing up to $BACKUP"
install -d -m 700 "$BACKUP"
systemctl stop pantry-server
if ! { cp -p "$LIB/pantry-server" "$BACKUP/" && cp -p "$STATE"/pantry.db* "$BACKUP/"; }; then
  systemctl start pantry-server
  stop_early "the backup failed"
fi
armed=1

say "installing $VERSION"
install -o root -g root -m 755 "$FROM/pantry-server" "$LIB/pantry-server.incoming"
sync
mv -f "$LIB/pantry-server.incoming" "$LIB/pantry-server"
install -d -m 755 "$UNITS/pantry-server.service.d"
install -o root -g root -m 644 "$FROM/pantry-update.service" "$FROM/pantry-update-recover.service" \
  "$FROM/pantry-helper@.service" "$UNITS/"
install -o root -g root -m 644 "$FROM/pantry-update.conf" "$UNITS/pantry-server.service.d/"
systemctl daemon-reload
systemctl enable --quiet pantry-update-recover.service
systemctl start pantry-server
healthy || { journalctl -u pantry-server -n 20 --no-pager || true; exit 1; }
armed=0
say "$VERSION is running. The backup is in $BACKUP"
