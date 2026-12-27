/**
 * Recipes on the AT Protocol as a read-only Eureka media source.
 *
 * Eureka's own AT Protocol source (3.0.0-alpha.22) lists one repository:
 * one handle, its records as JSON files. Browsing what was published
 * lately across every handle needs an index of the network, which the
 * protocol does not have and Pantry Host does: the feed indexer behind
 * the Bluesky feed pages (feed.pantryhost.app/api/recipes). This source
 * is that index shaped as folders:
 *
 *   Recent/                 the newest recipes, every publisher
 *   {handle}/               everything one publisher has shared
 *
 * A recipe lists as `{name}.json`. Its picture is a drawn index card
 * (eureka-recipe-card.mjs) served on the text-thumbnail route, and its
 * bytes are the record as JSON. Every entry carries an `atproto` object
 * (uri, did, cid, collection, rkey, handle), the same fields Eureka's own
 * source uses, so a host can open the record by its AT URI.
 *
 * A host that draws its own cards (Eureka 3.0.0-alpha.24, spec 01 CON-12b)
 * gets what it needs on the entry too: `card` names the lexicon, `title` is
 * the recipe's name, and `recipe` holds the name, the ingredients, the
 * handle, time and servings, and the address of the photo, which this
 * server serves at `.photo/{cid}.jpg` (in no listing). The drawn SVG stays
 * as the picture for table and list views and for clients without cards.
 *
 * Everything read here is public: no key, no sign-in, and nothing about
 * the person browsing is sent anywhere. The photo on a card is fetched
 * from Bluesky's image CDN by this server and inlined, so the browser
 * never contacts the CDN.
 */
import { Readable } from 'node:stream';
import { PathError } from '@markuptips/eureka-server';
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  recipeCardAlt,
  recipeCardSvg,
  recipeMeta,
} from './eureka-recipe-card.mjs';

const CARD_VERSION = 2;
const PHOTO_DIR = '.photo';
/** Ingredients sent with an entry; a card shows what fits and counts the rest. */
const MAX_INGREDIENTS = 60;
const RECENT = 'Recent';
const PHOTO_CDN = 'https://cdn.bsky.app/img/feed_thumbnail/plain';
/** Without an image library the CDN's picture is inlined as it comes. */
const RAW_PHOTO_LIMIT = 250 * 1024;

const READ_ONLY = { upload: false, createDirectory: false, rename: false, delete: false, move: false };

const trimSlashes = (p) => String(p ?? '').replace(/^\/+|\/+$/g, '');
const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');
const decodePath = (p) => {
  try {
    return trimSlashes(p).split('/').map(decodeURIComponent).join('/');
  } catch {
    return null;
  }
};

/** A recipe name as a file name: no separators, no control characters. */
function fileStem(name, fallback) {
  const stem = String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .trim();
  return stem || fallback;
}

/** Run at most `limit` of the queued jobs at a time. */
function limiter(limit) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= limit || !waiting.length) return;
    active++;
    const { job, resolve, reject } = waiting.shift();
    job().then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (job) =>
    new Promise((resolve, reject) => {
      waiting.push({ job, resolve, reject });
      next();
    });
}

/**
 * @param {object} opts
 * @param {string|number} opts.id
 * @param {string} [opts.name]        source name, also its URL segment
 * @param {string} [opts.urlPrefix]   where the handler serves this source's files; absolute when the page is on another origin
 * @param {string} [opts.feedUrl]     the feed indexer
 * @param {string} [opts.collection]  the lexicon to list
 * @param {number} [opts.cacheTtl]    ms a listing is reused
 * @param {number} [opts.maxRecords]  newest records to index
 * @param {number} [opts.recentCount] how many of them `Recent/` shows
 * @param {boolean} [opts.photos]     put the recipe's photo on its card
 * @param {number} [opts.photoRetry]  ms before a photo that could not be fetched is tried again
 * @param {typeof fetch} [opts.fetch]
 * @param {(msg: string) => void} [opts.log]
 */
export function createRecipeFeedSource({
  id,
  name = 'recipes',
  urlPrefix,
  feedUrl = 'https://feed.pantryhost.app',
  collection = 'exchange.recipe.recipe',
  cacheTtl = 5 * 60_000,
  maxRecords = 5000,
  recentCount = 200,
  photos = true,
  photoRetry = 60_000,
  fetch: fetchImpl = globalThis.fetch,
  log = () => {},
} = {}) {
  const prefix = (urlPrefix ?? `/sources/${encodeURIComponent(name)}`).replace(/\/+$/, '');
  const feed = feedUrl.replace(/\/+$/, '');

  /**
   * The index in use. `complete` is false while only the newest pages are
   * in: enough for `Recent/`, not for a publisher's folder.
   * @type {{ at: number, complete: boolean, index: { dirs: Map<string, object[]>, byPath: Map<string, object>, folders: object[] } } | null}
   */
  let current = null;
  /** The load in flight, if any; settles when the index is complete. */
  let refreshing = null;
  /** Settles as soon as there is any index to answer from. */
  let firstIndex = null;
  let announceFirst = () => {};

  async function getJson(url) {
    const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new PathError(`the recipe feed answered ${res.status}`, res.status === 429 ? 503 : 502);
    return res.json();
  }

  /** Every publisher the indexer knows, so their folders list before their recipes are in. */
  async function fetchHandles() {
    try {
      const rows = await getJson(`${feed}/api/handles`);
      return Array.isArray(rows) ? rows.map((r) => r?.handle || r?.did).filter(Boolean) : [];
    } catch {
      return []; // the folders then appear as their recipes arrive
    }
  }

  /**
   * Page through the feed, newest first. The indexer gives 100 records a
   * request and can take seconds over each, so the index is published
   * twice: once when `Recent/` can be answered, again when everything is in.
   */
  async function load() {
    const handlesPromise = fetchHandles();
    const records = [];
    let cursor;
    let staged = false;
    while (records.length < maxRecords) {
      const url = new URL(`${feed}/api/recipes`);
      url.searchParams.set('collection', collection);
      url.searchParams.set('limit', '100');
      if (cursor) url.searchParams.set('cursor', cursor);
      const page = await getJson(url);
      const rows = Array.isArray(page?.recipes) ? page.recipes : [];
      for (const row of rows) {
        if (!row?.atUri || !row.value || typeof row.value !== 'object') continue;
        records.push(row);
      }
      cursor = page?.cursor;
      const done = !cursor || !rows.length;
      if (!staged && !current && !done && records.length >= recentCount) {
        staged = true;
        current = { at: Date.now(), complete: false, index: build(records, await handlesPromise) };
        announceFirst();
      }
      if (done) break;
    }
    const all = records.slice(0, maxRecords);
    current = { at: Date.now(), complete: true, index: build(all, await handlesPromise) };
    log(`indexed ${all.length} ${collection} records in ${current.index.dirs.size - 1} repositories`);
  }

  function refresh() {
    if (!refreshing) {
      // Whoever only needs `Recent/` stops waiting at the first publish.
      firstIndex = new Promise((resolve) => {
        announceFirst = resolve;
      });
      refreshing = load().finally(() => {
        refreshing = null;
      });
      refreshing.then(announceFirst, (err) => {
        log(`could not read the recipe feed: ${err?.message ?? err}`);
        announceFirst();
      });
    }
    return refreshing;
  }

  /**
   * The index. Reused for `cacheTtl`; past that the old one is served while
   * a new one loads, and stays in use if the feed is down.
   * @param {boolean} [needAll] wait for every record, not just the newest
   */
  async function index(needAll = false) {
    if (current?.complete) {
      if (Date.now() - current.at >= cacheTtl) refresh().catch(() => {});
      return current.index;
    }
    const whole = refresh();
    // A failed load rejects `whole`; with nothing to fall back on, so does this.
    if (needAll) await whole;
    else await firstIndex;
    if (!current) await whole;
    return current.index;
  }

  function entryFor(dir, filename, record) {
    const { value } = record;
    const created = Date.parse(value.createdAt ?? record.createdAt ?? '') || 0;
    const edited = Date.parse(value.updatedAt ?? '') || created;
    const rel = `${dir}/${filename}`;
    const facts = {
      name: value.name,
      handle: record.handle,
      ingredients: Array.isArray(value.ingredients) ? value.ingredients : [],
      totalTime: value.totalTime,
      recipeYield: value.recipeYield,
    };
    return {
      directory: dir,
      path: rel,
      absoluteURL: `${prefix}/${encodePath(rel)}`,
      // The handler lets a browser keep a card for an hour. The version and
      // the record's CID in the address make a redrawn or edited card a new one.
      absolutePreviewURL: `${prefix}/__thumb/${encodePath(rel)}?v=${CARD_VERSION}-${String(record.cid ?? '').slice(-10)}`,
      editedOn: edited,
      ...(created ? { createdOn: created } : {}),
      fileSize: Buffer.byteLength(bodyOf(record)),
      filename,
      dimensions: [CARD_WIDTH, CARD_HEIGHT],
      title: String(value.name || '').trim() || filename,
      alt: recipeCardAlt(facts),
      card: record.collection ?? collection,
      recipe: {
        name: String(value.name || '').trim() || 'Untitled recipe',
        meta: recipeMeta(facts),
        ingredients: facts.ingredients
          .map((line) => String(line).trim().slice(0, 200))
          .filter(Boolean)
          .slice(0, MAX_INGREDIENTS),
        ingredientCount: facts.ingredients.length,
        photo: photos && blobOf(record) ? `${prefix}/${PHOTO_DIR}/${blobOf(record)}.jpg` : null,
      },
      atproto: {
        uri: record.atUri,
        did: record.did,
        cid: record.cid,
        collection: record.collection ?? collection,
        rkey: record.rkey,
        handle: record.handle,
      },
    };
  }

  /** The content id of a record's first photo, if it has one. */
  function blobOf(record) {
    const cid = record.value?.embed?.images?.[0]?.image?.ref?.$link;
    return typeof cid === 'string' && /^[a-z0-9]+$/i.test(cid) && record.did ? cid : null;
  }

  /** One folder's listing: names made unique, newest first. */
  function listingOf(dir, records, byPath) {
    const taken = new Set();
    const entries = [];
    for (const record of records) {
      const stem = fileStem(record.value.name, record.rkey);
      const candidates = [stem, `${stem} (${record.handle || record.did})`, `${stem} (${record.rkey})`];
      const unique = candidates.find((c) => !taken.has(c.toLowerCase())) ?? `${stem} (${record.cid})`;
      taken.add(unique.toLowerCase());
      const entry = entryFor(dir, `${unique}.json`, record);
      entries.push(entry);
      byPath.set(entry.path, record);
    }
    return entries;
  }

  function build(records, handles = []) {
    // By when each was last shared, the feed's own order (an older indexer
    // sends only `createdAt`).
    const sharedOn = (r) => Date.parse(r.sharedAt ?? r.createdAt ?? '') || 0;
    const newestFirst = [...records].sort((a, b) => sharedOn(b) - sharedOn(a));
    const byHandle = new Map();
    for (const handle of handles) {
      const key = fileStem(handle, '');
      if (key && key !== RECENT) byHandle.set(key, []);
    }
    for (const record of newestFirst) {
      const key = fileStem(record.handle || record.did, record.did);
      if (key === RECENT) continue; // a handle cannot shadow the folder
      if (!byHandle.has(key)) byHandle.set(key, []);
      byHandle.get(key).push(record);
    }
    const dirs = new Map();
    const byPath = new Map();
    dirs.set(RECENT, listingOf(RECENT, newestFirst.slice(0, recentCount), byPath));
    for (const [handle, own] of [...byHandle].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      dirs.set(handle, listingOf(handle, own, byPath));
    }
    const folders = [...dirs].map(([dir, entries]) => ({
      directory: dir,
      path: dir,
      absoluteURL: `${prefix}/${encodePath(dir)}`,
      editedOn: entries.reduce((max, e) => Math.max(max, e.editedOn), 0),
      fileSize: 0,
      foldername: dir,
    }));
    // Whose photo each blob is: the photo route serves these and nothing else.
    const photoOwners = new Map();
    for (const record of newestFirst) {
      const cid = blobOf(record);
      if (cid) photoOwners.set(cid, record.did);
    }
    return { dirs, byPath, folders, photoOwners };
  }

  function bodyOf(record) {
    return (
      JSON.stringify(
        { uri: record.atUri, cid: record.cid, handle: record.handle, value: record.value },
        null,
        2,
      ) + '\n'
    );
  }

  // ── Photos ────────────────────────────────────────────────────────────

  /** cid → { bytes, type, sized } or null when there is none to show. Oldest dropped first. */
  const photoCache = new Map();
  const PHOTO_CACHE_SIZE = 300;
  const queue = limiter(6);
  let sharpPromise;
  const loadSharp = () =>
    (sharpPromise ??= import('sharp').then(
      (m) => m.default,
      () => null,
    ));

  /** A photo from Bluesky's CDN, made small. One fetch per blob, shared by the picture and the photo route. */
  function photoBytes(did, cid) {
    if (!photos || !cid || !did) return Promise.resolve(null);
    if (photoCache.has(cid)) return photoCache.get(cid);
    const pending = queue(async () => {
      try {
        const res = await fetchImpl(`${PHOTO_CDN}/${did}/${cid}@jpeg`, {
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) return null;
        const bytes = Buffer.from(await res.arrayBuffer());
        const sharp = await loadSharp();
        if (sharp) {
          // Twice a card's width, for sharp screens.
          const small = await sharp(bytes).rotate().resize(720, 540, { fit: 'cover' }).jpeg({ quality: 72 }).toBuffer();
          return { bytes: small, type: 'image/jpeg', sized: true };
        }
        return { bytes, type: res.headers.get('content-type') ?? 'image/jpeg', sized: false };
      } catch {
        return null; // a card without its photo is still a card
      }
    });
    photoCache.set(cid, pending);
    if (photoCache.size > PHOTO_CACHE_SIZE) photoCache.delete(photoCache.keys().next().value);
    // A photo that could not be fetched is forgotten after a while, so the
    // card gets it on a later request instead of staying bare until restart.
    pending.then((photo) => {
      if (photo !== null) return;
      const timer = setTimeout(() => {
        if (photoCache.get(cid) === pending) photoCache.delete(cid);
      }, photoRetry);
      timer.unref?.();
    });
    return pending;
  }

  /** The photo as a data URI for the drawn card, which must hold everything it shows. */
  async function photoFor(record) {
    const photo = await photoBytes(record.did, blobOf(record));
    if (!photo) return null;
    // Without an image library the CDN's picture is inlined as it comes, if small.
    if (!photo.sized && photo.bytes.length > RAW_PHOTO_LIMIT) return null;
    return `data:${photo.type};base64,${photo.bytes.toString('base64')}`;
  }

  // ── The source ────────────────────────────────────────────────────────

  const refuse = async () => {
    throw new PathError('this source is read-only', 403);
  };

  async function recordAt(p) {
    const rel = decodePath(p);
    if (rel === null) return null;
    const inRecent = rel.startsWith(`${RECENT}/`);
    return (await index(!inRecent)).byPath.get(rel) ?? null;
  }

  return {
    id,
    name,
    capabilities: READ_ONLY,

    /** Start loading now, so the first visitor does not wait for it. */
    warm() {
      index().catch(() => {});
    },

    async listTree(cd = '/') {
      const { dirs } = await index();
      const at = trimSlashes(cd);
      if (!at) return [...dirs.keys()].map((dir) => ({ name: dir, cd: dir, children: [] }));
      if (dirs.has(at)) return [];
      throw new PathError(`no such directory: ${at}`, 404);
    },

    async listDirectory(dir) {
      const at = trimSlashes(dir);
      // A publisher's folder is only whole once every page is in.
      const { dirs, folders } = await index(at !== '' && at !== RECENT);
      if (!at) return folders;
      const entries = dirs.get(at);
      if (!entries) throw new PathError(`no such directory: ${at}`, 404);
      return entries;
    },

    async open(p) {
      // A recipe's photo, for a host that draws its own card. Only blobs of
      // indexed recipes are served: this is not a proxy for the CDN.
      const photoPath = decodePath(p)?.match(/^\.photo\/([a-z0-9]+)\.jpg$/i);
      if (photoPath) {
        const { photoOwners } = await index();
        const photo = await photoBytes(photoOwners.get(photoPath[1]), photoPath[1]);
        if (!photo) return null;
        return { stream: Readable.from([photo.bytes]), size: photo.bytes.length, contentType: photo.type };
      }
      const record = await recordAt(p);
      if (!record) return null;
      const body = Buffer.from(bodyOf(record));
      return { stream: Readable.from([body]), size: body.length, contentType: 'application/json; charset=utf-8' };
    },

    async thumbnail(p) {
      const record = await recordAt(p);
      if (!record) return null;
      const photo = await photoFor(record);
      const { value } = record;
      return {
        svg: recipeCardSvg({
          name: value.name,
          handle: record.handle,
          ingredients: Array.isArray(value.ingredients) ? value.ingredients : [],
          totalTime: value.totalTime,
          recipeYield: value.recipeYield,
          photo: photo ?? undefined,
        }),
        etag: `"card${CARD_VERSION}-${record.cid}-${photo ? 'p' : 'n'}"`,
        // A card still waiting for its photo is not final: Eureka 3.0.0-alpha.23
        // then lets a browser keep it only this long (11 MS-04d).
        ...(!photo && photos && blobOf(record) ? { maxAge: Math.max(Math.round(photoRetry / 1000), 1) } : {}),
      };
    },

    upload: refuse,
    createDirectory: refuse,
    rename: refuse,
    move: refuse,
    copy: refuse,
    remove: refuse,
    removeMany: refuse,
    zip: refuse,
  };
}
