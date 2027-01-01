# @pantry-host/server — Rust GraphQL backend + embedded SPA

IoT-targeted Rust rewrite of `packages/app/graphql-server.ts`. Drop-in
replacement for the GraphQL endpoint that the React app, web PWA, and MCP
server talk to — *plus* the side endpoints that live on the same port
*plus* the React frontend itself, baked into the binary:

- `POST /upload` — multipart image upload + UUID rename + background
  variant pipeline (3 widths × {JPEG q80, grayscale JPEG q80},
  16:9 center-crop, GIFs preserved as-is). Variant generation runs on
  a tokio blocking thread behind a semaphore so two concurrent uploads
  can't OOM a 1 GB Pi 3. Configure with `UPLOADS_DIR` and
  `IMAGE_CONCURRENCY` (default 1).
- `POST /fetch-recipe` — three-tier scraper: JSON-LD → schema.org
  microdata → heuristic HTML. Includes cookware substring detection
  against the cookware table.
- `generateRecipes` GraphQL mutation (experimental: from-scratch ideas,
  not tested recipes) — direct HTTP call to the Anthropic Messages API
  (no SDK). Requires `AI_API_KEY` or `ANTHROPIC_API_KEY`.
- `GET /` (and any other GET that isn't an API path) — serves the Rex-built
  React app as a pure-client SPA. Per-page JS chunks live under
  `/_rex/static/`, uploaded images at `/uploads/`, and the HTML shell is
  generated per request from Rex's build manifest. See **Embedded
  frontend** below.

## Stack

- **axum 0.8** — HTTP framework (Tokio, hyper)
- **async-graphql 7** — GraphQL schema and execution
- **rusqlite 0.31 + r2d2** — SQLite via the bundled C library; small pool
- **tokio** — async runtime, signal handling

Release binary ships at ~14 MB stripped, web app included (`opt-level = "z"`, LTO, panic=abort).
Targets Pi 3-class devices comfortably.

## Run it

```bash
# from packages/server/
SQLITE_DB_PATH=../app/pantry.db cargo run

# or release mode:
cargo build --release
SQLITE_DB_PATH=../app/pantry.db ./target/release/pantry-server
```

The repo-root convenience scripts:

```bash
npm run dev:graphql-rs       # cargo run from packages/server
npm run build:graphql-rs     # cargo build --release
npm run sync-frontend        # rebuild + mirror packages/app -> static/
npm run build:pi             # cross-compile + Pi image for armv6/v7/arm64
                             # (re-syncs the frontend by default)
```

Or use the `graphql-server-rs` launch config in `.claude/launch.json`.

## Embedded frontend

The release binary contains the Rex-built React app baked in, so the Pi
just runs `pantry-server` and gets the full UI on `http://<host>:4001/`.

What's bundled:

| URL prefix          | Source                                          | Embedded? |
|---------------------|-------------------------------------------------|-----------|
| `GET /`             | HTML shell generated per request from manifest  | yes       |
| `GET /<any-page>`   | Same shell, but with the page bundle that matches the URL pattern (`/recipes/:slug`, `/at/*path`, …) | yes |
| `/_rex/static/<f>`  | `packages/app/.rex/build/client/<f>` (JS + CSS) | yes       |
| `/favicon.ico`, `/manifest.json`, `/sw.js`, `/icon-*.png`, `/pear.png` | `packages/app/public/<f>` | yes |
| `/uploads/<f>`      | `$UPLOADS_DIR/<f>` (user-uploaded images)       | no — disk |

The frontend lives in `packages/server/static/` (gitignored build output);
`rust-embed` picks it up at compile time. A `build.rs` `create_dir_all`s the
embed dirs (so a fresh checkout — or an installer-ui `vite build`, which
empties `static/installer/` first — still compiles) and walks them to emit
`cargo:rerun-if-changed` for every file, so editing the SPA invalidates the
Rust binary cache.

### Rebuilding the frontend

```bash
npm run sync-frontend -- --build         # rex build then mirror -> static/
cargo build --release -p pantry-server   # bake the new SPA into the binary
```

`npm run build:pi` runs the same `--build` mirror step once up front before
the per-target cross-compiles, so an Pi release picks up the latest SPA
automatically. Pass `--skip-frontend` to reuse what's already in `static/`
(handy when iterating on Rust-only changes).

### How the SPA boots

The server reads `static/client/manifest.json` (produced by `rex build`),
matches the request URL against the `pages` table (Rex's `:param` and
`*splat` patterns), and emits an HTML shell that loads:

1. `_app-<hash>.js` — sets `window.__REX_APP__`
2. `<page>-<hash>.js` — sets `window.__REX_PAGES[path]` and calls
   `hydrateRoot(#__rex, …)`

Module scripts execute in source order, so `_app` runs before the page
bundle and `__REX_APP__` is defined by the time hydration starts. There's
no server-side render — the binary has no JS runtime, so the
`<div id="__rex">` ships empty and the page bundle paints client-side.

What the shell *can* carry without a JS runtime is data computed natively:

- **OG metadata** for detail pages (`/recipes/:slug`, `/menus/:slug`, and
  their `/kitchens/:kitchen/…` forms) — looked up from SQLite per request.
- **Initial page props** in `<script id="__REX_DATA__">` for every route in
  the shared page-data table, `packages/shared/src/page-data.json`
  (`include_str!`'d): home, recipes, menus, cookware, pantry and grocery
  list, list and detail, home and kitchen-scoped. For the Rex page pattern
  the manifest matched, the server runs that row's GraphQL query in-process
  and emits `{"initialData": <data>}`, the same props the Rex
  `getServerSideProps` (`packages/app/lib/pageData.ts`) produces, so pages
  render on first paint instead of waiting on a round trip. Routes not in
  the table, unknown URLs, and GraphQL errors ship `{}`.

To seed another route: add its query and a row (keyed by the Rex page
pattern) to `page-data.json`, give the page a `getServerSideProps` that
calls `getPageData('<pattern>', ctx)`, and read `initialData` in the
component. No Rust change; `tests/integration/frontend.test.ts` checks that
every row has a matching page and that the shell matches the client query.

Browsers that can't run the bundles get a second copy. `npm run build` in
`packages/app` writes an esbuild-lowered copy of every client bundle to
`.rex/build/client/legacy/` (`packages/app/scripts/build-legacy.ts`, for the
Kindle's Silk browser), and `sync-frontend.sh` embeds it with the rest. The
shell inlines the shared `legacy-boot` script
(`packages/shared/src/legacy-boot.json`): at `DOMContentLoaded`, if neither
module script ran (`__REX_APP__` / `__REX_ROOT__` unset), it loads the same
two entries from `/_rex/static/legacy/`, and they render `#__rex` from
`__REX_DATA__`. Current browsers never request those files. Without this, a
browser whose bundles fail sees an empty page here, since the shell has no
server-rendered HTML to fall back on.

### `/api/*` parity

The Node `packages/app` shipped 10 Next.js-style API routes under
`/api/*`. All ten are now served by the Rust binary on the same paths
so the static SPA's `fetch('/api/...')` calls work unmodified:

| Route                  | Rust handler                            | Notes |
|------------------------|-----------------------------------------|-------|
| `POST /api/graphql`    | `graphql_handler` (alias of `/graphql`) | |
| `POST /api/upload`     | `routes::upload::handle` (alias)        | |
| `POST /api/fetch-recipe` | `routes::fetch_recipe::handle` (alias)| |
| `GET /api/settings-read` | `routes::settings::settings_read`     | Owner-gated; secrets masked unless `?reveal=KEY` |
| `POST /api/settings-write` | `routes::settings::settings_write`  | JSON or form-encoded; persists to `config.overrides_path` |
| `GET /api/recipe-api-key` | `routes::settings::recipe_api_key`   | Owner-gated reveal of `RECIPE_API_KEY` |
| `GET /api/plu`         | `routes::plu::handle`                   | IFPS dataset embedded via `include_str!`; same shape as `feed.pantryhost.app/api/plu` |
| `GET /api/lookup-barcode` | `routes::lookup_barcode::handle`     | Open Food Facts proxy with allowlisted `ProductMeta` |
| `GET /api/recipe-ics`  | `routes::recipe_ics::handle`            | Reads recipe + ingredients + cookware from SQLite, emits RFC 5545 calendar |
| `GET /api/wikibooks`   | `routes::wikibooks::handle`             | On first call, downloads ~3,900-entry HF dataset to `config.cache_dir`; subsequent requests serve from in-memory + disk cache |

"Owner" = request whose `Host` header is loopback (`localhost`,
`127.0.0.1`, `::1`) **or** whose `X-Forwarded-Proto` is `https` (covers
Tailscale-cert and mkcert setups). LAN guests on plain HTTP see masked
secrets on settings-read and a 403 on settings-write. Same threat model
as the Node version; spoofable `Host` isn't worse than what shipped
before, but a hardened deployment would want a real reverse-proxy auth
layer.

### New env vars (introduced by the port)

| Env var | Default | Notes |
|---|---|---|
| `OVERRIDES_PATH` | `<dirname(SQLITE_DB_PATH)>/.settings-overrides.json` | Settings-page edits persist here, layered on top of `process.env` at read time. |
| `RECIPE_API_KEY` | unset | Read by `/api/recipe-api-key` and surfaced in `/api/settings-read`. Owner-only. |
| `CACHE_DIR` | `<dirname(SQLITE_DB_PATH)>/.cache` | Disk-cache location for the Wikibooks dataset. |

## Pi cross-builds (`scripts/build-pi.sh`)

Cross-compiles a release binary for one or more Pi targets and bakes it into
a Pi-flavored Docker image. Each image is then started under QEMU emulation
to verify the binary boots before the script exits non-zero on failure.

> **On the verify base image:** there is no Docker Official Image for
> Raspberry Pi. The defaults are the closest userland we can pull anonymously
> for each Pi class:
>
> | Target       | Base image                               | Why                                                                                      |
> |--------------|------------------------------------------|------------------------------------------------------------------------------------------|
> | armv6        | `balenalib/rpi-raspbian:bookworm`        | Single-arch armv6+VFPv2 userland for Pi 1 / Zero. Deprecated upstream by Balena but still pulls; no actively-maintained alternative carries armv6 (Debian dropped it, dtcooper/raspberrypi-os only ships arm/v7 + arm64) |
> | armv7, arm64 | `debian:bookworm-slim`                   | Officially maintained by Debian, multi-arch, what Raspberry Pi OS is built on            |
>
> Override per-target with `--build-arg BASE_IMAGE=…` if you have something
> else (a custom Pi-flavored image, a private mirror, etc.).

```bash
./scripts/build-pi.sh                       # all three targets, build + verify
./scripts/build-pi.sh armv7                 # just armv7 (Pi 2/3 32-bit)
./scripts/build-pi.sh --no-verify all       # skip the docker run-through
./scripts/build-pi.sh --no-image arm64      # only emit the bare ELF
./scripts/build-pi.sh --integration armv7   # also run integration suite against image
```

### Integration tests against the built image

`--integration` re-runs `npm run test:integration` against each built image
instead of the locally-spawned native binary. The harness honors two env vars
(`INTEGRATION_SERVER_IMAGE`, `INTEGRATION_SERVER_PLATFORM`) and switches into
docker mode: it `docker run`s the image with bind-mounts for the SQLite path
and the uploads dir, points `ANTHROPIC_BASE_URL` at `host.docker.internal`
(the in-process mock server), and tears down the container on exit. The test
suite is byte-for-byte the same as native mode.

Foreign-arch images run under QEMU and are slow — expect armv7/arm64 to take
2–5× the native runtime on amd64 hosts, armv6 closer to 10×. Run a single
target while iterating:

```bash
./scripts/build-pi.sh --integration arm64
```

You can also invoke the harness directly without going through `build-pi.sh`:

```bash
INTEGRATION_SERVER_IMAGE=pantry-server:pi-arm64 \
INTEGRATION_SERVER_PLATFORM=linux/arm64 \
  npm run test:integration
```

| Target | Rust triple                        | Docker platform | Pi models       |
|--------|------------------------------------|-----------------|-----------------|
| armv6  | `arm-unknown-linux-gnueabihf`      | `linux/arm/v6`  | 1, Zero, Zero W |
| armv7  | `armv7-unknown-linux-gnueabihf`    | `linux/arm/v7`  | 2, 3 (32-bit)   |
| arm64  | `aarch64-unknown-linux-gnu`        | `linux/arm64`   | 3, 4, 5 (64-bit)|

Prerequisites: Docker, plus `cargo install cross --git https://github.com/cross-rs/cross`
(the install method recommended by cross-rs upstream). `packages/server/Cross.toml`
pins each target to `ghcr.io/cross-rs/<target>:0.2.5` for reproducibility —
both `:0.2.5` and `:main` are publicly pullable.

On a non-arm host the script registers `tonistiigi/binfmt` once so QEMU can
exec the foreign-arch binaries during verification.

#### Troubleshooting `Error response from daemon: error from registry: denied`

The cross-rs toolchain images on GHCR are public and pullable without
authentication. A `denied` error from the registry almost always means your
docker daemon is *sending* stale GHCR credentials and the server is rejecting
the auth attempt — even though anonymous would succeed:

```bash
docker logout ghcr.io                                                  # drop any stale token
docker pull ghcr.io/cross-rs/arm-unknown-linux-gnueabihf:0.2.5         # surfaces the real error
```

If `docker logout` doesn't help, check `~/.docker/config.json` for a leftover
`"ghcr.io"` entry under `auths` and remove it. On Docker Desktop with a
credentials helper (`credsStore`), you may also need to run
`docker-credential-<helper> erase` for `ghcr.io` or open Docker Desktop's
keychain UI and clear it there.

If your network requires authenticated pulls (corporate proxy, GHCR
anonymous-pull rate limit, or you'd just rather always be logged in), use a
GitHub personal access token. The token needs `read:packages` scope — nothing
else for pulling images.

1. Create a fine-grained or classic PAT at
   <https://github.com/settings/tokens> with at least `read:packages`.
2. Log docker in to GHCR, passing the token via stdin so it doesn't end up in
   your shell history:

   ```bash
   echo "$GHCR_PAT" | docker login ghcr.io -u <your-github-username> --password-stdin
   ```

3. Retry the build. Cross's `docker pull` now goes out authenticated and the
   `denied` response goes away.

You can stash the token in a gitignored env file (`.env.build` is already
gitignored — it's a fine place) and source it before running the script:

```bash
# packages/server/scripts/.env.build
GHCR_PAT=ghp_xxxxxxxxxxxxxxxxxxxx
GHCR_USER=austin-liminal
```

…then in a wrapper or before `npm run build:pi`:

```bash
set -a; source packages/server/scripts/.env.build; set +a
echo "$GHCR_PAT" | docker login ghcr.io -u "$GHCR_USER" --password-stdin
npm run build:pi
```

The token never lands in `~/.docker/config.json` in plaintext on macOS/Windows
— it's stored in the OS keychain via `credsStore`. On Linux without a
credential helper it *is* written to that file; `chmod 600` it.

Artifacts land in `packages/server/dist/pi/pantry-server-{armv6,armv7,arm64}`
and images are tagged `pantry-server:pi-{armv6,armv7,arm64}`.

## Signed releases

A Pantry Host Pi given away as a gift runs in someone else's home, on their
network, holding their photos. Whatever can replace `pantry-server` there picks
what runs as the service user and, through the privileged helper, what runs as
root. So the update channel is signed end to end, and nothing installs a binary
it cannot trace back to one key.

Two scripts and one module:

| Where | What |
|---|---|
| `scripts/release-keygen.sh` | Generates the signing key. Run once, ever. |
| `scripts/release-pi.sh` | Builds, hashes and signs release assets. Publishes nothing. |
| `src/release.rs` | Verifies an asset. Compiled into every binary. |
| `release-signing-key.pub` | The public half, committed and embedded at build time. |

### The key

The secret half lives at `~/.pantry-host/release-signing-key.key` — deliberately
outside this repository, so it cannot be committed — protected by a passphrase,
and **never** copied into an image or given to CI. A signing key reachable by
anyone who can push a workflow is not a signing key, which is also why releases
are signed on a trusted machine rather than by a build runner.

```bash
./scripts/release-keygen.sh      # asks for a passphrase; refuses to overwrite
git add release-signing-key.pub
```

Back the secret key up the moment it exists. Every Pi already in the field
trusts this key *and no other*, because the public half is baked into the binary
it is running. Losing it means no further update reaches those Pis without
re-flashing their cards by hand; replacing it means the same. There is no
revocation list and no second key — that is the cost of a trust anchor small
enough to audit, and it is worth knowing before rather than after.

Ed25519, not minisign 2's post-quantum SLH-DSA default: 64-byte signatures
rather than ~7 KB, cheap to verify on an ARMv6 Pi Zero, and verifiable by every
minisign in circulation — which matters, because the point is that a recipient
can check a download without our tooling.

### Cutting assets

```bash
./scripts/release-pi.sh                       # armv6
./scripts/release-pi.sh --targets armv6,arm64
./scripts/release-pi.sh --no-build            # sign what's in dist/pi already
```

Output lands in `dist/release/v<version>/`: each binary, its `.minisig`, a
`SHA256SUMS` with its own signature, and a copy of the public key. The script
refuses to run before a key exists, refuses when `Cargo.toml` and
`package.json` disagree on the version, warns when the tree is dirty (so
`commit=` would be a fiction), and checks the age of each binary it is about to
sign — `build:pi` can exit 0 having left a stale artifact behind, and a stale
binary that gets signed is a signed lie.

It also refuses to sign a binary that does not **embed the key about to sign
it**. `src/release.rs` bakes `release-signing-key.pub` in at compile time, so a
binary built before the key existed — or against a different one — ships unable
to verify any update at all. Nothing downstream catches that: such a binary
installs and runs perfectly, and only fails the first time an update arrives, on
a Pi in someone else's house. The check is a literal search for the public key's
base64 line in the binary, and it runs before minisign asks for a passphrase.

It then checks its own work three ways: `minisign -V`, then the verifier **this
tree builds**, which uses the public key that will be embedded in the binaries
about to ship. That last one is the valuable one. It catches signing with the
wrong key, and forgetting to commit a regenerated public key — either of which
produces updates that no Pi will ever accept.

**The script never tags and never creates a release.** `--upload <tag>` attaches
assets to a release that already exists and fails if it does not; cutting a
release is a decision, not a build step.

### What the signature says

Minisign's *trusted comment* is covered by the signature, so it is the only
metadata worth believing. `release-pi.sh` writes:

```
artifact=pantry-server version=0.10.2 target=armv6 commit=380b0c7 built=…Z sha256=…
```

`artifact`, `version` and `target` are required; the rest is metadata, so adding
a field later cannot invalidate assets already in the wild. This is what lets a
Pi refuse an old release replayed at it — `ReleaseInfo::is_newer_than` compares
the version the *publisher signed*, not a file name or a GitHub API response,
both of which an attacker controls. A valid signature stays valid forever, so
"signed by us" is never on its own a reason to install something.

### Verifying

Three ways, strongest last:

```bash
# 1. By hand, with no Pantry Host tooling at all.
minisign -V -p release-signing-key.pub -m pantry-server-armv6

# 2. Against the published checksums.
shasum -a 256 -c SHA256SUMS

# 3. Through the same code a Pi runs, against the key embedded in this binary.
pantry-server --verify-release pantry-server-armv6 pantry-server-armv6.minisig armv6
```

The third form is the contract, not just the cryptography: it refuses a legacy
(non-prehashed) signature, a signed artifact that is not the server, a build for
another target. It also says whether the asset is newer than the running version,
but that alone doesn't fail it: refusing to go backwards is the updater's job
(below). Give it no target argument to inspect an asset rather than clear it for
installation. It exits non-zero on any rejection and distinguishes wrong bytes,
wrong key and wrong format, because those need completely different fixes.

### Who verifies, and where this stops

Verification belongs to whoever is about to **install**, never to whoever
downloaded. On the Pi image the unprivileged server fetches an asset into its own
directory and root verifies it again, against the key compiled into the version
already installed. A server that has been taken over can stage whatever bytes it
likes and gain nothing by it. Moving that check to the caller's side would hand
such an attacker root. See the next section, and the threat model at the top of
`src/privileged.rs`, which is the same one.

## Automatic updates (Pi image)

Off until the owner finishes the setup wizard, whose last step has it ticked unless
they turned it off before. It can be changed under Settings → Software updates. When
on, once a day (first 5 to 35 minutes after boot) the server asks GitHub for the
latest release's signature file. If that claims a newer version, it downloads the
binary and asks root to install it. "Check for updates" does the same on request.
Nothing contacts GitHub otherwise.

| Where | What |
|---|---|
| `src/update.rs` | Unprivileged half, in the server: check, download, ask. |
| `src/routes/update.rs` | `/api/version`, `/api/update/{status,auto,check,install}`. |
| `src/privileged.rs` | `InstallUpdate` starts the unit below. It takes no details from the server. |
| `src/update_apply.rs` | Root half: verify, back up, swap, undo. |
| `scripts/pantry-update.service` | Runs the root half. Can write to two directories; can reach only this device. |
| `scripts/pantry-update-recover.service` | At boot, if the power went out partway: finish or undo. Runs the *old* binary. |
| `scripts/pantry-update.conf` | Drop-in that tells the server this device can update itself. |

Root refuses, before stopping anything, whatever isn't signed by our key, isn't for
this device, isn't strictly newer, doesn't run, or reports another version than it
was signed as. Then it stops the server, copies the database, renames the new
binary into place and waits up to three minutes for it to answer with the right
version. If it doesn't, the database and the old binary go back, and that version
isn't tried again automatically. `/var/lib/pantry-update/last.json` says how it
went; the settings page shows it, and `journalctl -u pantry-update` has the rest.

Things to know:

- **Only the binary is updated** (the frontend is inside it). A release that needs a
  changed systemd unit won't get it this way; use `update-pi-by-hand.sh` or a new
  image, and keep the new binary working with the old units.
- **A release needs an asset for every device in use.** With no
  `pantry-server-armv6.minisig` on the latest release, a Pi Zero sees nothing new.
- **Rolling back also undoes recipes added while the new version was failing**, three
  minutes at most.
- **`PANTRY_UPDATE_URL`** points the server at another place to look, for trying
  assets out before a release. The signature rules don't change.

### Cards made before the updater

They need it installed once, over SSH, from a directory `release-pi.sh` made:

```bash
./scripts/update-pi-by-hand.sh pi@pantry.local dist/release/v0.10.2
```

It checks the signature on this machine, then backs up, installs and rolls back like
the updater does, and adds the units. It works on images that keep the server in
`/usr/local/lib/pantry-host`, and stops before changing anything on older ones.

## Configuration

| Env var | Default | Notes |
|---|---|---|
| `SQLITE_DB_PATH` | `./pantry.db` | Same file the Node server uses |
| `GRAPHQL_PORT` | `4001` | Same port — frontend `lib/gql.ts` works unchanged |
| `RUST_LOG` | `info` | `tracing-subscriber` filter (e.g. `debug`, `pantry_server=debug`) |
| `UPLOADS_DIR` | `../app/public/uploads` | Where `/upload` writes originals + variants |
| `IMAGE_PROCESSING` / `ENABLE_IMAGE_PROCESSING` | `true` | Set to `false`/`0` to skip variant generation (saves disk on Pi) |
| `IMAGE_CONCURRENCY` | `1` | Concurrent variant pipelines. Bump on amd64 hosts with more RAM |
| `AI_API_KEY` (or `ANTHROPIC_API_KEY`) | unset | Required for the experimental `generateRecipes` mutation; otherwise it errors with a clear message |
| `OVERRIDES_PATH` | `<dirname(SQLITE_DB_PATH)>/.settings-overrides.json` | Where /api/settings-write persists overrides |
| `RECIPE_API_KEY` | unset | Surfaced by /api/recipe-api-key when the caller is an owner |
| `CACHE_DIR` | `<dirname(SQLITE_DB_PATH)>/.cache` | Disk cache for the Wikibooks dataset download |

## Schema source of truth

The SQLite DDL lives in `packages/shared/src/sql/schema.sql` and is included
at compile time via `include_str!`. The TS-facing module
`packages/shared/src/sql/schema.ts` ships the same SQL embedded as a string
for the Node and browser SQLite consumers. **Both files must be kept in
sync**; they're side-by-side specifically so changes show up in the same diff.

## Why GraphQL still (and not REST)

Three downstream clients already speak GraphQL — `packages/app/lib/gql.ts`,
`packages/web/lib/gql.ts`, and `packages/mcp/src/graphql-client.ts`. Switching
to REST would force a rewrite across all of them with no measured win on a
2026-era Pi 3 (async-graphql's overhead is dwarfed by SQLite I/O). The REST
option stays on the table; revisit if profiling shows it matters.

## File layout

```
release-signing-key.pub   # public half of the release signing key, embedded
                          # by src/release.rs at compile time (committed;
                          # the secret half never lives in this repo)
build.rs                  # emits cargo:rerun-if-changed for everything
                          # under static/ so rust-embed picks up SPA
                          # edits without manual cache invalidation.
src/
├── main.rs               # axum server, AppState, graceful shutdown,
│                         # /uploads/* file serving
├── frontend.rs           # rust-embed + per-request HTML shell generator
├── config.rs             # ServerConfig (uploads dir, AI key, image semaphore,
│                         # overrides path, cache dir, recipe-api key)
├── db.rs                 # rusqlite pool, schema apply, ID + timestamp helpers
├── error.rs              # AppError stub for future contextual errors
├── models.rs             # rusqlite Row → struct conversions per table
├── image.rs              # sync variant pipeline + friendly-slug copy
├── scrape.rs             # JSON-LD + microdata + heuristic extractors
├── ingredient_parse.rs   # qty + unit parser (mirrors parseIngredientLine)
├── iso_duration.rs       # PT30M → 30 minutes
├── anthropic.rs          # Messages API client + prompt builder
├── privileged.rs         # root helper for WiFi, Tailscale + updates on the Pi image
├── update.rs             # finds + downloads a newer release (unprivileged)
├── update_apply.rs       # installs it, or puts the old one back (root)
├── release.rs            # verifies a signed release before it may replace a
│                         # running binary; --verify-release CLI
├── routes/
│   ├── upload.rs         # POST /upload — multipart + variant kickoff
│   ├── fetch_recipe.rs   # POST /fetch-recipe — fetch + extract + cookware
│   ├── settings.rs       # /api/settings-read, /api/settings-write,
│   │                     # /api/recipe-api-key (shared auth helper)
│   ├── plu.rs            # /api/plu — IFPS lookup (embedded JSON)
│   ├── lookup_barcode.rs # /api/lookup-barcode — Open Food Facts proxy
│   │                     # + ProductMeta allowlist
│   ├── recipe_ics.rs     # /api/recipe-ics — RFC 5545 calendar export
│   └── wikibooks.rs      # /api/wikibooks — HF dataset proxy + cache
└── graphql/
    ├── mod.rs            # MergedObject roots
    ├── sql_helpers.rs    # kitchen lookup, slug uniqueness, sub-recipe linking
    ├── kitchen.rs        # Kitchen type + queries + mutations
    ├── ingredient.rs     # Ingredient type + queries + mutations
    ├── recipe.rs         # Recipe + RecipeIngredient + queries + mutations
    ├── cookware.rs       # Cookware type + queries + mutations
    └── menu.rs           # Menu + MenuRecipe + queries + mutations
static/                   # gitignored build output — dirs ensured by build.rs,
                          # populated by scripts/sync-frontend.sh, baked in at compile
├── client/               # rex build output (JS + CSS + manifest.json)
└── public/               # subset of packages/app/public (favicon, sw.js, …)
```
