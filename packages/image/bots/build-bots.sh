#!/usr/bin/env bash
# build-bots.sh — package the Telegram bots for a 64-bit Raspberry Pi.
#
#   ./bots/build-bots.sh                                # → work/bots/bots-arm64.tar
#   ./build.sh --target pi5 --with-bots work/bots/bots-arm64.tar
#
# With the HomeBox bot too, from a clone of the (private) homebox-mcp repo:
#   ./bots/build-bots.sh --homebox-mcp ~/src/homebox-mcp
#
# Holds Hermes (the bot program, with its own Python), Node, and the Pantry MCP
# server from this checkout. No tokens or keys: the owner enters those on the Pi
# with `sudo pantry-bot-setup`. Needs Docker, and `npm install` in this checkout.
set -euo pipefail

BOTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$BOTS_DIR/../../.." && pwd)"
OUT="$BOTS_DIR/../work/bots"

HOMEBOX_MCP=""
case "${1:-}" in
  "") ;;
  --homebox-mcp) HOMEBOX_MCP="${2:?--homebox-mcp needs the path of a homebox-mcp clone}" ;;
  *) echo "unknown option: $1" >&2; exit 1 ;;
esac

# Tested together. The commit is checked, because a tag can be moved.
HERMES_TAG="v1.1.1"
HERMES_COMMIT="4f19896848cf7d09d934ec99c12f1c2e6c7de6ec"
UV_VERSION="0.13.5"
PYTHON_VERSION="3.14.9"
HOMEBOX_MCP_COMMIT="fe92020f263949d8b0db036b7552f3ad6072ceeb"
SHARP_VERSION="$(node -p "require('$REPO_ROOT/package-lock.json').packages['node_modules/sharp'].version")"

rm -rf "$OUT/context"
mkdir -p "$OUT/context/homebox-mcp"
echo "==> bundling the Pantry MCP server"
# Gives bundled CommonJS packages the require() they expect.
BANNER="import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);"
( cd "$REPO_ROOT" && npx esbuild packages/mcp/src/index.ts --bundle --platform=node --target=node22 \
    --format=esm --external:sharp --log-level=warning --outfile="$OUT/context/pantry-mcp.mjs" \
    --banner:js="$BANNER" )

if [ -n "$HOMEBOX_MCP" ]; then
  echo "==> bundling the HomeBox MCP server (${HOMEBOX_MCP_COMMIT:0:12})"
  # Exactly the pinned commit, whatever the clone has checked out or edited.
  SRC="$OUT/homebox-mcp-src"
  rm -rf "$SRC"; mkdir -p "$SRC"
  git -C "$HOMEBOX_MCP" archive "$HOMEBOX_MCP_COMMIT" | tar -x -C "$SRC"
  ( cd "$SRC" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error && npx tsc --noEmit )
  ( cd "$REPO_ROOT" && npx esbuild "$SRC/src/index.ts" --bundle --platform=node --target=node22 \
      --format=esm --log-level=warning --outfile="$OUT/context/homebox-mcp/homebox-mcp.mjs" \
      --banner:js="$BANNER" )
fi

echo "==> building Hermes $HERMES_TAG and Node for arm64"
docker build --platform linux/arm64 -f "$BOTS_DIR/Dockerfile" \
  --build-arg HERMES_TAG="$HERMES_TAG" --build-arg HERMES_COMMIT="$HERMES_COMMIT" \
  --build-arg UV_VERSION="$UV_VERSION" --build-arg PYTHON_VERSION="$PYTHON_VERSION" \
  --build-arg SHARP_VERSION="$SHARP_VERSION" \
  --output "type=tar,dest=$OUT/bots-arm64.tar" "$OUT/context"
ls -lh "$OUT/bots-arm64.tar"
