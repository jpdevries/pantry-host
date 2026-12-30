/**
 * feed.pantryhost.app — AT Protocol recipe indexer
 *
 * Subscribes to Jetstream (Bluesky's filtered JSON view of the AT Protocol
 * firehose) for exchange.recipe.* records and keeps a copy of each one, so
 * clients can page through a single feed.
 *
 * Replaces the Cloudflare Worker + Cron approach that scraped
 * recipe.exchange. Now fully independent.
 *
 * API: GET  /api/handles  → JSON array of active recipe publishers
 *      GET  /api/recipes  → the feed, most recently shared first; with
 *                           ?q=… a search across every record
 *      GET  /health       → 200 { status: 'ok' } while events flow;
 *                           500 { status: 'stalled' } when the stream
 *                           has gone quiet (Fly's check restarts us)
 *      POST /api/backfill?did=… → pull a publisher's exchange.recipe.*
 *                           records straight from their PDS (recovers
 *                           records published while the indexer was down)
 */

import express from 'express';
import Database from 'better-sqlite3';
import { lookupPluByName, lookupPluByCode, isPluCode } from './plu';

const PORT = parseInt(process.env.PORT || '3002', 10);
const DB_PATH = process.env.DB_PATH || './data/registry.db';
const JETSTREAM_URL = process.env.JETSTREAM_URL || 'wss://jetstream.us-east.bsky.network';
const LEXICON_RECIPE = 'exchange.recipe.recipe';
const LEXICON_COLLECTION = 'exchange.recipe.collection';

// ── Database ─────────────────────────────────────────────────

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS recipe_publishers (
    did TEXT PRIMARY KEY,
    handle TEXT NOT NULL,
    recipe_count INTEGER DEFAULT 0,
    first_seen TEXT DEFAULT (datetime('now')),
    last_seen TEXT DEFAULT (datetime('now'))
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS jetstream_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    time_us INTEGER NOT NULL
  )
`);
// The older `cursor` table holds a relay sequence number. Jetstream numbers
// its events differently, so that value means nothing here; the table is left
// alone so the previous release can still be rolled back to.

// ── Full record cache (added for /api/recipes aggregation) ──
// Stores the full exchange.recipe.* record body so clients can paginate a
// single server-side feed instead of fanning out to every publisher's PDS.
// On a delete event we hard-delete the row to mirror the upstream.
db.exec(`
  CREATE TABLE IF NOT EXISTS recipes (
    at_uri TEXT PRIMARY KEY,
    did TEXT NOT NULL,
    collection TEXT NOT NULL,
    rkey TEXT NOT NULL,
    cid TEXT NOT NULL,
    value TEXT NOT NULL,
    name TEXT,
    created_at TEXT NOT NULL,
    indexed_at TEXT DEFAULT (datetime('now'))
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS recipes_did_idx ON recipes(did)`);
db.exec(`CREATE INDEX IF NOT EXISTS recipes_name_idx ON recipes(name)`);

// Add `inactive` column to publishers (idempotent — ignored if already present).
try {
  db.exec(`ALTER TABLE recipe_publishers ADD COLUMN inactive INTEGER DEFAULT 0`);
} catch { /* column already exists */ }

// ── Feed order ───────────────────────────────────────────────
// The feed is sorted by when a record was last shared. `createdAt` is when the
// recipe was first written, often long before it was published, so sorting by
// it buried newly shared recipes hundreds of places down.

/**
 * When a record was last shared: `updatedAt`, which publishers set each time
 * they write the record, or `createdAt` if that is later or the only one.
 * Always the same ISO format, because the feed compares these as text, and
 * never in the future, so a wrong date can't hold the top of the feed.
 */
function sharedAtOf(record: Record<string, unknown>): string {
  const now = Date.now();
  const dates = [record.updatedAt, record.createdAt]
    .map((d) => (typeof d === 'string' ? Date.parse(d) : NaN))
    .filter((t) => !Number.isNaN(t));
  return new Date(dates.length ? Math.min(Math.max(...dates), now) : now).toISOString();
}

try {
  db.exec(`ALTER TABLE recipes ADD COLUMN shared_at TEXT`);
} catch { /* column already exists */ }
// Fill in rows stored by a release that didn't have the column.
db.transaction(() => {
  const rows = db.prepare(`SELECT at_uri, value FROM recipes WHERE shared_at IS NULL`)
    .all() as Array<{ at_uri: string; value: string }>;
  const fill = db.prepare(`UPDATE recipes SET shared_at = ? WHERE at_uri = ?`);
  for (const row of rows) fill.run(sharedAtOf(JSON.parse(row.value)), row.at_uri);
  if (rows.length) console.log(`[db] set shared_at on ${rows.length} records`);
})();
db.exec(`CREATE INDEX IF NOT EXISTS recipes_collection_shared_idx ON recipes(collection, shared_at DESC, at_uri DESC)`);
db.exec(`DROP INDEX IF EXISTS recipes_collection_created_idx`);

const getCursor = db.prepare('SELECT time_us FROM jetstream_cursor WHERE id = 1');
const setCursorStmt = db.prepare(
  'INSERT INTO jetstream_cursor (id, time_us) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET time_us = excluded.time_us'
);
// Third parameter: how much to add to a known publisher's count.
const upsertStmt = db.prepare(`
  INSERT INTO recipe_publishers (did, handle, recipe_count, last_seen)
  VALUES (?, ?, 1, datetime('now'))
  ON CONFLICT(did) DO UPDATE SET
    handle = excluded.handle,
    recipe_count = recipe_count + ?,
    last_seen = datetime('now')
`);
const decrementStmt = db.prepare(`
  UPDATE recipe_publishers
  SET recipe_count = MAX(0, recipe_count - 1), last_seen = datetime('now')
  WHERE did = ?
`);

// ── Prepared statements for the recipes table ──
const upsertRecipeStmt = db.prepare(`
  INSERT INTO recipes (at_uri, did, collection, rkey, cid, value, name, created_at, shared_at, indexed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  ON CONFLICT(at_uri) DO UPDATE SET
    cid = excluded.cid,
    value = excluded.value,
    name = excluded.name,
    created_at = excluded.created_at,
    shared_at = excluded.shared_at,
    indexed_at = datetime('now')
`);
const recipeExistsStmt = db.prepare(`SELECT 1 FROM recipes WHERE at_uri = ?`);
const deleteRecipeStmt = db.prepare(`DELETE FROM recipes WHERE at_uri = ?`);
const deleteRecipesByDidStmt = db.prepare(`DELETE FROM recipes WHERE did = ?`);
const setPublisherInactiveStmt = db.prepare(
  `UPDATE recipe_publishers SET inactive = ? WHERE did = ?`,
);
const getPublisherStmt = db.prepare(`SELECT inactive FROM recipe_publishers WHERE did = ?`);

// ── Search index ─────────────────────────────────────────────
// Full-text index over every record, keyed by its rowid in `recipes`. Kept in
// memory and rebuilt at startup, so it can't drift from the table and a
// rollback has nothing to undo. It holds the index only, not a second copy of
// the text: about 6 MB for 4,300 records, built in 0.2 s on half a CPU.
//
// `porter` matches word forms ("tomatoes" finds "tomato"), and accents are
// ignored.
db.pragma('temp_store = MEMORY');
db.exec(`
  CREATE VIRTUAL TABLE temp.recipe_search USING fts5(
    name, tags, description, ingredients,
    content='', contentless_delete=1,
    tokenize="porter unicode61 remove_diacritics 2"
  )
`);
const indexRecordStmt = db.prepare(`
  INSERT OR REPLACE INTO temp.recipe_search (rowid, name, tags, description, ingredients)
  VALUES (?, ?, ?, ?, ?)
`);
const unindexRecordStmt = db.prepare(
  `DELETE FROM temp.recipe_search WHERE rowid IN (SELECT rowid FROM recipes WHERE at_uri = ?)`,
);
const unindexDidStmt = db.prepare(
  `DELETE FROM temp.recipe_search WHERE rowid IN (SELECT rowid FROM recipes WHERE did = ?)`,
);
const recipeRowidStmt = db.prepare(`SELECT rowid FROM recipes WHERE at_uri = ?`);

const strings = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string');

/** Lexicon tokens as words: `exchange.recipe.defs#dietGlutenFree` → `Gluten Free`. */
const tagWords = (tag: string) =>
  tag
    .replace(/^.*#/, '')
    .replace(/^(diet|category|cuisine|cookingMethod)(?=[A-Z])/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ');

function indexRecord(rowid: number, record: Record<string, unknown>) {
  const tags = [
    record.keywords, record.recipeCategory, record.recipeCuisine,
    record.cookingMethod, record.suitableForDiet,
  ].flatMap(strings).map(tagWords);
  indexRecordStmt.run(
    rowid,
    strings(record.name).join(' '),
    // One per line, so words of neighbouring entries stay apart.
    tags.join('\n'),
    strings(record.text).join(' '),
    strings(record.ingredients).join('\n'),
  );
}

db.transaction(() => {
  const started = Date.now();
  let count = 0;
  const page = db.prepare(`SELECT rowid, value FROM recipes WHERE rowid > ? ORDER BY rowid LIMIT 200`);
  for (let last = 0; ; ) {
    const rows = page.all(last) as Array<{ rowid: number; value: string }>;
    if (!rows.length) break;
    for (const row of rows) indexRecord(row.rowid, JSON.parse(row.value));
    count += rows.length;
    last = rows[rows.length - 1].rowid;
  }
  console.log(`[search] indexed ${count} records in ${Date.now() - started} ms`);
})();

/** Store a record, or its new version, in the table and the search index. */
const storeRecord = db.transaction((
  atUri: string, did: string, collection: string, rkey: string, cid: string,
  record: Record<string, unknown>,
) => {
  upsertRecipeStmt.run(
    atUri, did, collection, rkey, cid,
    JSON.stringify(record),
    typeof record.name === 'string' ? record.name : null,
    typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
    sharedAtOf(record),
  );
  indexRecord((recipeRowidStmt.get(atUri) as { rowid: number }).rowid, record);
});

/** Returns whether there was a record to remove. */
const removeRecord = db.transaction((atUri: string) => {
  unindexRecordStmt.run(atUri);
  return deleteRecipeStmt.run(atUri).changes > 0;
});

const removeRecordsByDid = db.transaction((did: string) => {
  unindexDidStmt.run(did);
  deleteRecipesByDidStmt.run(did);
});

// ── DID → PDS + handle resolution ────────────────────────────
//
// Every XRPC call must land on the author's authoritative PDS, not
// bsky.social. This indexer duplicates the resolver from
// packages/shared/src/atproto-pds.ts (different workspace; different
// bundling target — we avoid the cross-package import).

const TTL_MS = 60 * 60 * 1000;
interface IdentityCacheEntry { pds: string; handle: string; expires: number; }
const identityCache = new Map<string, IdentityCacheEntry>();

const FALLBACK_PDS = 'https://bsky.social';
// The event that needs a lookup holds the resume cursor until it is done,
// so a lookup that never answers must give up.
const LOOKUP_TIMEOUT_MS = 10_000;

async function fetchDidDocument(did: string): Promise<{ service?: Array<{ id: string; type: string; serviceEndpoint: string }> } | null> {
  try {
    if (did.startsWith('did:plc:')) {
      const res = await fetch(`https://plc.directory/${encodeURIComponent(did)}`, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
      if (!res.ok) return null;
      return await res.json();
    }
    if (did.startsWith('did:web:')) {
      const rest = did.slice('did:web:'.length);
      const parts = rest.split(':').map(decodeURIComponent);
      const host = parts[0];
      const path = parts.slice(1).join('/');
      const url = path ? `https://${host}/${path}/did.json` : `https://${host}/.well-known/did.json`;
      const res = await fetch(url, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
      if (!res.ok) return null;
      return await res.json();
    }
    return null;
  } catch { return null; }
}

async function resolveIdentity(did: string): Promise<IdentityCacheEntry> {
  const now = Date.now();
  const cached = identityCache.get(did);
  if (cached && cached.expires > now) return cached;

  const doc = await fetchDidDocument(did);
  const svc = doc?.service?.find((s) => s.id === '#atproto_pds' || s.id.endsWith('#atproto_pds'));
  const pds = (svc?.type === 'AtprotoPersonalDataServer' ? svc.serviceEndpoint.replace(/\/$/, '') : null) || FALLBACK_PDS;

  let handle = did;
  try {
    const res = await fetch(`${pds}/xrpc/com.atproto.repo.describeRepo?repo=${encodeURIComponent(did)}`, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (res.ok) handle = ((await res.json()) as { handle?: string }).handle || did;
  } catch {}

  const entry: IdentityCacheEntry = { pds, handle, expires: now + TTL_MS };
  identityCache.set(did, entry);
  return entry;
}

async function resolveHandle(did: string): Promise<string> {
  return (await resolveIdentity(did)).handle;
}

async function resolvePds(did: string): Promise<string> {
  return (await resolveIdentity(did)).pds;
}

// ── Jetstream subscription ───────────────────────────────────
//
// Jetstream filters on Bluesky's side, so we receive the recipe commits and
// nothing else. The raw relay firehose sends every event on the network
// (about 440 a second), more than the small machine this runs on can decode.
//
// Protocol: https://bsky.network/docs/jetstream

interface JetstreamEvent {
  $type: string;
  did: string;
  /** When Jetstream saw the event, ISO 8601 with microseconds. */
  time: string;
  // commit
  operation?: 'create' | 'update' | 'delete';
  collection?: string;
  rkey?: string;
  cid?: string;
  record?: Record<string, unknown>;
  // account
  account?: { active: boolean; status?: string };
  // info
  name?: string;
  message?: string;
}

const EVENT_TYPE = 'network.bsky.jetstream.subscribeEvents';
let eventsProcessed = 0;
let recipesFound = 0;
// When the last event arrived, for /health. Starts at boot, so a fresh start
// isn't reported as stalled before the first one. A reconnect does not reset
// it: being refused over and over has to show up as stalled.
let lastEventAt = Date.now();
let lastConnectAt = 0;
// Resume position: the time (unix microseconds) of the last event handled.
// `savedTimeUs` is the copy on disk.
let lastTimeUs: number | undefined;
let savedTimeUs: number | undefined;
let pendingEvents = 0;
let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let failedConnects = 0;
let shuttingDown = false;

// Recipe commits are rare (hours can pass without one), so silence on them
// alone proves nothing. We also ask for account events, which cover the whole
// network and arrive about once a second: 90s without one means the socket is
// dead, not idle. They keep the resume position moving, too.
const STALE_MS = 90_000;
const WATCHDOG_INTERVAL_MS = 30_000;
const CURSOR_SAVE_INTERVAL_MS = 5_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
// Resume a little before the last handled event. Replays are harmless: every
// write here gives the same result the second time.
const RESUME_OVERLAP_US = 5_000_000;
// Jetstream keeps 36 hours. A first start asks for all of it.
const LOOKBACK_US = 36 * 60 * 60 * 1_000_000;

function saveCursor() {
  if (lastTimeUs && lastTimeUs !== savedTimeUs) {
    setCursorStmt.run(lastTimeUs);
    savedTimeUs = lastTimeUs;
  }
}

function subscribeUrl(cursorUs: number): string {
  const url = new URL(`/xrpc/${EVENT_TYPE}`, JETSTREAM_URL);
  for (const c of [LEXICON_RECIPE, LEXICON_COLLECTION]) url.searchParams.append('collections', c);
  for (const k of ['commit', 'account']) url.searchParams.append('kinds', k);
  // A time, not a sequence number. Jetstream refuses the connection when a
  // sequence number is older than what it keeps, but starts a time that is
  // too old at its oldest event.
  url.searchParams.set('cursor', String(cursorUs));
  return url.href;
}

async function handleCommit(event: JetstreamEvent) {
  const { did, collection, rkey, operation } = event;
  if (collection !== LEXICON_RECIPE && collection !== LEXICON_COLLECTION) return;
  if (!rkey) return;
  const atUri = `at://${did}/${collection}/${rkey}`;

  if (operation === 'delete') {
    // Only count a delete that removed a row: a resume can replay it.
    if (removeRecord(atUri)) {
      decrementStmt.run(did);
      console.log(`[jetstream] deleted ${atUri}`);
    }
    return;
  }

  const { record, cid } = event;
  if (!record || !cid) {
    console.warn(`[jetstream] ${operation} without record body: ${atUri}`);
    return;
  }
  const handle = await resolveHandle(did);
  // Count a record once, not again for each edit or replay.
  const isNew = !recipeExistsStmt.get(atUri);
  storeRecord(atUri, did, collection, rkey, cid, record);
  upsertStmt.run(did, handle, isNew ? 1 : 0);
  recipesFound++;
  console.log(`[jetstream] ${operation} ${atUri}`);
}

async function handleAccount(event: JetstreamEvent) {
  const { did, account } = event;
  // Account events cover the whole network; only our publishers matter.
  const publisher = getPublisherStmt.get(did) as { inactive: number | null } | undefined;
  if (!publisher || !account) return;

  if (account.active === false) {
    // Takedown/deactivation: hide publisher + remove their records.
    setPublisherInactiveStmt.run(1, did);
    removeRecordsByDid(did);
    console.log(`[jetstream] account ${account.status ?? 'inactive'}: ${did}`);
  } else if (account.active === true && publisher.inactive) {
    setPublisherInactiveStmt.run(0, did);
    console.log(`[jetstream] account reactivated: ${did}`);
    // Their records went when the account did, so fetch them again.
    await backfillRecordsForDid(did, LEXICON_RECIPE);
    await backfillRecordsForDid(did, LEXICON_COLLECTION);
  }
}

function connectJetstream() {
  const saved = (getCursor.get() as { time_us: number } | undefined)?.time_us;
  const cursorUs = saved ? saved - RESUME_OVERLAP_US : Date.now() * 1000 - LOOKBACK_US;
  console.log(
    `[jetstream] connecting, from ${new Date(cursorUs / 1000).toISOString()}${saved ? '' : ' (first start)'}`,
  );
  reconnectTimer = undefined;
  lastConnectAt = Date.now();

  const ws = new WebSocket(subscribeUrl(cursorUs), ['xrpc.v1.json']);
  socket = ws;
  // Events are handled one at a time, in order, so the resume position never
  // passes one that is still waiting.
  let queue = Promise.resolve();
  let sawFirst = false;

  ws.onmessage = ({ data }) => {
    if (socket !== ws) return;
    lastEventAt = Date.now();
    let event: JetstreamEvent;
    try {
      event = JSON.parse(String(data)).payload;
    } catch {
      console.error('[jetstream] unreadable message:', String(data).slice(0, 200));
      return;
    }
    if (event?.$type === `${EVENT_TYPE}#info`) {
      console.warn(`[jetstream] ${event.name}: ${event.message}`);
      return;
    }
    pendingEvents++;
    queue = queue.then(async () => {
      try {
        // A connection we already replaced must not move the position.
        if (socket !== ws) return;
        if (event.$type === `${EVENT_TYPE}#commit`) await handleCommit(event);
        else if (event.$type === `${EVENT_TYPE}#account`) await handleAccount(event);
      } catch (err) {
        console.error(`[jetstream] failed to handle an event from ${event?.did}:`, err);
      } finally {
        pendingEvents--;
      }
      if (socket !== ws) return;
      eventsProcessed++;
      const timeUs = Date.parse(event?.time) * 1000;
      if (!timeUs) return;
      if (!sawFirst) {
        sawFirst = true;
        failedConnects = 0;
        console.log(`[jetstream] first event is from ${event.time}`);
      }
      lastTimeUs = timeUs;
    });
  };
  // Some Node 22 releases report a refused connection with `error` alone and no
  // `close`, so either one reconnects. Whichever comes second is ignored.
  ws.onerror = (e) => {
    if (socket === ws) reconnect((e as { message?: string }).message || 'connection failed');
  };
  ws.onclose = (e) => {
    if (socket === ws) reconnect(`closed (${e.code}${e.reason ? ` ${e.reason}` : ''})`);
  };
}

/** Drop the current connection and resume from the last handled event. */
function reconnect(reason: string) {
  if (shuttingDown) return;
  const old = socket;
  // Detach first so the old connection can no longer move the position.
  socket = null;
  saveCursor();
  old?.close();
  const delay = Math.min(1000 * 2 ** failedConnects++, MAX_RECONNECT_DELAY_MS);
  console.warn(`[jetstream] ${reason}, reconnecting in ${delay / 1000}s`);
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connectJetstream, delay);
}

function startJetstream() {
  connectJetstream();
  setInterval(saveCursor, CURSOR_SAVE_INTERVAL_MS).unref();

  // Watchdog — a websocket can die without an error or close event ever
  // reaching us (observed in prod: index went stale for 3 weeks while
  // /health kept saying ok).
  setInterval(() => {
    if (reconnectTimer) return; // already waiting to try again
    const quietMs = Date.now() - Math.max(lastEventAt, lastConnectAt);
    if (quietMs >= STALE_MS) reconnect(`no events for ${Math.round(quietMs / 1000)}s`);
  }, WATCHDOG_INTERVAL_MS).unref();

  const shutdown = (signal: string) => {
    shuttingDown = true;
    socket = null;
    saveCursor();
    console.log(
      `[jetstream] ${signal} received, position saved: ${lastTimeUs ? new Date(lastTimeUs / 1000).toISOString() : '(none)'}`,
    );
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// ── One-time backfill ───────────────────────────────────────
// On first deploy with the new `recipes` table, pull existing records for
// every known publisher. Idempotent: skips DIDs that already have any rows.

const countRecipesByDidStmt = db.prepare(
  `SELECT COUNT(*) as n FROM recipes WHERE did = ?`,
);
const listPublisherDidsStmt = db.prepare(
  `SELECT did FROM recipe_publishers WHERE inactive = 0 OR inactive IS NULL`,
);

async function backfillRecordsForDid(did: string, collection: string) {
  const pds = await resolvePds(did);
  let cursor: string | undefined;
  let fetched = 0;
  do {
    const params = new URLSearchParams({
      repo: did,
      collection,
      limit: '100',
    });
    if (cursor) params.set('cursor', cursor);
    const url = `${pds}/xrpc/com.atproto.repo.listRecords?${params}`;
    const res = await fetch(url);
    if (!res.ok) {
      console.warn(`[backfill] listRecords failed for ${did}/${collection}: ${res.status}`);
      return fetched;
    }
    const body = (await res.json()) as {
      records?: Array<{ uri: string; cid: string; value: Record<string, unknown> }>;
      cursor?: string;
    };
    for (const r of body.records ?? []) {
      try {
        const atUri = r.uri;
        // Parse rkey from at://did/collection/rkey
        const m = atUri.match(/^at:\/\/[^/]+\/[^/]+\/(.+)$/);
        const rkey = m?.[1] ?? '';
        storeRecord(atUri, did, collection, rkey, r.cid, r.value);
        fetched++;
      } catch (err) {
        console.error(`[backfill] failed to store ${r.uri}:`, err);
      }
    }
    cursor = body.cursor;
  } while (cursor);
  return fetched;
}

async function startBackfill() {
  const dids = (listPublisherDidsStmt.all() as Array<{ did: string }>).map((r) => r.did);
  if (dids.length === 0) {
    console.log('[backfill] no publishers yet — skipping');
    return;
  }
  console.log(`[backfill] checking ${dids.length} publishers for missing records…`);
  let totalFetched = 0;
  let didsProcessed = 0;
  for (const did of dids) {
    const { n } = countRecipesByDidStmt.get(did) as { n: number };
    if (n > 0) continue; // already have records for this DID
    try {
      const recipes = await backfillRecordsForDid(did, LEXICON_RECIPE);
      const collections = await backfillRecordsForDid(did, LEXICON_COLLECTION);
      totalFetched += recipes + collections;
      didsProcessed++;
      if (recipes + collections > 0) {
        console.log(`[backfill] ${did}: ${recipes} recipes + ${collections} collections`);
      }
    } catch (err) {
      console.error(`[backfill] error for ${did}:`, err);
    }
  }
  console.log(`[backfill] done: ${totalFetched} records across ${didsProcessed} publishers`);
}

// ── HTTP API ─────────────────────────────────────────────────

const app = express();

app.use((_req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

app.get('/health', (_req, res) => {
  // Account events arrive about once a second network-wide. Report 500
  // when stalled so Fly's 30s health check surfaces the wedge instead of
  // masking it.
  const secondsSinceLastEvent = Math.round((Date.now() - lastEventAt) / 1000);
  const stalled = Date.now() - lastEventAt > STALE_MS;
  res.status(stalled ? 500 : 200).json({
    status: stalled ? 'stalled' : 'ok',
    service: 'feed.pantryhost.app',
    eventsProcessed,
    recipesFound,
    secondsSinceLastEvent,
    // Time of the last handled event and how far behind now that is, so
    // falling behind shows up here and not as missing recipes.
    cursor: lastTimeUs ? new Date(lastTimeUs / 1000).toISOString() : null,
    secondsBehind: lastTimeUs ? Math.max(0, Math.round((Date.now() - lastTimeUs / 1000) / 1000)) : null,
    pendingEvents,
  });
});

const listHandles = db.prepare(
  `SELECT did, handle, recipe_count FROM recipe_publishers
   WHERE recipe_count > 0 AND (inactive = 0 OR inactive IS NULL)
   ORDER BY recipe_count DESC`,
);

app.get('/api/handles', (_req, res) => {
  const rows = listHandles.all();
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.json(rows);
});

// ── On-demand backfill ───────────────────────────────────────
// Recovers records published while the indexer was down: pulls a DID's
// exchange.recipe.* records straight from their PDS and upserts them.
// Safe to expose publicly — it can only index real records that already
// exist on the DID's own PDS, which is exactly what the subscription does
// anyway. Per-DID cooldown keeps us from hammering anyone's PDS.

const backfillCooldown = new Map<string, number>();
const BACKFILL_COOLDOWN_MS = 60_000;

app.post('/api/backfill', async (req, res) => {
  const did = typeof req.query.did === 'string' ? req.query.did.trim() : '';
  if (!/^did:(plc:[a-z2-7]+|web:[A-Za-z0-9.%:-]+)$/.test(did)) {
    res.status(400).json({ error: 'did query param required (did:plc:… or did:web:…)' });
    return;
  }
  const last = backfillCooldown.get(did) ?? 0;
  if (Date.now() - last < BACKFILL_COOLDOWN_MS) {
    res.status(429).json({ error: 'backfill for this DID ran recently — try again in a minute' });
    return;
  }
  backfillCooldown.set(did, Date.now());

  try {
    // Ensure a publisher row exists — /api/recipes JOINs on it, so
    // backfilled records for an unknown DID would otherwise be invisible.
    const handle = await resolveHandle(did);
    upsertStmt.run(did, handle, 1);
    const recipes = await backfillRecordsForDid(did, LEXICON_RECIPE);
    const collections = await backfillRecordsForDid(did, LEXICON_COLLECTION);
    console.log(`[backfill] on-demand ${did} (@${handle}): ${recipes} recipes + ${collections} collections`);
    res.json({ did, handle, recipes, collections });
  } catch (err) {
    console.error(`[backfill] on-demand error for ${did}:`, err);
    res.status(502).json({ error: 'backfill failed' });
  }
});

// ── PLU lookup ───────────────────────────────────────────────────
// Static IFPS dataset bundled in the container (plu-codes.json).
// Resolves produce names to PLU candidates. Supports repeated
// `name` query params for batching. Response shape is stable so
// the self-hosted Rex route at `:3000/api/plu` returns the same
// JSON — clients can swap the base URL.

app.get('/api/plu', (req, res) => {
  // Accept ?name=banana&name=apple, ?name=banana alone, or ?code=4011.
  const rawNames = req.query.name;
  const rawCode = typeof req.query.code === 'string' ? req.query.code : undefined;

  if (rawCode) {
    if (!isPluCode(rawCode)) {
      return res.status(400).json({ error: 'code must be a 4- or 5-digit PLU' });
    }
    const hit = lookupPluByCode(rawCode);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.json({ code: rawCode, record: hit?.record ?? null, organic: hit?.organic ?? false });
  }

  // Accept both repeated `?name=a&name=b` (Express array form) and
  // `?name=a,b,c` (comma-delimited fallback). Matches the app route.
  const collected = Array.isArray(rawNames)
    ? rawNames.filter((n): n is string => typeof n === 'string')
    : typeof rawNames === 'string'
    ? [rawNames]
    : [];
  const names = collected
    .flatMap((v) => v.split(','))
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (!names.length) {
    return res.status(400).json({ error: 'name or code query param required' });
  }
  const results = names.map((query) => ({ query, candidates: lookupPluByName(query) }));
  // Data is effectively static (annual refresh at most). A day of
  // edge/browser cache is fine; clients that want fresh bytes can
  // busting with a version query param.
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.json({ results });
});

// ── Aggregated recipes feed ────────────────────────────────────
// Single endpoint returning full record bodies across all publishers so
// clients don't have to fan out to each PDS. Most recently shared first,
// cursor-paginated.

const listRecipesFirstPageStmt = db.prepare(`
  SELECT r.at_uri, r.did, p.handle, r.collection, r.rkey, r.cid, r.value, r.created_at, r.shared_at
  FROM recipes r
  JOIN recipe_publishers p ON p.did = r.did
  WHERE r.collection = ?
    AND (p.inactive = 0 OR p.inactive IS NULL)
  ORDER BY r.shared_at DESC, r.at_uri DESC
  LIMIT ?
`);

const listRecipesPagedStmt = db.prepare(`
  SELECT r.at_uri, r.did, p.handle, r.collection, r.rkey, r.cid, r.value, r.created_at, r.shared_at
  FROM recipes r
  JOIN recipe_publishers p ON p.did = r.did
  WHERE r.collection = ?
    AND (p.inactive = 0 OR p.inactive IS NULL)
    AND (r.shared_at < ? OR (r.shared_at = ? AND r.at_uri < ?))
  ORDER BY r.shared_at DESC, r.at_uri DESC
  LIMIT ?
`);

interface FeedRow {
  at_uri: string; did: string; handle: string; collection: string; rkey: string;
  cid: string; value: string; created_at: string; shared_at: string;
}

const toFeedRecord = (r: FeedRow) => ({
  atUri: r.at_uri,
  did: r.did,
  handle: r.handle,
  collection: r.collection,
  rkey: r.rkey,
  cid: r.cid,
  value: JSON.parse(r.value),
  createdAt: r.created_at,
  sharedAt: r.shared_at,
});

// Search: records with every word, best match first. Whole words come before
// words that only start with the term ("pea" lists pea soup above peanuts),
// then a match in the name counts most and one in the ingredients least.
const SEARCH_FROM = `
  FROM temp.recipe_search s
  JOIN recipes r ON r.rowid = s.rowid
  JOIN recipe_publishers p ON p.did = r.did
  WHERE recipe_search MATCH @prefix
    AND r.collection = @collection
    AND (p.inactive = 0 OR p.inactive IS NULL)
`;
const searchRecipesStmt = db.prepare(`
  SELECT r.at_uri, r.did, p.handle, r.collection, r.rkey, r.cid, r.value, r.created_at, r.shared_at
  ${SEARCH_FROM}
  ORDER BY
    s.rowid IN (SELECT rowid FROM temp.recipe_search WHERE recipe_search MATCH @whole) DESC,
    bm25(recipe_search, 10, 4, 2, 1), r.shared_at DESC, r.at_uri DESC
  LIMIT @limit OFFSET @offset
`);
const countSearchStmt = db.prepare(`SELECT COUNT(*) AS n ${SEARCH_FROM}`);

const MAX_QUERY_LENGTH = 200;
const MAX_QUERY_WORDS = 10;

/** What people type is words, never FTS5 syntax: each is quoted. */
function searchTerms(q: string): string[] {
  return (q.slice(0, MAX_QUERY_LENGTH).match(/[\p{L}\p{N}\p{M}]+/gu) ?? [])
    .slice(0, MAX_QUERY_WORDS)
    .map((word) => `"${word}"`);
}

app.get('/api/recipes', (req, res) => {
  const collection = (req.query.collection as string) || LEXICON_RECIPE;
  const limit = Math.min(Math.max(parseInt((req.query.limit as string) || '50', 10), 1), 100);
  const cursor = req.query.cursor as string | undefined;

  if (typeof req.query.q === 'string') {
    // Cursor format: how many results to skip.
    if (cursor !== undefined && !/^\d{1,6}$/.test(cursor)) {
      res.status(400).json({ error: 'invalid cursor' });
      return;
    }
    // What someone searched for is theirs: don't log it, and don't let a
    // shared cache keep it.
    res.setHeader('Cache-Control', 'private, max-age=30');
    const terms = searchTerms(req.query.q);
    if (!terms.length) {
      res.json({ recipes: [], cursor: null, total: 0 });
      return;
    }
    const offset = cursor ? parseInt(cursor, 10) : 0;
    const match = { prefix: terms.map((t) => `${t}*`).join(' '), collection };
    const found = searchRecipesStmt.all({ ...match, whole: terms.join(' '), limit, offset }) as FeedRow[];
    const { n: total } = countSearchStmt.get(match) as { n: number };
    const next = offset + found.length;
    res.json({
      recipes: found.map(toFeedRecord),
      cursor: found.length && next < total ? String(next) : null,
      total,
    });
    return;
  }

  let rows: FeedRow[];
  if (cursor) {
    // Cursor format: "<sharedAt>|<atUri>"
    const sep = cursor.indexOf('|');
    if (sep === -1) {
      res.status(400).json({ error: 'invalid cursor' });
      return;
    }
    const cursorTime = cursor.slice(0, sep);
    const cursorUri = cursor.slice(sep + 1);
    rows = listRecipesPagedStmt.all(collection, cursorTime, cursorTime, cursorUri, limit) as FeedRow[];
  } else {
    rows = listRecipesFirstPageStmt.all(collection, limit) as FeedRow[];
  }

  const recipes = rows.map(toFeedRecord);

  const nextCursor = rows.length === limit
    ? `${rows[rows.length - 1].shared_at}|${rows[rows.length - 1].at_uri}`
    : null;

  res.setHeader('Cache-Control', 'public, max-age=30');
  res.json({ recipes, cursor: nextCursor });
});

// ── Nearby markets (Overpass proxy) ─────────────────────────

const OVERPASS_URLS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

function toSlug(name: string): string {
  return name.toLowerCase().replace(/['']/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

app.get('/api/nearby', async (req, res) => {
  const lat = parseFloat(req.query.lat as string);
  const lng = parseFloat(req.query.lng as string);
  if (isNaN(lat) || isNaN(lng)) {
    res.status(400).json({ error: 'lat and lng query params required' });
    return;
  }

  const radius = Math.min(parseInt(req.query.radius as string) || 25000, 50000);

  const query = `[out:json][timeout:15];(node["shop"="supermarket"](around:${radius},${lat},${lng});way["shop"="supermarket"](around:${radius},${lat},${lng});node["shop"="greengrocer"](around:${radius},${lat},${lng});way["shop"="greengrocer"](around:${radius},${lat},${lng});node["shop"="farm"](around:${radius},${lat},${lng});node["amenity"="marketplace"](around:${radius},${lat},${lng});way["amenity"="marketplace"](around:${radius},${lat},${lng});node["leisure"="garden"]["garden:type"="community"](around:${radius},${lat},${lng}););out tags;`;

  try {
    let elements: Array<{ tags?: Record<string, string>; lat?: number; lon?: number }> = [];

    for (const url of OVERPASS_URLS) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `data=${encodeURIComponent(query)}`,
          signal: AbortSignal.timeout(15000),
        });
        const contentType = response.headers.get('content-type') ?? '';
        if (!response.ok || !contentType.includes('json')) {
          console.warn(`[nearby] ${url} returned ${response.status} (${contentType}), trying next`);
          continue;
        }
        const data = (await response.json()) as { elements?: typeof elements };
        const parsed = data.elements ?? [];
        if (parsed.length > 0) {
          elements = parsed;
          break;
        }
        console.warn(`[nearby] ${url} returned 0 elements, trying next`);
      } catch (err) {
        console.warn(`[nearby] ${url} failed:`, err);
        continue;
      }
    }

    if (elements.length === 0) {
      // All servers failed or returned no results
    }

    // Dedupe by slug, prefer named entries
    const seen = new Map<string, { name: string; slug: string; type: string }>();
    for (const el of elements) {
      const name = el.tags?.name;
      if (!name) continue;
      const slug = toSlug(name);
      if (!slug) continue;
      const type = el.tags?.shop ?? el.tags?.amenity ?? el.tags?.leisure ?? 'market';
      if (!seen.has(slug)) {
        seen.set(slug, { name, slug, type });
      }
    }

    const markets = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json(markets);
  } catch (err) {
    console.error('[nearby] Overpass error:', err);
    res.status(502).json({ error: 'Overpass query failed' });
  }
});

// ── Recipe URL fetch proxy ────────────────────────────────────
// Used by the web PWA (5174) which has no server-side fetch capability.
// Accepts a URL, fetches the page, extracts JSON-LD Recipe structured data.

function decodeEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function parseDuration(iso: string): number | undefined {
  const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?/);
  if (!match) return undefined;
  return parseInt(match[1] ?? '0', 10) * 60 + parseInt(match[2] ?? '0', 10);
}

function parseInstructions(val: unknown): string {
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    return val.map((step: unknown, i: number) => {
      if (typeof step === 'string') return `${i + 1}. ${step}`;
      if (step && typeof step === 'object' && 'text' in step) return `${i + 1}. ${(step as { text: string }).text}`;
      return `${i + 1}. ${JSON.stringify(step)}`;
    }).join('\n');
  }
  return '';
}

function parsePhotoUrl(val: unknown): string | undefined {
  if (typeof val === 'string') return val;
  if (Array.isArray(val) && val.length > 0) {
    const first = val[0];
    if (typeof first === 'string') return first;
    if (first && typeof first === 'object' && 'url' in first) return (first as { url: string }).url;
  }
  if (val && typeof val === 'object' && 'url' in val) return (val as { url: string }).url;
  return undefined;
}

// Copy of packages/shared/src/recipe-jsonld.ts: this service is deployed
// without the shared package. Keep the two in step.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function findRecipeNode(data: any): any | null {
  if (!data || typeof data !== 'object') return null;
  if (Array.isArray(data)) {
    for (const node of data) {
      const recipe = findRecipeNode(node);
      if (recipe) return recipe;
    }
    return null;
  }
  const type = data['@type'];
  if (type === 'Recipe' || (Array.isArray(type) && type.includes('Recipe'))) return data;
  return data['@graph'] ? findRecipeNode(data['@graph']) : null;
}

// Also a copy from packages/shared/src/recipe-jsonld.ts, which has the why.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function recipeTags(data: any, decode: (text: string) => string = (text) => text): string[] {
  const strings = (val: unknown) =>
    [val].flat().filter((v): v is string => typeof v === 'string').map(decode);
  const seen = new Set<string>();
  return [
    ...strings(data.keywords).flatMap((k) => k.split(',')),
    ...strings(data.recipeCategory),
  ]
    .map((tag) => tag.trim())
    .filter((tag) => {
      const key = tag.toLowerCase();
      if (!tag || /^[^:]+:\s/.test(tag) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractFromLdJson(data: any) {
  return {
    title: typeof data.name === 'string' ? decodeEntities(data.name) : data.name,
    description: typeof data.description === 'string' ? decodeEntities(data.description) : undefined,
    instructions: parseInstructions(data.recipeInstructions),
    servings: typeof data.recipeYield === 'number' ? data.recipeYield : typeof data.recipeYield === 'string' ? parseInt(data.recipeYield, 10) || undefined : undefined,
    prepTime: data.prepTime ? parseDuration(data.prepTime) : undefined,
    cookTime: data.cookTime ? parseDuration(data.cookTime) : undefined,
    tags: recipeTags(data, decodeEntities),
    photoUrl: parsePhotoUrl(data.image),
    ingredients: Array.isArray(data.recipeIngredient)
      ? data.recipeIngredient.map((line: string) => ({
          ingredientName: typeof line === 'string' ? decodeEntities(line) : line,
          quantity: null, unit: null,
        }))
      : [],
  };
}

app.post('/api/fetch-recipe', express.json(), async (req, res) => {
  const { url } = req.body as { url?: string };
  if (!url) { res.status(400).json({ error: 'url is required' }); return; }

  let html: string;
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PantryHostBot/1.0)' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    html = await response.text();
  } catch (err) {
    res.status(502).json({ error: `Failed to fetch URL: ${(err as Error).message}` });
    return;
  }

  const ldMatches = html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi);
  for (const match of ldMatches) {
    try {
      const recipe = findRecipeNode(JSON.parse(match[1]));
      if (recipe) {
        const parsed = extractFromLdJson(recipe);
        if (parsed.title) { res.json({ ...parsed, sourceUrl: url }); return; }
      }
    } catch { /* continue */ }
  }

  const h1Match = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
  const titleTagMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const title = decodeEntities((h1Match?.[1] ?? titleTagMatch?.[1] ?? '').trim());

  if (!title) {
    res.status(422).json({ error: 'Could not extract recipe data from this page.' });
    return;
  }

  res.json({ title, ingredients: [], sourceUrl: url });
});

// ── Image proxy ───────────────────────────────────────────────
// GET /api/image-proxy?url=…  → the image bytes, with CORS.
//
// Publishing an imported recipe to Bluesky re-uploads its photo, but
// the browser can't fetch an arbitrary external host's image (no CORS
// header). Bluesky-CDN photos take a client-side path (author PDS
// sync.getBlob); every OTHER host — food blogs, loveandlemons.com,
// etc. — has no client option and comes through here. The bytes
// transit this Fly box; nothing is stored.
//
// SSRF guard: only http(s), and reject hosts that are (or look like)
// internal — literal private/link-local IPs, localhost, *.local /
// *.internal. Not airtight against DNS rebinding, but this box holds
// no internal-network secrets and returns only image/* bytes.

const IMAGE_PROXY_MAX_BYTES = 15_000_000;

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  // IPv4 literal private / loopback / link-local ranges.
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true; // link-local + cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  // IPv6 loopback / unique-local / link-local.
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  return false;
}

app.get('/api/image-proxy', async (req, res) => {
  const url = typeof req.query.url === 'string' ? req.query.url : '';
  if (!url) { res.status(400).json({ error: 'url is required' }); return; }

  let target: URL;
  try {
    target = new URL(url);
  } catch {
    res.status(400).json({ error: 'invalid url' });
    return;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    res.status(400).json({ error: 'only http(s) urls are supported' });
    return;
  }
  if (isBlockedHost(target.hostname)) {
    res.status(403).json({ error: 'host not allowed' });
    return;
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PantryHostBot/1.0)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    res.status(502).json({ error: `failed to fetch image: ${(err as Error).message}` });
    return;
  }
  if (!upstream.ok) {
    res.status(502).json({ error: `upstream returned HTTP ${upstream.status}` });
    return;
  }

  const contentType = upstream.headers.get('content-type') ?? '';
  if (!contentType.startsWith('image/')) {
    res.status(415).json({ error: `not an image (content-type: ${contentType || 'unknown'})` });
    return;
  }
  const declaredLength = Number(upstream.headers.get('content-length') ?? '0');
  if (declaredLength > IMAGE_PROXY_MAX_BYTES) {
    res.status(413).json({ error: 'image too large' });
    return;
  }

  const buf = Buffer.from(await upstream.arrayBuffer());
  if (buf.length > IMAGE_PROXY_MAX_BYTES) {
    res.status(413).json({ error: 'image too large' });
    return;
  }

  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(buf);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[api] Listening on port ${PORT}`);
  startJetstream();
  // Kick off backfill async — don't block the subscription. Logs progress.
  startBackfill().catch((err) => console.error('[backfill] error:', err));
});
