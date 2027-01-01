# CLAUDE.md

Project context for AI agents working on this codebase.

> **Machine-specific context:** If a `CLAUDE.local.md` file exists in the repo root, read it for machine-specific setup notes (DB credentials, paths, local services, etc.). It is gitignored and varies per machine.

## What is this?

Pantry Host is a privacy-first kitchen companion for managing recipes, pantry ingredients, cookware, and grocery lists. It ships three ways: self-hosted with SQLite (Node 22+'s built-in `node:sqlite`), browser-native with `@sqlite.org/sqlite-wasm` (OPFS-backed), or as a static marketing page. All data stays on your hardware.

## Monorepo structure

> **Architecture diagrams:** see [docs/architecture.md](docs/architecture.md) — system overview, Rust-layer internals, MCP integration, and the shared-schema source of truth.

```
pantry-host/
├── packages/
│   ├── app/          # Self-hosted Rex app (SQLite, SSR)
│   ├── shared/       # Shared types, adapters, constants, theme, components
│   ├── marketing/    # Static landing page (Vite, Cloudflare Pages)
│   ├── web/          # Browser-native PWA (@sqlite.org/sqlite-wasm + OPFS, Vite)
│   ├── mcp/          # MCP server (Model Context Protocol for AI integrations)
│   ├── server/       # Rust GraphQL backend (IoT-targeted, axum + async-graphql + rusqlite)
│   └── installer-ui/ # First-boot setup wizard (Vite + React, served by packages/server)
├── package.json      # npm workspaces root
├── .env.local        # App env vars (SQLITE_DB_PATH, AI_PROVIDER, AI_API_KEY)
├── .claude/          # Launch configs, settings
└── CLAUDE.md
```

### npm workspaces

Root `package.json` has `"workspaces": ["packages/*"]`. Run workspace scripts via:
```bash
npm run dev                    # packages/app (Rex @ 3000)
npm run dev:graphql            # packages/app GraphQL (4001, Node + node:sqlite)
npm run dev:graphql-rs         # packages/server (Rust GraphQL @ 4001, drop-in replacement for dev:graphql)
npm run dev:marketing          # packages/marketing (Vite @ 5173)
npm run dev:web                # packages/web (Vite @ 5174)
npm run dev:mcp                # packages/mcp (MCP server, stdio)
```

Or use `.claude/launch.json` configs: `pantry-host`, `graphql-server`, `graphql-server-rs`, `marketing`, `web`, `mcp-server`.

## packages/app — Self-hosted (Rex + SQLite)

### Rex framework (not Next.js)

Uses **Rex** (`@limlabs/rex`), a custom React bundler built on rolldown. Mimics Next.js file-based routing but is NOT Next.js.

**Critical Rex behaviors:**
- Client bundles served from `/_rex/static/` and `/_rex/router.js`
- Stale `.rex/build` causes hydration failures. Fix: `rm -rf .rex/build` + restart
- No `<Link>` component — all `<a>` tags trigger full page loads
- Rex 0.19.2 has Tailwind v4 built into its Rust binary
- Rex's bundler doesn't follow Node module resolution up the tree. Requires React symlinks in `packages/app/node_modules/` (handled by `postinstall` script)

### Dual servers

| Server | Port | Purpose |
|--------|------|---------|
| Rex dev server | 3000 | Frontend SSR + static assets |
| GraphQL server | 4001 | API (graphql-yoga + Pothos) |
| MCP server | 5001 | AI agent integration (optional, HTTP mode) |

### Database

SQLite via **Node 22+'s built-in `node:sqlite`** module (no native install). Configure with `SQLITE_DB_PATH=./pantry.db` (default).

Schema is the shared module `@pantry-host/shared/sql/schema` (single source of truth used by both the app and the web PWA). It's idempotent (`CREATE TABLE IF NOT EXISTS …`) and auto-applied by `lib/db.ts` on first connection. Because `IF NOT EXISTS` never adds a column to an existing table, **a column added after its table first shipped also goes in `packages/shared/src/sql/migrations.json`**; each runtime applies the missing ones right after the schema, guarded by `pragma_table_info` (`lib/db.ts`, `web/lib/db.worker.ts`, `server/src/db.rs`). See gotcha #8.

Tables: `kitchens`, `ingredients`, `recipes`, `recipe_ingredients`, `recipe_cookware`, `cookware`, `menus`, `menu_recipes`.

Column conventions:
- IDs are TEXT (UUIDs supplied by JS via `crypto.randomUUID()`).
- Timestamps are TEXT ISO 8601 (`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')` default).
- Tag/alias/photo arrays are TEXT containing JSON (default `'[]'`); product_meta is JSON TEXT.
- Booleans are INTEGER 0/1; decimals are REAL.

### GraphQL schema

**`packages/app/lib/schema/index.ts` is the REAL schema.** The old dead files (`recipe.ts`, `ingredient.ts`, `cookware.ts`, `builder.ts`) have been deleted.

The `sql` wrapper in `lib/db.ts` is a thin tagged-template over `node:sqlite`:
```typescript
const [row] = await sql`SELECT * FROM recipes WHERE slug = ${slug}`;

// JS arrays expand to (?, ?, ?) for IN / VALUES lists:
sql`SELECT * FROM recipes WHERE id IN (${ids})`;

// JSON columns: caller stringifies explicitly.
sql`INSERT INTO ingredients (..., tags) VALUES (..., ${JSON.stringify(tags ?? [])})`;
```

A `bulkInsert(table, rows, cols)` helper is exported for the rare true bulk path (only `addIngredients` today).

### File structure

```
packages/app/
├── pages/               # Rex file-based routes
│   ├── _app.tsx         # App shell (Nav, OfflineBanner, SW, theme)
│   ├── _document.tsx    # SSR template (DEFAULT_THEME meta tag)
│   ├── index.tsx        # Dashboard
│   ├── list.tsx         # Grocery list
│   ├── ingredients.tsx  # Pantry
│   ├── ingredients/review.tsx  # Pantry Review (bulk reconcile; client-fetched, owner actions)
│   ├── cookware.tsx     # Cookware
│   ├── recipes/         # Recipe CRUD + import
│   ├── menus/           # Menu CRUD
│   ├── at/[...path].tsx # AT Protocol detail (recipe or collection)
│   └── kitchens/        # Multi-kitchen variants
├── components/          # React components
├── lib/
│   ├── gql.ts           # GraphQL HTTP client (POST to port 4001)
│   ├── db.ts            # Postgres connection (lazy-init proxy)
│   ├── schema/index.ts  # Pothos GraphQL schema
│   ├── cache.ts         # → @pantry-host/shared/cache
│   ├── claude.ts        # Anthropic SDK (AI recipes)
│   ├── apiStatus.ts     # API reachability polling
│   └── offlineQueue.ts  # Offline mutation queue
├── graphql-server.ts    # Standalone GraphQL server
├── schema.sql           # Database DDL
└── public/sw.js         # Service Worker
```

## packages/shared — Shared code

Exports used by all packages:

| Export | Description |
|--------|-------------|
| `@pantry-host/shared/constants` | Categories, units, common ingredients |
| `@pantry-host/shared/theme` | Theme management (system/light/dark, palettes, high contrast) |
| `@pantry-host/shared/cache` | localStorage cacheGet/cacheSet |
| `@pantry-host/shared/dailyQuote` | Seasonal daily quotes |
| `@pantry-host/shared/types` | TypeScript interfaces (Kitchen, Recipe, etc.) |
| `@pantry-host/shared/components/Footer` | Footer with conversions + theme controls |
| `@pantry-host/shared/components/AtRecipeDetail` | Detail view + import CTA for `exchange.recipe.recipe` AT URIs |
| `@pantry-host/shared/components/AtMenuDetail` | Detail view + import CTA for `exchange.recipe.collection` AT URIs |
| `@pantry-host/shared/components/PixabayImage` | Borrowed photo for recipe cards. Pass `inCard` to suppress grid tab-stop bloat (attribution anchors get `tabindex=-1`, overlay gets `aria-hidden`). Pixabay's image links expire within about a day, so a remembered photo whose link fails is looked up again, and neither service worker keeps Pixabay's search answers. Lookups (`shared/pixabay`) run six at a time and pause a minute at the 100-a-minute limit; only a real "no match" is remembered, for a week. In the app, get the key and the on/off setting from `usePixabaySettings()` (`packages/app/lib/pixabaySettings.ts`): `/api/settings-read` masks the key, and `?reveal=` answers with `{ key, value }`, not `values` |
| `@pantry-host/shared/bluesky` | Read-only AT Protocol client (`fetchBlueskyRecipe`, `fetchBlueskyCollection`, `listBlueskyRecipes`, etc.) |
| `@pantry-host/shared/bluesky-import` | `importBlueskyCollection({ atUri, gql, kitchenSlug?, onProgress? })` — fetches collection + each recipe + creates menu |
| `@pantry-host/shared/adapters/database` | DatabaseAdapter interface |
| `@pantry-host/shared/adapters/file-storage` | FileStorageAdapter interface |
| `@pantry-host/shared/sql/schema` | Canonical SQLite DDL string. Imported by both `packages/app/lib/db.ts` and `packages/web/lib/db.ts` — single source of truth, resolves the schema-drift gotcha. |
| `@pantry-host/shared/sql/migrations` | `COLUMN_MIGRATIONS` (from `migrations.json`, also `include_str!`'d by the Rust server) and `pendingMigrations(columnsOf)` — the DDL still to run on an existing database. Fresh installs get the same columns from the schema. |
| `@pantry-host/shared/pantry-review` | `reviewPantry(rows, options)` → findings per signal (`expired`, `expiring`, `stale`, `duplicate`, `outOfStock`) with a reason and expiry provenance; `estimatedExpiry(row)` (stated `expiresAt` wins, else `stockedAt + shelfLife`, derived at read time, never stored); `shelfLife(row)` (OFF category tags → `frozen` tag → pantry category table); `findDuplicates`, `pickSurvivor`, `planMerge` (client preview of `mergeIngredients`). Pure; the review page, pantry badges, dashboard card and MCP `review_pantry` all call it. |
| `@pantry-host/shared/components/PantryReview` | The `/ingredients/review` page body for both tiers: one fieldset per review signal, a checkbox per row, a sticky action bar first in DOM order plus the same bar after the last group (Select all / Mark in stock / Mark out of stock / Set best-by date / Delete, with Undo for out of stock), single-key shortcuts A I O B D Esc scoped to focus inside the review (`aria-keyshortcuts` + `<kbd>` hints), per-group survivor radio + Merge for duplicates with a `planMerge` preview, a pre-mounted `role="status"` region. After an action, focus follows the APG: next listed row, else previous, else the pressed control, else the bar used, else the heading. Props: `gql`, `kitchenSlug`, `pantryHref`, `canEdit`, `confirmDestructive`, `renderLink`. `data-requires-js`. |
| `@pantry-host/shared/components/MediaSourcePicker` | Opt-in "Choose from media source": the [Eureka](https://github.com/markuptips/eureka) media browser (`<eureka-browser>`) in a full-screen `Modal`, for picking a file that is not on this device. Props: `open`, `onClose`, `apiUrl` (the `EUREKA_API_URL` setting), `assetsBase` (default `/eureka/`), `title`, `onChoose(PickedMedia)` with the file's absolute `url`; optional `mode`, `path`, `sort`, `treeOpen`, `storagePrefix`, `rememberLocation` set how it opens, and `cards` (card name → custom element tag) plus `actions(browser)` (host actions for the row menu; `browser` gives `cards`, `cardFor(path)` and `announce(message, { visible })`) let a caller draw its own tiles (both need Eureka 3.0.0-alpha.24 and are skipped on older builds); `previews` (card name → custom element tag) turns on Eureka's Quick Preview (3.0.0-alpha.29) and names the element that is its body for those entries: Expand, Alt+Space and Space on the focused row open Eureka's own modal `<dialog>` over the listing (title, Close, Choose, "Open in a new tab"), Eureka sets the element's `entry`, and Escape or Close returns focus to the row. `quickPreview` turns it on without a mapping (Eureka's own large view). With neither, the picker passes `no-quick-preview`, so Expand opens the file in a tab and Space selects the row, as before alpha.28. The picker used to catch Expand itself and show a second `Modal`; that went with alpha.29. (Give a second use its own `storagePrefix` so the two don't share a remembered layout; `treeOpen` shows the folder panel from the start; since Eureka 3.0.0-alpha.30 the tree in it is one tab stop, so a long folder list no longer adds tab stops, but both callers still open with it closed.) Choose-only (uploads, rename, delete, move, crop off). Eureka is **not bundled**: the element, stylesheet and sprite are static files under `assetsBase`, in a folder named for the Eureka version that `{assetsBase}version.json` names, loaded on first open (see "Media sources (Eureka)"). Maps Eureka's theme tokens to `--color-*`. `compactList` makes the list layout one line of text a row (no picture column, a smaller choose control; wide frame only). Eureka lays out its own `.eureka-root` (3.0.0-alpha.25); the dialog only has to give it a bounded height. In a window that is wide but too short for that frame (640 by 400, a laptop window at 200% zoom) the picker lets the browser keep its full height so the root scrolls it whole, with the media query Eureka 3.0.0-alpha.31 uses for its own full-height root; a host that bounds the root itself has to repeat it. Escape goes to Eureka first through the element's `dismiss()` (its dialog, the Quick Preview included, row menu, filter text, then checked items), and closes the picker only when that returns false. The picker's host styles also carry three fixes worth keeping until Eureka has them: `svg.icon` is set back to `inline-block` (Tailwind's reset makes every svg a block, which dropped the header's sort arrows under their labels; Eureka 3.0.0-alpha.27 declares the same in its own base layer, but Tailwind's reset sits in a later layer and still wins, so this one stays until the layers are reordered); `--active-darker` is the accent's hover colour mixed 40% with black, because Eureka writes white text on it (hovered and primary buttons) and the dark palettes' accents are pale, so mapped directly the label was white on near-white; and the narrow-frame list puts the choose control and the name on one line (Eureka kept the hidden picture's line, so each row was two lines with the first nearly empty). Two masonry fixes that used to sit beside them are gone: alpha.27 scrolls masonry down and holds it to the frame's width itself. Used by the app's `RecipeForm` photo field and by `RecipeCardBrowser` ("Browse as Media Source" on the Bluesky feed); the web tier has not adopted it yet. |
| `@pantry-host/shared/components/CookPreviewModal` | "I Made This" preview: `planCook(gql, recipeId, servings)` runs `cookRecipe(dryRun: true)`, the modal shows the planned decrements as checkboxes (unmatched / untracked / unconvertible lines listed under "Not changed"), `applyCookPlan` writes only the confirmed rows. Replaced the retype-the-numbers modal in the app and added the flow to the web tier. |
| `@pantry-host/shared/search/feed-search` | `fetchFeedSearch({ query, collection?, cursor?, limit? })` — search across every record the feed indexer holds; throws when the indexer has no search (no `total` in the answer), so the plain feed is never shown as results. `useFeedSearch(toItem, collection?)` is the hook behind the Bluesky feed pages: results, paging, newest search wins. Used by both feed pages in both tiers and by the Bluesky source of Search All Recipes. |
| `@pantry-host/shared/components/FeedSearchForm` | The feed pages' search box. **Typing never leaves the browser**: it filters the cards already loaded. Submitting (the "Search Bluesky" button or Enter) sends the text to `feed.pantryhost.app`, and the hint under the box says so; keep both true. While the text equals the last search the page shows its results; editing it goes straight back to filtering the feed. |
| `@pantry-host/shared/relative-time` | Intl-free date text: `relativeDays` ("20 days ago" / "in 3 days", by UTC calendar day), `formatDate` ("8 Nov 2026"), `isoDate`, `isoDays` ("P14D"). Backs `components/RelativeTime`. |
| `@pantry-host/shared/components/RelativeTime` | `<time datetime>` for pantry dates: relative phrase as text with the absolute date as `title` (default), or `mode="date"`. `Duration` renders days as `<time datetime="P14D">`. Use it for every date the UI shows (review reasons, duplicate cards, form hints, "Last made on"). No `Intl`, so it is SSR-safe under Rex. |
| `@pantry-host/shared/pantry-decrement` | `planPantryDecrement({ recipeServings, servings, lines, pantry })` — what cooking a recipe does to each pantry row (`decremented`, `unmatched`, `always_on_hand`, `untracked`, `no_quantity`, `unconvertible`). Pure; used by both TS `cookRecipe` resolvers, ported to `packages/server/src/pantry_decrement.rs`. |
| `@pantry-host/shared/recipe-readiness` | "Ingredients on hand" on both recipe index pages (`?onhand=1`). `recipeReadiness(data)` → per-recipe `{ total, onHand, missing, level }` where `level` is `all`, `most` (at least `READY_SHARE` = 80% of ingredient lines on hand) or `no`; `splitByReadiness(recipes, readiness)` gives the ready recipes, everything-on-hand first; `readinessSummary` words the status line. A line is on hand when the grocery list would say "have" (same `grocery-status` index, aliases included), or the row is stocked and the line has no amount to compare; a row at zero never counts. `RECIPE_READINESS_QUERY` (every recipe's `groceryIngredients` + the pantry) is fetched when the box is checked, not with the page. Pure. |
| `@pantry-host/shared/page-data` | Server-seeded page data. `page-data.json` maps each Rex route pattern (`/menus`, `/kitchens/:kitchen/recipes/:slug`, …) to a GraphQL query; `pageQuery(name)` gives components the query, `pageDataRequest(route, params)` feeds `packages/app/lib/pageData.ts` (`getPageData`), and the Rust server `include_str!`s the JSON to fill the same `initialData` in its SPA shell. Queries stay interpolation-free JSON strings. |
| `@pantry-host/shared/theme-init` | `THEME_INIT_SCRIPT` — the ES5 theme bootstrap (stored theme/palette/high-contrast pre-paint, plus `?theme=system\|light\|dark` for browsers that can't run the bundles). Source is `theme-init.json`, also `include_str!`'d into the Rust SPA shell. Rendered from `_app.tsx`, not `_document.tsx` (gotcha #18). |
| `@pantry-host/shared/legacy-boot` | `LEGACY_BOOT_SCRIPT` — the ES5 loader for the legacy copy of the client bundles (gotcha #19), plus a guarded `AbortSignal.timeout` polyfill. Source is `legacy-boot.json`, rendered from `_app.tsx` next to `THEME_INIT_SCRIPT` and `include_str!`'d into the Rust SPA shell. |
| `@pantry-host/shared/owner-request` | `isOwnerRequest(headers)` — the server-side owner gate (loopback host or `x-forwarded-proto: https`), shared by `/api/settings-read`, `/api/settings-write` and the `/settings` page's `getServerSideProps`. |
| `@pantry-host/shared/compare-text` | `compareText(a, b)` — case-insensitive, ICU-free string order. Use instead of `localeCompare` in any sort that runs during SSR (gotcha #16). |
| `@pantry-host/shared/name-search` | Search that treats singular and plural as the same word: a substring match plus the other form of the query's last word, so "berry" finds Strawberries. Most other forms match a whole word, so "peas" doesn't find Peanut Butter. `nameSearchGlobs(query)` gives SQLite GLOB patterns, OR'd with the LIKE in the `ingredients(name:)` and `recipes(title:)` resolvers; `nameMatcher(query)` returns a `(text) => boolean` for lists already in the browser (the pantry and recipe pages' filter boxes, both tiers). The globs are ported to `packages/server/src/name_search.rs`, so change both; `name-search-cases.json` holds the cases that the matcher and all three backends are tested with. |
| `@pantry-host/shared/recipe-jsonld` | `findRecipeNode(data)` — the schema.org Recipe in a parsed JSON-LD block, whether the block is the recipe, an `@graph`, or a list (Hearst sites). `recipeTags(data, decode?)` — its keywords and categories, split, without repeats or "label: value" page labels. Used by both of the app's URL importers; `packages/server/src/scrape.rs` and `packages/feed/src/server.ts` carry their own copies, so change all three together. |
| `@pantry-host/shared/ingredient-line` | `parseIngredientLine(line)` — "8 oz. cream cheese" → name, quantity, unit; drops a bracketed price ("onion (diced, $0.95)", as Budget Bytes prints them); ported to `packages/server/src/ingredient_parse.rs`, so change both. `splitIngredientAmounts(ingredients)` runs it over the lines that arrived whole, for the web tier's URL imports (the feed service returns lines unsplit). Not the `parseIngredientLine` in `wikibooks.ts`, which takes any word after the number as the unit. |
| `@pantry-host/shared/export-book` | `buildBook(input)` — a kitchen as pandoc Markdown + YAML metadata + CSS (menus by course, recipes A–Z, tag index), for the publish-kitchen skill. `BOOK_QUERY` fetches what it needs; ingredient and step formatting are shared with `export-recipe`. Pure, no I/O. |
| `@pantry-host/shared/publish-book` | **Node only.** `publishKitchenBook(slug, opts)` fetches a kitchen, downloads and normalizes photos, draws the cover and runs pandoc; `checkBookTools`, `listBookKitchens`, and the Drive for desktop helpers `resolveDriveFolder` / `copyToDrive`. Used by `packages/app/scripts/publish-book.ts` and the MCP `publish_kitchen_book` tool. |

### Storage adapter pattern

```typescript
// DatabaseAdapter — node:sqlite (app) vs @sqlite.org/sqlite-wasm + OPFS (web)
interface DatabaseAdapter {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  execute(sql: string, params?: unknown[]): Promise<void>;
  transaction<T>(fn: (adapter: DatabaseAdapter) => Promise<T>): Promise<T>;
}

// FileStorageAdapter — filesystem (app) vs OPFS (web)
interface FileStorageAdapter {
  getFile(path: string): Promise<Blob>;
  putFile(path: string, file: Blob): Promise<void>;
  deleteFile(path: string): Promise<void>;
  getURL(path: string): string;
}
```

## packages/marketing — Static landing page

Vite + React + Tailwind v4. Deploys to Cloudflare Pages via `vite build` → `dist/`.

Sections: Hero, Tiers (Browser/Self-hosted/Claude Code), Features, Philosophy, Footer.

## packages/web — Browser-native PWA

Vite + React Router + @sqlite.org/sqlite-wasm + Tailwind v4. Runs entirely in-browser — no server required.

### Key architecture

- **SQLite WASM** (`lib/db.ts`): The official `@sqlite.org/sqlite-wasm` build with the OPFS-SAH-Pool VFS for persistence (`/pantryhost.db` inside OPFS). Same tagged-template `sql` API as the app, so GraphQL resolvers in `lib/schema/index.ts` are byte-for-byte aligned with the app's. Falls back to in-memory if OPFS-SAH-Pool init fails (Safari private mode, sandboxed Playwright Chromium, etc.).
- **Local GraphQL** (`lib/gql.ts`): Executes GraphQL directly in-browser via `graphql()` from `graphql-js`. Same `gql<T>(query, variables)` API as the app's HTTP client.
- **Schema** (`lib/schema/index.ts`): Resolver code mirrors the app's; the only difference is the missing `generateRecipes` mutation (no server-side AI key). DDL comes from `@pantry-host/shared/sql/schema`.
- **OPFS storage** (`lib/storage-opfs.ts`): User file uploads live in the same OPFS volume.
- **Data export** (`lib/export.ts`): SQLite-flavored SQL dump for backup/migration to self-hosted.
- **No guest mode** — everything is local, user owns all features.
- **No AI generation** — no server-side API key available.

> **OPFS-SAH-Pool VFS notes:** No COOP/COEP headers required. The pool VFS uses synchronous-access-handles obtained ahead of time and works on the main thread in Chrome/Edge 102+, Safari 17+, Firefox 111+. Playwright's Chromium reports `createSyncAccessHandle: false` even on recent versions — the fallback to in-memory kicks in there. To verify persistence locally, open the dev server in your actual browser; the absence of `[db] OPFS-SAH-Pool unavailable…` in console means OPFS persistence is active.

### File structure

```
packages/web/
├── src/
│   ├── main.tsx         # Entry point (theme init, SQLite init)
│   ├── App.tsx          # React Router routes
│   ├── Layout.tsx       # Nav + Footer shell
│   ├── globals.css      # Theme tokens + Tailwind v4
│   └── pages/           # Page components (Home, Recipes, Ingredients, etc.)
├── lib/
│   ├── db.ts            # sqlite-wasm + OPFS-SAH-Pool tagged template wrapper
│   ├── gql.ts           # Local GraphQL executor
│   ├── schema/index.ts  # GraphQL schema (no AI)
│   ├── storage-opfs.ts  # OPFS file storage
│   ├── export.ts        # Data export
│   ├── apiStatus.ts     # Stub (always online)
│   └── offlineQueue.ts  # Stub (no remote server)
├── public/
│   ├── manifest.json    # PWA manifest
│   └── sw.js            # Service worker
├── index.html           # Vite entry
└── vite.config.ts       # Vite + React + Tailwind + @/ alias
```

## packages/mcp — MCP Server (AI integrations)

Exposes the PantryHost GraphQL API as MCP (Model Context Protocol) tools so external AI clients (Claude Desktop, IronClaw, Cursor, etc.) can interact with pantry data. Targets Tier 2 self-hosters.

### Architecture
- **Thin translation layer**: Talks to the GraphQL server over HTTP (`localhost:4001`), not directly to Postgres
- **Dual transport**: stdio (Claude Desktop) via default, HTTP on port 5001 via `--http` flag
- **Optional auth**: Set `MCP_API_KEY` env var to require `Authorization: Bearer` for HTTP transport

### Tools (39 total)
- **Read (12):** search_pantry, review_pantry, search_recipes, get_recipe, recipe_nutrition, recipe_allergens, list_cookware, get_cookware, list_kitchens, get_kitchen, list_menus, get_menu
- **Write (25):** add_ingredient, add_ingredients, add_pantry_alias, update_ingredient, update_ingredients (bulk patch, omitted fields kept), touch_ingredients ("still have it"), merge_ingredients, remove_ingredient, remove_ingredients, create_recipe, update_recipe, set_recipe_photo, delete_recipe, mark_recipe_cooked (now `servings`, `decrementPantry`, `dryRun`; returns per-line pantry changes), queue_recipe, add_cookware, update_cookware, delete_cookware, create_menu, update_menu, delete_menu, toggle_recipe_in_menu, create_kitchen, update_kitchen, delete_kitchen
- **Pantry Review (`tools/review.ts`):** `review_pantry` runs `@pantry-host/shared/pantry-review` over the kitchen's rows and returns findings per signal (expired, expiring, stale, duplicate, outOfStock) with names, reasons, provenance (stated vs estimated), a suggested `survivorId` for duplicates, and `nextSteps` naming the tool that answers each signal. Same engine as the review page, so agent and UI never disagree.
- **AI (1):** generate_recipes (requires `AI_API_KEY` on the GraphQL server)
- **Books (1):** publish_kitchen_book: kitchens as EPUBs, built on the MCP host with `@pantry-host/shared/publish-book` (needs pandoc 3+ and ImageMagick there). Each book comes back as a `pantry://books/<file>` resource link and is saved in `packages/app/public/books/` (gitignored), so Rex serves it at a home-network download link (`BOOKS_URL`, else the IP in `public/network-info.json`, on APP_URL's port). `sendToKindle: true` also emails it via `SMTP_URL` to `KINDLE_EMAIL`, only when the user asks, since it puts the book on Amazon's servers.

### Resources
`pantry://ingredients`, `pantry://review` (current review findings, home kitchen), `pantry://recipes`, `pantry://cookware`, `pantry://menus`, `pantry://kitchens`, `pantry://books/{file}` (EPUBs from publish_kitchen_book)

### File structure
```
packages/mcp/
├── src/
│   ├── index.ts              # Entrypoint (stdio or HTTP transport)
│   ├── server.ts             # McpServer setup, registers tools + resources
│   ├── graphql-client.ts     # gql<T>() for talking to GraphQL on port 4001
│   ├── tools/
│   │   ├── ingredients.ts    # Pantry CRUD
│   │   ├── recipes.ts        # Recipe CRUD + queue/cook
│   │   ├── cookware.ts       # Cookware CRUD
│   │   ├── menus.ts          # Menu CRUD
│   │   ├── kitchens.ts       # Kitchen CRUD
│   │   ├── books.ts          # publish_kitchen_book + pantry://books/ resources
│   │   ├── review.ts         # review_pantry + fetchReview (pantry://review)
│   │   └── generate.ts       # AI recipe generation
│   └── resources/
│       └── pantry.ts         # pantry:// read-only resources
├── package.json
└── tsconfig.json
```

### Claude Desktop setup
```json
{
  "mcpServers": {
    "pantry-host": {
      "command": "npx",
      "args": ["tsx", "/path/to/packages/mcp/src/index.ts", "--stdio"],
      "env": { "GRAPHQL_URL": "http://localhost:4001/graphql" }
    }
  }
}
```

### Dependencies
- `@modelcontextprotocol/sdk` — MCP TypeScript SDK
- `zod` — Input schema validation (required by MCP SDK)
- Requires the GraphQL server to be running on port 4001

## packages/server — Rust GraphQL backend

IoT-targeted Rust rewrite of `packages/app/graphql-server.ts`. Drop-in replacement for the GraphQL endpoint that the React app, web PWA, and MCP server talk to. ~14 MB stripped release binary with the web app embedded, built for Pi 3-class devices.

### Stack
- **axum 0.8** + **async-graphql 7** — HTTP + GraphQL execution
- **rusqlite 0.31 + r2d2** — bundled SQLite C library, small connection pool
- **tokio** — async runtime; resolvers offload DB calls via `spawn_blocking`
- **reqwest (rustls)** — shared HTTP client for `/fetch-recipe` + Anthropic
- **image** (pure-Rust) — variant pipeline (JPEG only; see gotcha #22)

### Scope

At feature parity with `packages/app/graphql-server.ts`:
- Queries: `kitchens`, `kitchen`, `ingredients`, `recipes`, `recipe`, `cookware`, `cookwareItem`, `menus`, `menu`
- Mutations: ingredient/cookware/kitchen/menu CRUD, `createRecipe`, `updateRecipe`, `deleteRecipe`, `completeRecipe` (lastMadeAt only), `cookRecipe` (lastMadeAt + pantry decrement, `dryRun`), `toggleRecipeQueued`, `toggleRecipeInMenu`, `addIngredients` (bulk), bulk pantry ops `updateIngredients` / `deleteIngredients` / `touchIngredients` / `mergeIngredients`, `generateRecipes` (via Anthropic Messages API — requires `AI_API_KEY`)
- `POST /upload` — multipart upload, UUID rename, background variant pipeline (3 widths × {JPEG q80, grayscale JPEG q80}, 16:9 center-crop, GIFs preserved). Concurrent uploads serialized by a tokio Semaphore (`IMAGE_CONCURRENCY=1` default for Pi 3 RAM safety).
- `POST /fetch-recipe` — JSON-LD → schema.org microdata → heuristic HTML, plus cookware substring detection against the cookware table.

- `GET /*` — embedded Rex SPA shell (no SSR; no JS runtime). It still carries natively computed data: OG meta for detail pages, and `__REX_DATA__` = `{"initialData": <GraphQL data>}` for every route in `@pantry-host/shared/page-data` (same props as the Rex `getServerSideProps`), looked up by the Rex page pattern the manifest matched. See `lookup_page_props` in `src/frontend.rs`. The shell also inlines `@pantry-host/shared/legacy-boot` and embeds the `legacy/` bundles (gotcha #19), so browsers that can't run the regular bundles (the Kindle) still render the page client-side.

Friendly `{slug}.jpg` copy after `createRecipe`/`updateRecipe` for ICS calendar exports — same retry-loop semantics as the TS version.

### File structure
```
packages/server/
├── Cargo.toml                # opt-level=z, LTO, panic=abort for minimum binary size
├── src/
│   ├── main.rs               # axum server, AppState, CORS, graceful shutdown
│   ├── config.rs             # ServerConfig (uploads dir, AI key, image semaphore)
│   ├── db.rs                 # rusqlite pool, schema apply, ID + timestamp helpers
│   ├── error.rs              # AppError stub for contextual errors (reserved)
│   ├── models.rs             # rusqlite Row → struct conversions per table
│   ├── image.rs              # variant pipeline + friendly-slug copy
│   ├── scrape.rs             # JSON-LD + microdata + heuristic recipe extractors
│   ├── ingredient_parse.rs   # qty + unit line parser (parseIngredientLine port)
│   ├── iso_duration.rs       # PT30M → 30 minutes
│   ├── anthropic.rs          # Messages API client for generateRecipes
│   ├── privileged.rs         # root helper for WiFi, Tailscale + updates on the Pi image
│   ├── update.rs             # finds + downloads a newer release (unprivileged)
│   ├── update_apply.rs       # installs it, or puts the old one back (root)
│   ├── release.rs            # signed-release verification (--verify-release)
│   ├── routes/
│   │   ├── upload.rs         # POST /upload — multipart + variant kickoff
│   │   └── fetch_recipe.rs   # POST /fetch-recipe — fetch + extract + cookware
│   └── graphql/
│       ├── mod.rs            # MergedObject Query/Mutation roots
│       ├── sql_helpers.rs    # kitchen lookup, unique_slug, sub-recipe linking
│       ├── kitchen.rs        # Kitchen type + queries + mutations
│       ├── ingredient.rs     # Ingredient + queries + mutations
│       ├── recipe.rs         # Recipe + RecipeIngredient + queries + mutations
│       ├── cookware.rs       # Cookware + queries + mutations
│       └── menu.rs           # Menu + MenuRecipe + queries + mutations
└── README.md
```

### Run

```bash
npm run dev:graphql-rs                                 # from repo root
# or: cd packages/server && SQLITE_DB_PATH=../app/pantry.db cargo run
# or: npm run build:graphql-rs (release)
```

Configurable via `SQLITE_DB_PATH` (default `./pantry.db`), `GRAPHQL_PORT` (default `4001`), and `RUST_LOG` (default `info`).

### Signed releases

Release assets are signed with minisign (Ed25519) on a trusted machine; the
public half is `packages/server/release-signing-key.pub`, committed and
`include_str!`'d into every binary by `src/release.rs`. `scripts/release-pi.sh`
builds, hashes and signs; `scripts/release-keygen.sh` makes the key, once.
**Neither tags nor creates a release** — `--upload <tag>` only attaches to one
that already exists.

Three rules, if you touch this:

1. **The installer verifies, not the downloader.** On the Pi image the
   unprivileged server stages an asset (`src/update.rs`) and *root* verifies it
   against its own embedded key (`src/update_apply.rs`). Moving the check to the caller
   hands a compromised server root.
2. **Only the trusted comment is metadata.** File names, URLs, GitHub API
   responses and HTTP headers are attacker-controlled. Version and target live
   in the signed comment so a replayed old release can be refused —
   a signature stays valid forever, so "signed by us" alone is never a reason
   to install.
3. **The secret key never enters the repo, an image, or CI.** It lives at
   `~/.pantry-host/release-signing-key.key`. Every Pi in the field trusts that
   key and no other, so losing or rotating it strands them — there is no
   revocation path.

Full workflow and threat model: `packages/server/README.md` → "Signed releases"
and "Automatic updates (Pi image)". Two things that bite:

- **The updater replaces only the binary.** Pis in the field keep the systemd units
  they were flashed with, so a new binary has to work with the old units.
- **Bump `Cargo.toml`, don't restamp.** Root asks a new binary for its `--version` and
  refuses one that disagrees with its signature. Keep `--version` working, and keep
  `/api/version` answering, or no Pi will accept the release.

### Schema source of truth

The SQLite DDL lives in `packages/shared/src/sql/schema.sql` (canonical SQL) and is `include_str!`'d into the Rust binary at compile time. `packages/shared/src/sql/schema.ts` ships the same SQL embedded as a TS string for the Node and browser SQLite consumers. **Both files must be kept in sync** — they're side-by-side specifically so changes show up in the same diff. If you edit one, edit the other. `migrations.json` beside them is `include_str!`'d too (`db::apply_schema`), so a new column is a three-file change: both schema copies plus a `migrations.json` entry.

## packages/feed — Recipe indexer (Fly.io)

A thin AT Protocol indexer that powers the Bluesky feed pages in both web and app packages. Runs on Fly.io at `feed.pantryhost.app`; clients call it cross-origin.

- Subscribes to [Jetstream](https://bsky.network/docs/jetstream), Bluesky's filtered JSON view of the AT firehose, for `exchange.recipe.recipe` and `exchange.recipe.collection`. The full relay firehose (about 440 events/s) is more than its Fly machine can decode, so it fell behind and missed recipes
- Also asks for account events: they carry takedowns, and at about one a second they show the socket is alive when no recipes are being published
- Resumes from the time of the last handled event (`jetstream_cursor`), up to Jetstream's 36-hour window. After a longer outage, use `POST /api/backfill?did=…`. `GET /health` reports `secondsBehind`
- Stores record pointers + values in SQLite (`better-sqlite3` + WAL), cursor-indexed on `(collection, shared_at, at_uri)`
- `GET /api/recipes?collection=&cursor=&limit=` — paginated feed, most recently shared first. `sharedAt` is the record's `updatedAt` (or `createdAt` if later or the only one), stored in one ISO format because the feed compares it as text, and capped at the time of indexing; `createdAt` is when the recipe was first written, often long before it was shared, so don't sort by it. Cursor format `"<sharedAt>|<atUri>"`. Defaults to `exchange.recipe.recipe`; pass `collection=exchange.recipe.collection` for menus
- `GET /api/recipes?q=&collection=&cursor=&limit=` — search across every record: name, tags (categories, cuisines, diets and methods as words), description and ingredients. Every word must match, by word start ("salm" finds salmon) and word form ("tomatoes" finds tomato), accents ignored; whole words rank above longer ones, then name matches highest and ingredient matches lowest. Same record shape as the feed plus `total`; the cursor is an offset. The FTS5 index (`temp.recipe_search`) lives in memory and is rebuilt at startup, so write records only through `storeRecord` / `removeRecord` / `removeRecordsByDid`, which keep it in step. Search text is never logged, and responses are `private`
- `GET /api/handles` — all publishers that have ever appeared in the firehose
- `GET /api/recipe-url?url=…` — cross-origin URL proxy for the browser PWA (bypasses CORS for sites that don't set `access-control-allow-origin: *`)
- `GET /api/markets?lat=&lng=` — OSM Overpass proxy for nearby farmers' markets and farms
- `GET /api/plu?name=banana` (or `&name=…` repeated, or `?code=4011`) — IFPS PLU lookup. Returns produce-code candidates backed by the bundled `plu-codes.json` (~1,500 rows). Self-hosted mirror at `:3000/api/plu` has identical shape.
- No auth on reads; cache-control: 30s on `/api/recipes` (`private` for searches); 86400s on `/api/plu` (static data).
- Data is always re-fetched live from each author's PDS at render time. The indexer only tells us records exist — values in the response are the most recent seen, but the detail page re-fetches to guarantee freshness.

## Pantry identifiers (barcode + PLU)

**`ingredients.barcode` is overloaded**: it stores any printed product identifier, UPC/EAN *and* PLU. Discriminate by length:

| Length, content | Type | Metadata source |
|---|---|---|
| 8, 12, or 13 digits | UPC-A / EAN-8 / EAN-13 (packaged) | Open Food Facts → `product_meta` populated with `nutriments`, `nutriscore_grade`, `nova_group`, `labels_tags`, `allergens_tags`, etc. |
| 4 digits in 3000–4999 | Conventional PLU (produce) | IFPS → `product_meta.plu_source: "ifps"` with `commodity`, `variety`, `size`, `organic: false`, `category` |
| 5 digits starting with 9 | Organic PLU variant | Same IFPS record as the 4-digit base, with `organic: true` |

`shared/src/plu.ts` exports `isPluCode(code)` as the canonical check — anything matching goes down the PLU path; otherwise treat as barcode. `buildPluMeta(rec, organic)` constructs the IFPS-flavored `ProductMeta`. Callers (pantry filter, `IngredientMetaPanel`, MCP tools) should branch on `plu_source === 'ifps'` and/or `isPluCode(barcode)` to render correctly — PLU rows don't have nutrition, OFF rows don't have commodity/variety.

The pantry filter's `i.barcode?.includes(q)` predicate matches both — typing `4011` finds the banana row, typing `011863118764` finds the cheese row.

## Conventions

### Styling
- **Tailwind CSS v4** — `@import "tailwindcss"` + `@source` directives
- CSS custom properties for theming: `--color-bg-body`, `--color-accent`, etc.
- Palettes: default, rosé, rebecca purple, claude
- Dark mode via `data-color-scheme` attribute on `<body>` + `@media (prefers-color-scheme: dark)` for system default. Managed by `@pantry-host/shared/theme`
- High contrast mode via `data-high-contrast` attribute on `<body>`
- **Lite fallback (`packages/app/styles/lite.css`)** for browsers below Tailwind v4's baseline (e.g. the Kindle Scribe's Silk 80 = Chromium 80, which drops every `@layer` rule). Self-gated with `@supports not (color: color-mix(in srgb, red, red))`, unlayered, imported from `_app.tsx` (not `globals.css` — Rex's built-in Tailwind can't resolve relative `@import`s). Modern browsers skip it entirely. Anything in it must work in Chromium 80 — see the file header for the forbidden-feature list. The Kindle's Silk doesn't support `prefers-color-scheme` at all, so dark mode there is a per-device choice: `/settings` → This device → Theme links (`?theme=dark`), saved in localStorage by the theme bootstrap and styled by lite's `body[data-color-scheme]` tokens.

### Accessibility
- **Modals** go through `@pantry-host/shared/components/Modal` (Radix Dialog): focus trap, Escape, scroll lock, `aria-modal`, and `aria-hidden` on everything outside the dialog while open. The Modal returns focus to whatever opened it on close (Radix alone would send it to a `Dialog.Trigger`, which the Modal doesn't use); pass `returnFocusTo` when the opener isn't the right landing spot. The `Dialog.Overlay` is rendered in `fullScreen` mode too, because Radix locks page scroll from the Overlay, not the Content; without it the page behind scrolls and shows its scrollbar beside the dialog's. When the dialog hosts something with its own Escape meanings (an inner `<dialog>`, a menu, a search field), pass `onEscapeKeyDown` and `preventDefault()` to keep the Modal open; that also cancels the browser's own Escape handling, so do the inner close by hand (see `MediaSourcePicker`). `wide` gives the centered panel reading width (`max-w-2xl`), and `dismissOnBackdrop` closes on a click on the dimmed backdrop: without it nothing does, because the centered layout's Content covers the viewport, so to Radix no click is outside it. Dialogs stack: a `Modal` opened from inside another takes Escape and focus until it closes. Don't `disabled` the opening button while a dialog is loading, or it blurs before the Modal records it; use `aria-busy` and a re-entry guard (see `handleComplete` in both `RecipeDetailPage`s).
- **Dates are `<time>` elements**: render dates through `@pantry-host/shared/components/RelativeTime` (or a hand-written `<time dateTime=…>`), never bare text, so the machine-readable value travels with the human phrase. microformats2 `dt-*` and schema.org have no vocabulary for pantry rows, so `<time>` is the whole of it.
- **`aria-describedby` pattern**: Action buttons use `aria-label` + `aria-describedby` pointing to the item name element (better for i18n).
- **Focus management**: Delete confirmations get `autoFocus`. Inline edit forms pass `autoFocus` to first input.
- **Scroll targets**: Category headings use `scroll-mt-20` to clear sticky navs.

### Icons
Font Awesome Pro 5.15.4 **Light** SVGs as inline React components. Source: `/Users/jpdevries/Downloads/fontawesome-pro-5.15.4-web/svgs/light/`. Copy SVG `<path>` into component, don't use an icon library.

### Theme defaulting
`DEFAULT_THEME=claude` env var → `<meta name="default-palette">` in `_document.tsx` → `getThemePalette()` reads it as fallback when no localStorage preference. Set in `.claude/launch.json`.

### GraphQL patterns
- App: `gql()` POSTs to `http://localhost:4001/graphql`
- Web: `gql()` executes GraphQL locally via `graphql-js`
- Same API signature: `gql<T>(query, variables): Promise<T>`
- Queries accept `$kitchenSlug: String` for multi-kitchen filtering

### AT Protocol / Bluesky
- **`/at/{did}/{collection}/{rkey}#stage` route** in both packages dispatches by collection type:
  - `exchange.recipe.recipe` → `AtRecipeDetail` (shared component)
  - `exchange.recipe.collection` → `AtMenuDetail` (shared component)
  - Other lexicons are rejected with a user-facing error
- **URL variant normalization**: `/at://…` and URL-encoded `/at%3A/…` are rewritten to `/at/…` at the Cloudflare edge (web) and by a client-side fallback in `main.tsx` / `_app.tsx`. Paste any `at://` form and it resolves.
- **QR share**: every AT detail page has a Share button that opens `QRCodeModal` with the current URL — scan to pick up the recipe/menu on another device.
- **Author handle resolution**: `fetchBlueskyRecipe` / `fetchBlueskyCollection` call `com.atproto.repo.describeRepo` to turn a DID into a handle. Best-effort; falls back to the DID if the lookup fails.
- **`sourceUrl`**: AT URIs (`at://did:plc:.../exchange.recipe.recipe/…`) are valid values and are rendered as Bluesky links on detail pages. Auto-tag `bluesky` on imports.
- **Bluesky feed pages** (`/recipes/feeds/bluesky`, `/menus/feeds/bluesky`) fetch from `feed.pantryhost.app/api/recipes` with cursor pagination. A "User Flow" fieldset toggles Browse & Import (cards are links to `/at/{uri}#stage`) vs Bulk Import (cards are checkboxes + a single Import CTA). Mode persists in `localStorage` under `bsky-feeds-mode` / `bsky-menu-feeds-mode`. The search box filters the loaded cards while typing and searches every shared record on submit (`FeedSearchForm`). Search All Recipes on the import page queries the same search as you type, like its other sources. Both service workers leave `?q=` requests uncached.
- **Bulk collection import** uses the shared `importBlueskyCollection` helper from `@pantry-host/shared/bluesky-import` — single helper, used by both the feed's bulk flow and the AT menu detail page's single-menu Import CTA, so the two flows can't drift.

### Recipe creation
When creating or suggesting recipes (via AI generation, MCP, or conversational requests):
- Always search for and set a `photoUrl` on new recipes. Use `WebSearch` to find a relevant recipe photo, then `WebFetch` to extract the image URL from the page's structured data or hero image.
- Use the `updateRecipe` mutation to set the `photoUrl` after creation if needed.
- If a recipe ships without a `photoUrl`, card grids fall back to Pixabay (opt-in; requires a key + the `pixabay-fallback-enabled` setting). Still prefer a real photo for detail-page heroes — the fallback is a nicety for grids, not a substitute.
- `sourceUrl` accepts both `https://…` URLs and `at://did:plc:.../exchange.recipe.recipe/…` AT URIs. AT URIs are rendered as Bluesky links on detail pages; auto-tag `bluesky` on imports.

### Recipe images
`photoUrl` supports two modes:
- **External URL** (e.g. `https://example.com/photo.jpg`) — served as-is via a plain `<img>`. Quick to set but no responsive variants, no offline caching.
- **Local upload** (e.g. `/uploads/{uuid}.jpg`) — processed on upload into 6 variants: 3 widths (400/800/1200) × JPEG q80 + grayscale JPEG q80. Served via `<picture>` with `srcset` for responsive loading, `@media (monochrome)` for e-ink, and cached immutably by the service worker. **Preferred.** No WebP variant: the Rust pipeline's `image-webp` encoder is lossless-only, which made WebP several times *larger* than the JPEG it shadowed in `<picture>`, so it was dropped from both pipelines and from the markup (`packages/server/src/image.rs`). Restoring it needs a lossy encoder, not a quality setting.

To use local uploads: `POST /api/upload` with a `multipart/form-data` file field. The endpoint saves the original, generates variants in the background, and returns `{ url: "/uploads/{uuid}.ext" }`. Uploaded files use UUID filenames and are immutable — if an image needs replacing, upload a new file and update the recipe's `photoUrl`.

For batch processing existing uploads: `npx tsx packages/app/scripts/process-existing-uploads.ts` (idempotent).

The `ResponsiveImage` component (`components/ResponsiveImage.tsx`) handles both modes automatically — local uploads get `<picture>` with sources, external URLs get a plain `<img>` with `width`/`height` for CLS prevention.

### Media sources (Eureka)
Opt-in, dormant unless `EUREKA_API_URL` is set (on `/settings` or in `.env.local`). For people whose photos are not on the device in front of them: the recipe form's Photo field gains "Choose from media source", which opens `MediaSourcePicker` over the owner's Eureka server (filesystem, S3-compatible, Google Drive or WebDAV sources). The chosen photo's bytes are fetched in the browser and POSTed to `/upload` like a device upload, so it gets variants and offline caching and never hotlinks the source.

- **Not bundled.** `packages/app/scripts/copy-eureka-assets.mjs` (run from the app's `postinstall`) copies the prebuilt element, worker, stylesheet, sprite and i18n catalogs from `node_modules/@markuptips/*` into `packages/app/public/eureka/{version}/` (gitignored) and writes `public/eureka/version.json` naming that folder; other versions' folders are removed. On first open the picker reads `version.json` (always fresh: `no-cache`, and network-first in `sw.js`), then adds a `<script type="module">` and a `<link>` from the versioned folder and gives the element that folder as its `assets`. The version is in the address so a copy the browser or the service worker kept from before a pin move is never the one that loads (before this, the first visit after an upgrade ran the old stylesheet). Without a `version.json` the picker falls back to `assetsBase` itself. Rex's bundler and the legacy (Chromium 75) build never see Eureka's code.
- **Pinned.** The `@markuptips/*` packages are one version group in alpha: keep every one on the same exact version (no `^`). The pin is 3.0.0-alpha.31, an exact version: npm's `alpha` and `latest` tags both move with each Eureka release, so neither names the pin. The picker's Escape handling and the media server script need alpha.25, the masonry layout needs alpha.27 (on earlier builds it ran off the side), and the recipe preview needs alpha.29 (alpha.28 was never published). alpha.30 made the folder tree in the source panel one tab stop with arrow keys (a tree item is a `span[role=treeitem]`, no longer a button), and alpha.31 writes no `style` attribute in its markup (a card's ratio is `data-ratio`, applied by the element). alpha.29 also ships `js/eureka-alt.js` for its opt-in alt text suggestions, which the picker leaves off, so the file is never requested and the copy script does not copy it; add it to the script's list (it goes beside `js/eureka-browser.js`) if that option is ever turned on. `npm install` refreshes `public/eureka/` from the pinned packages (a new version folder, and `version.json`). Do that with the Rex dev server stopped: Rex rebuilds on any change under `public/` and its SSR then fails with the gotcha #11 hook error until a restart.
- **The browser talks to the Eureka server directly, cross-origin.** So the server must send CORS headers on every response (file bytes included) and emit absolute entry URLs. Eureka's handler does both when given `allowOrigin` and `publicUrl` (`eureka-server --allow-origin … --public-url …` from the command line). `packages/app/scripts/eureka-media-server.mjs` passes them from `EUREKA_ALLOW_ORIGIN` and `EUREKA_PUBLIC_URL`, adds the recipe browser below on the same port, and is the `eureka-media` launch config (`:3900`, lists `EUREKA_MEDIA_ROOT`, default `public/uploads`, read-only, bound to 127.0.0.1).
- **No auth.** Eureka's handler has no sign-in. Keep the server on loopback, the LAN or the tailnet. An HTTPS Pantry Host needs an HTTPS Eureka (mixed content).
- **Recipe cards ("Browse as Media Source").** The same media server serves a second, separate browser under `recipes/` (API root `{EUREKA_API_URL}recipes/`, files at `/sources/recipes/…`): `scripts/eureka-recipe-source.mjs` is a read-only Eureka `MediaSource` over the feed indexer (`feed.pantryhost.app/api/recipes`), with a `Recent/` folder (the 200 most recently shared, across every publisher) and one folder per handle. Each recipe lists as `{name}.json`; its preview is an index card drawn as SVG by `scripts/eureka-recipe-card.mjs` (photo band, name, handle, time, servings, ingredients on ruled lines) on Eureka's text-thumbnail route, and its entry carries `atproto: { uri, did, cid, collection, rkey, handle }`. `components/RecipeCardBrowser.tsx` puts the button on the Bluesky feed (`BlueskyFeedBrowse`) when `EUREKA_API_URL` is set and opens the picker in `grid` mode, newest first; choosing a card goes to `/kitchens/{kitchen}/at/{did}/{collection}/{rkey}#stage`. Things to know: the indexer pages 100 records at a time and can take seconds a page, so the source answers `Recent/` after two pages and a publisher's folder once all are in (about 45 s cold, then cached 5 min and served stale while it refreshes); card photos are fetched from Bluesky's CDN by the media server, downsized with `sharp` and inlined, so the browser never contacts the CDN; the card's text is fitted with Helvetica metrics plus `textLength` on nearly full lines, because the server cannot measure the viewer's font; bump `CARD_VERSION` when the drawing changes (it is in the card's address, and browsers keep a card for an hour). `EUREKA_RECIPE_FEED=off` leaves the recipe browser out; `EUREKA_RECIPE_FEED_URL` points it at another indexer.
- **Turn-over cards (Eureka 3.0.0-alpha.24).** Each entry also carries `title` (the recipe name, shown in place of the file name), a one-sentence `alt`, `card: "exchange.recipe.recipe"` and `recipe: { name, meta, ingredients, ingredientCount, photo }`. `RecipeCardBrowser` maps that card name to `<recipe-card>` (`components/recipe-card-element.ts`, defined on first open, never at module scope because SSR has no `HTMLElement`), which Eureka puts in the tile in thumbnail, grid and masonry layouts and hands the entry. It draws a real two-sided card in shadow DOM with the theme's `--color-*` tokens: photo, name, handle, time and servings on the front, the ingredient list on the back. A "Turn over" host action (row menu, or Alt+Shift+O on the focused row) flips it and reads the ingredients through the picker's status line; the card itself adds no tab stop and takes no clicks, so choosing still works as before. Which cards are turned is kept by AT URI for the page's life, because Eureka makes a new element whenever a row scrolls back in or the folder changes. The card's photo comes from the media server at `/sources/recipes/.photo/{blobCid}.jpg` (only blobs of indexed recipes; same fetch, downsize and cache as the SVG card). A card whose photo could not be fetched is served with a short `maxAge` so it is retried. The table layout keeps the SVG card as its picture, with the one-sentence `alt`; the list layout is `compactList`, text only, so its rows fetch no picture.
- **Quick preview (Expand).** Expand on a recipe (its link, Alt+Space, or Space on the focused card, in every layout) opens the whole recipe in Eureka's Quick Preview dialog over the browser, where it used to open the record's JSON in a new tab: `RecipeCardBrowser` passes `previews` to the picker, mapping the recipe card name to `<recipe-preview>` (`components/recipe-preview-element.ts`, defined on first open like the card), a content-only custom element that draws from the entry at once (photo, handle, time, servings, ingredients) and fetches the record from `entry.absoluteURL` for the description, the instructions and any ingredients past the entry's cap of 60. The dialog, its title and its buttons are Eureka's: "Choose" chooses the recipe, as Enter does on the row, and "Open in a new tab" opens the record's JSON. Space no longer selects a recipe row (Enter still chooses it); the photo picker passes no `previews`, so it keeps the earlier keys.
- **Scope today:** recipe photo and the recipe card browser, in `packages/app` only. Step photos, the import tabs, the web tier and the Rust-served shell (which needs `public/eureka/` embedded) are not wired.

### Composting tips
When the user asks to add composting tips to an existing recipe:
1. Query cookware for items tagged `waste-cycler` or `compost`
2. Read the cookware's `notes` field for device-specific rules (what it accepts/rejects)
3. If `notes` is empty, ask the user to provide their device's composting rules first, then save via `updateCookware`
4. Append a "Compost:" step to the recipe's instructions listing which scraps can/can't go in the device
5. Update the recipe via `updateRecipe` mutation

AI-generated recipes automatically include composting tips when composting cookware with notes is detected.

### Service Worker (`packages/app/public/sw.js`)

The SW provides offline support for the self-hosted app. Key design decisions:

**Caching strategies:**
- **Shell pages** (/, /list, /recipes, etc.) are pre-cached on install individually (not `addAll`) so one failure doesn't abort the entire install
- **Rex bundles** (`/_rex/`): network-first, cached for offline fallback
- **HTML navigation**: network-first, falls back to cache, last resort is cached homepage
- **Other same-origin** (images, fonts): stale-while-revalidate
- **Cross-origin** (GraphQL on port 4001, Google Fonts): ignored/passthrough

**Build-hash cleanup:** Rex prod builds embed an 8-char hash in filenames (e.g. `chunk-esm-557eb197.js`). Without cleanup, the cache accumulates dead entries across deploys. When a new bundle is fetched, the SW extracts the hash and purges all `/_rex/static/` entries with a different hash. No manual `CACHE_NAME` bumping needed.

**GraphQL data is NOT cached by the SW.** The SW runs on port 3000 and cannot intercept cross-origin requests to port 4001. Data caching is handled at the application level via `localStorage` (`lib/cache.ts`). Pages that depend on GraphQL (menus, recipes, grocery list) need at least one prior visit while online to populate the localStorage cache — otherwise they show skeleton UI offline.

**Testing offline:** Always test in prod mode (`rex build` + `rex start`). Dev mode uses different asset paths. On iOS, connect Safari remote debugger via Settings → Safari → Advanced → Web Inspector.

## Environment variables

```bash
SQLITE_DB_PATH=./pantry.db                                      # SQLite file path for app + migration script; default ./pantry.db
AI_PROVIDER=anthropic                                             # default: anthropic
AI_API_KEY=sk-ant-...                                             # optional, AI recipes
RECIPE_API_KEY=rapi_...                                         # optional, recipe-api.com import tab (owner-gated)
PIXABAY_API_KEY=                                                # optional, borrowed fallback images on recipe cards
PIXABAY_FALLBACK_ENABLED=true                                   # default true; feature dormant without a key
SHOW_COCKTAILDB=true                                            # default true, set false to hide TheCocktailDB import tab
GRAPHQL_PORT=4001                                               # default 4001
DEFAULT_THEME=claude                                            # auto-set by launch.json
MCP_PORT=5001                                                   # default 5001, MCP HTTP mode
MCP_HOST=0.0.0.0                                                # MCP HTTP: 127.0.0.1 keeps it to programs on this machine
MCP_API_KEY=                                                    # optional, bearer auth for MCP HTTP
ATPROTO_PUBLISH_DRY_RUN=false                                   # Share to Bluesky: false = real publishes; default dry-run everywhere except 127.0.0.1
ATPROTO_CLIENT_ID=                                              # optional, OAuth sovereignty: your own hosted client-metadata.json URL (disables the pantryhost.app broker). See docs/self-hosted-oauth.md
GRAPHQL_URL=http://localhost:4001/graphql                       # MCP server's GraphQL target
APP_URL=http://localhost:3000                                   # MCP server's target for /api/upload (set_recipe_photo)
ENABLE_IMAGE_PROCESSING=true                                    # false: skip sharp variants, save disk (Pi)
REVIEW_CONFIRM_DESTRUCTIVE=false                                # true: Pantry Review asks before Delete and Merge (Delete then offers "Mark out of stock instead"). Shared settings schema; the web tier keeps it in localStorage.
EUREKA_API_URL=                                                 # optional, address of a Eureka media server (e.g. http://localhost:3900/); enables "Choose from media source" on the recipe photo field. See "Media sources (Eureka)".
PANTRY_TRUST_LAN=false                                          # true: every trusted-network host (LAN, .local, Tailscale) is an owner. Both servers emit <meta name="trust-lan">; isOwner() honours it. The pantry-host-prod launch config sets it for e-reader testing on the home Wi-Fi.
```

## Dev vs Prod mode

Both modes read a local SQLite file at `$SQLITE_DB_PATH` (default `./pantry.db`).

### Dev mode (default)
Local app, local SQLite file on this machine.
```
preview_start pantry-host        # Rex dev server @ :3000
preview_start graphql-server     # GraphQL @ :4001 (local SQLite at ./pantry.db)
```

### Prod mode
With SQLite there's nothing networked to point at — the DB is just a file. To work against the Mini's data, either:
- **Sync the file** over Tailscale: `rsync -av jmini:~/code/pantry-host/packages/app/pantry.db packages/app/pantry.db` (one-way; do this before/after each session).
- **Mount remotely**: SSH-mount or SMB/NFS the Mini's repo, then point `SQLITE_DB_PATH` at the mounted path (writes are slow over the network — consider WAL mode + `PRAGMA synchronous=NORMAL` are already set).
- **Run the server on the Mini**: `ssh jmini` and start `graphql-server` there, hitting it over Tailscale at `http://100.125.77.118:4001/graphql`.

> The migration script `scripts/migrate-postgres-to-sqlite.ts` is the one-shot path from a previous Postgres install (set `DATABASE_URL=...` as source and `SQLITE_DB_PATH=...` as destination).

## Common tasks

### Clear stale Rex build cache
```bash
rm -rf .rex/build
```

### Install deps after monorepo changes
```bash
npm install  # from repo root, handles all workspaces
```

### Publish kitchens as EPUBs (publish-kitchen skill)
`.claude/skills/publish-kitchen/SKILL.md` builds kitchens into EPUBs in the Claude Code session and pushes them to an e-reader, so the device just reads a file instead of reaching the server. The engine is `@pantry-host/shared/publish-book` (Node only), run by the CLI `packages/app/scripts/publish-book.ts` and by the MCP tool `publish_kitchen_book`:
```bash
npx tsx packages/app/scripts/publish-book.ts --list
npx tsx packages/app/scripts/publish-book.ts --kitchen bar --photos color --drive-folder "$KINDLE_DRIVE_FOLDER_ID"
```
- **Tools:** it needs pandoc 3+ and ImageMagick.
- **Where books go:** always `exports/pantry-host-<slug>.epub` (gitignored).
- **Drive:** `--drive-folder` copies the book into the Drive for desktop folder whose `com.google.drivefs.item-id#S` xattr matches, so Drive uploads it from disk.
- **Don't send big files through connectors:** the Drive and Gmail connectors take files as base64 inside the tool call, which only works for a few KB.
- **Summary:** `missingPhotos` lists each broken recipe photo link with its reason.
- **Defaults** live in `.env.local`: `GRAPHQL_URL`, `APP_URL`, `KINDLE_DRIVE_FOLDER_ID`, `KINDLE_EMAIL`.

### Build packages
```bash
cd packages/marketing && npx vite build   # → dist/
cd packages/web && npx vite build         # → dist/
```

### Shared unit tests
```bash
cd packages/shared && npm test            # tsx --test src/**/*.test.ts (node:test, no server)
```
Pure shared modules get a sibling `*.test.ts` (see `pantry-review.test.ts`). Integration tests that need the GraphQL server live in `tests/integration/` and run against the Rust binary via `npm run test:integration`.

## Gotchas

1. **Blank pages after code changes**: Stale `.rex/build`. Delete it and restart.
2. **`react is not defined` in Rex V8**: npm workspaces hoists React to root. Rex doesn't walk up. The `postinstall` symlink script in `packages/app/package.json` fixes this.
3. **SW serving stale assets**: The SW auto-purges stale Rex bundles by build hash. If you still see issues, clear the cache: `caches.delete('pantry-host-shell').then(() => location.reload())`. Test offline behavior in prod mode only (`rex build` + `rex start`).
4. **No `<Link>` in app**: Rex uses plain `<a>` tags. The web package uses React Router `<Link>`.
5. **Tailwind v4 in Rex**: Rex 0.19.2 has Tailwind v4 built in. Don't use `@apply` — use plain CSS in `globals.css`.
6. **Guest mode (app only)**: Owner = `localhost` / `127.0.0.1` / HTTPS. Guest = HTTP on any other hostname (e.g. `http://192.168.x.x:3000`). Owners see Add, Edit, Delete, Import, inactive menus, batch scan, AI generation, and the Pantry Review action bar. Guests get read-only access to active content (the review page shows findings without actions). The `isOwner()` function in `lib/isTrustedNetwork.ts` controls this. **Opt-in:** `PANTRY_TRUST_LAN=true` makes Rex (`_document.tsx`) and the Rust binary emit `<meta name="trust-lan" content="true">`, and then any `isTrustedNetwork()` host (RFC1918 LAN, `.local`, `.ts.net`, Tailscale CGNAT) is an owner too — the posture for a single-user home server and for testing on a Kindle over the home Wi-Fi. Not applicable to web package.
7. **SQLite-wasm WASM size**: ~700 KB gzipped. First load applies the schema and creates `/pantryhost.db` inside OPFS via the SAH-Pool VFS. Subsequent loads are instant. Falls back to in-memory if OPFS is unavailable (Safari private mode, sandboxed Playwright Chromium).
8. **Schema sync**: DDL lives in `@pantry-host/shared/sql/schema` — both `packages/app/lib/db.ts` and `packages/web/lib/db.ts` import the same string. **Resolver code** (`lib/schema/index.ts`) is still maintained per-package; the web copy is essentially the app's minus the `generateRecipes` mutation. Keep query/mutation surfaces in sync by hand when adding new operations. **Adding a column**: the schema is `CREATE TABLE IF NOT EXISTS` only, so existing databases (self-hosters' `pantry.db`, OPFS stores from earlier web builds) never get a column from it. Add the column to `schema.sql` + `schema.ts` *and* append `{ table, column, ddl }` to `packages/shared/src/sql/migrations.json`; the three db layers run the pending ones on boot. `tests/integration/migrations.test.ts` and `db::tests` in Rust check the contract.
9. **Rex router `query` unreliable in prod**: `useRouter().query` sometimes returns empty on dynamic routes in production builds. Always fall back to parsing `window.location.pathname` for route params (see `MenuDetailPage.tsx` for the pattern).
10. **Shared-component Tailwind classes under Rex**: as of **Rex 0.20.2**, out-of-root `@source` paths are honored — `@source "../../shared/src/components"` in `styles/globals.css` scans the sibling `packages/shared`, so utility classes used only in shared components are generated normally with **no safelist needed** (fixed via limlabs/rex#246 / PR #247). **One residual (limlabs/rex#253):** Rex's candidate tokenizer still splits on `&`, `>`, `,`, `=` (etc.) inside `[…]` — only `()` got the #248 fix — so **all `[&…]` arbitrary variants**, comma-bearing arbitrary values, and `=` attribute selectors used *only* in shared components (e.g. `[&>svg]:w-64` in `QRCodeModal`) aren't picked up by the file scan. Those stay in the small `@source inline("…")` safelist in `styles/globals.css` until #253 lands. When you add such a variant to a shared component, audit the built CSS (`grep '&>svg' packages/app/.rex/build/client/globals-*.css`) and extend the inline safelist if missing. (History: 0.20.0 ignored out-of-root `@source` entirely — bare path, trailing slash, and `**/*.{ts,tsx}` glob all failed — so the *whole* shared-only class set had to be safelisted.)
11. **Rex SSR hook-state bug (local dev, Rex 0.20.0)**: a known regression can make every SSR route fail with `TypeError: Cannot read properties of null (reading 'useState')` — React resolves to null. Not caused by user code; reproduces at pristine `HEAD`. The pm2 prod build on the Mini is unaffected. Workaround: clear `.rex/build`, `npm install`, restart. If persistent, rebuild from a clean worktree.
12. **Adding a new shared component or module**: register it in `packages/shared/package.json` `exports` explicitly — Rex resolves shared modules through the exports map. After adding, stop the Rex dev server, clear `packages/app/.rex/build`, and restart. Hot-reload doesn't pick up new exports. The package is `"type": "module"`; keep it that way. Without it `tsx` compiles these files as CommonJS, and on Node 22 the MCP server's named imports from `@pantry-host/shared/*` fail at startup ("does not provide an export named …").
13. **`#stage` hash convention**: every internal link should end with `#stage` unless a specific anchor is intended. Both packages' Layout/shell wire the main content region as `<main id="stage">` and handle the hash scroll on route change. New internal links without `#stage` will appear to work but skip the intended scroll behavior.

    **Render `<main id="stage">` synchronously on the first render**, not behind a state-dependent gate. Rex's SSR returns an empty document in dev (gotcha #11), so the browser has no `#stage` to anchor to on first paint; `_app.tsx`'s mount-effect retries at 300ms to compensate. If your page's first render is `null` (e.g. while parsing URL params via `useEffect`) or a `<div>` wrapper, the hash anchor doesn't exist when the workaround fires and the user sees a flash of pre-scroll content — typically the full-viewport hero `<header>` (Nav's `min-h-[100svh]` on narrow widths) — before the page snaps. **Route wrappers should own `<main id="stage" className="max-sm:min-h-screen">` as their outermost element**, with conditional inner content. The web Layout already provides this wrapper, so this only matters for app-package pages. See `packages/app/pages/import/mealdb/[idMeal].tsx` for the pattern.
14. **`data-bsky-card` marker**: every Bluesky feed card (recipes and menus, both browse and bulk modes) carries `data-bsky-card`. The Load more button's focus-management effect queries `[data-bsky-card]` to find the first newly-appended card after React paints so keyboard focus lands there. Don't rename or forget to add this on new feed layouts.
15. **`data-requires-js` + `data-hydrated`**: `_app.tsx` sets `data-hydrated` on `<html>` once React mounts. In browsers that get the lite fallback, `html:not([data-hydrated])` hides `button[type="button"]`, `[role="combobox"]`, `[role="radiogroup"]` and anything marked `data-requires-js` — controls that do nothing until JS runs. When you add a JS-only control or region (a search box, a filter group, an action panel, a link whose `href` JS fills in), give the wrapper `data-requires-js`. Native forms and plain links need nothing. The inverse is `data-no-js`: a no-JS stand-in (e.g. the footer's `?theme=` links next to the React theme buttons). Each package's `globals.css` hides it in a layered rule, which Chrome 80-era browsers drop, so they see it; lite.css hides it again once React hydrates. With the legacy bundles (gotcha #19) the Kindle does hydrate, a second or so after the page appears, so these controls show up there too and need lite.css styling.
16. **Rex SSR has no ICU**: Rex's V8 isolate is built without ICU data, so `localeCompare`, `Intl.*` and `toLocale*String` throw `RangeError: Internal error. Icu error.` during a server render and the page becomes "Internal Server Error". Any sort/format that runs while rendering a server-seeded page must avoid them — use `compareText` from `@pantry-host/shared/compare-text` (see also the Intl-free date formatter in `RecipeDetailPage.tsx`).
17. **Rex SSR doesn't know the URL**: `useRouter().asPath` doesn't carry the request path during SSR, so `useKitchen()` would resolve `home` on `/kitchens/:slug/…`. `getPageData` returns `kitchen` in pageProps and `_app` passes it to `KitchenProvider`; pages without a `getServerSideProps` still resolve `home` on the server.
18. **Rex drops `_document.tsx`'s `<body>` children**: it renders the `<Head>` (meta tags, links) but not anything else inside `<body>`, so an inline `<script>` there never reaches the page. Put pre-paint inline scripts at the top of `_app.tsx`'s tree instead (that's where `THEME_INIT_SCRIPT` lives). React won't execute them on client-side renders, so the Rust SPA shell inlines its own copy.
19. **Legacy bundles for the Kindle**: `npm run build` in `packages/app` runs `rex build`, then `scripts/build-legacy.ts`, which writes an esbuild-lowered copy of every client bundle to `.rex/build/client/legacy/` (target `chrome75`: the Kindle's Silk claims Chromium 80, but an on-device probe puts its JS engine at about Chromium 75: no `?.`, `??` or `Promise.allSettled`). The inline loader `@pantry-host/shared/legacy-boot` loads that copy only when the regular bundles didn't run, so current browsers never fetch it. Build with `npm run build`, not a bare `rex build`, or legacy browsers drop back to the server-rendered page and the Rust shell (no server HTML) shows nothing. Syntax is lowered automatically; **runtime APIs are not**: on the reading pages (recipes, menus, cookware, pantry, grocery list, settings), don't call anything newer than Chromium 79 (`Promise.allSettled`, `Array.prototype.at`, `structuredClone`, `Object.hasOwn`, `String.prototype.replaceAll`, …) without a guard, or add a guarded polyfill to `legacy-boot.json` (it covers `AbortSignal.timeout` and `Promise.allSettled`). `tests/integration/legacy-build.test.ts` checks the syntax, and fails when a bundle the Kindle can reach calls a known-missing API that has no polyfill (the list is in the test); anything else new needs an on-device check.
20. **Declared-but-unsupplied GraphQL variables differ between servers**: clients keep fixed operation strings that declare every variable (`$expiresAt: String`, `$dryRun: Boolean`) and omit the unused ones from `variables`. graphql-js (Node app, web PWA) treats that argument as not provided, so Pothos defaults apply and `args.x === undefined`. async-graphql (Rust) coerces it to **null**, so a non-`Option` arg with `#[graphql(default)]` rejects it ("Expected input type Boolean, found null") and `MaybeUndefined` reads `Null`. In Rust resolvers take `Option<T>` and apply defaults in code, and for keep-vs-clear semantics use `MaybeUndefined` plus `arg_omitted_via_variable(ctx, "name")` (`graphql/ingredient.rs`), which checks whether the argument was bound to a variable the request didn't send. `tests/integration/ingredients.test.ts` ("keeps expiresAt when omitted") and the `cookRecipe` tests pin this.
21. **A query gets 4 seconds, and a Pi Zero W is about 30× slower than a laptop**: the app's `gql()` (`lib/gql.ts`) aborts a query after 4 s (a mutation after 60 s) and then marks the API offline, so that an unreachable home server is noticed quickly. A query that reads every recipe can be instant in local testing and time out on a Pi: "Ingredients on hand" took 8 s there, because `groceryIngredients` looked a recipe up by title once per ingredient line and each lookup read the whole recipes table (fixed by `idx_recipes_title_lower`). Time list-wide queries against a Pi before shipping, keep per-row lookups on an index, and for a query that is heavy by design pass `{ timeout }` as `gql`'s third argument (the web tier's `gql` runs in the page and has no timeout). An index goes in both schema copies and needs no `migrations.json` entry: `CREATE INDEX IF NOT EXISTS` runs on every boot, so existing databases get it.
22. **No WebP variants — `image-webp` is lossless-only**: the `image` crate's `webp` feature is backed by `image-webp`, whose encoder supports *lossless* encoding only (`EncoderParams` has one field, `use_predictor_transform`; there is no quality setting). On photographs that makes the WebP far larger than the JPEG it is supposed to beat — measured on a Pi Zero W, `-400.webp` was 118,082 B against 20,819 B for `-400.jpg`, where sharp's lossy q80 produced 13,706 B. Because `<picture>` listed the WebP `<source>` first and a winning source is never re-evaluated against the `<img>`, every modern browser fetched the largest file on offer. Since the Rust binary serves production on both the Mini and the Pi, this hit every upload after the 2026-06-07 Node→Rust migration. WebP is therefore generated by **neither** pipeline (`packages/server/src/image.rs`, `packages/app/lib/image-server.ts`) and emitted by **neither** the markup (`ResponsiveImage.tsx`) nor `getResponsiveProps` (`lib/image.ts`) — the variant count is 6, not 9. Don't "fix the quality": there is no knob. Restoring WebP means a lossy encoder (libwebp bindings), which puts a C dependency in the ARMv6 cross-build that `packages/server/Cargo.toml` deliberately avoids. A unit test in `image.rs` asserts no `.webp` is written. Note `process-existing-uploads.ts` uses `{uuid}-800.jpg` as its already-processed sentinel — it was `-800.webp`, which would have re-processed every upload forever once WebP stopped being written.
