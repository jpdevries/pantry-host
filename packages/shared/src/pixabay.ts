/**
 * Pixabay fallback image client.
 *
 * Borrowed, not owned: we query Pixabay for a landscape photo matching
 * the recipe title, surface it on the card with courtesy photographer
 * attribution, and cache the metadata in localStorage keyed by recipe
 * id. Nothing ever touches PGlite or PostgreSQL. The cache can be wiped
 * at any time by toggling the feature off in Settings.
 *
 * License: Pixabay Content License — attribution is OPTIONAL. We still
 * render a "Photo by {user} on Pixabay" overlay for transparency and
 * visual consistency, but it's not a ToS requirement (unlike Unsplash).
 *
 * Rate limit: 100 req/min on the free tier, tied to the API key. Lookups
 * run a few at a time and pause when Pixabay says the limit is reached. A
 * found photo is remembered per recipe in localStorage, so the API is only
 * asked again when its link stops working: Pixabay's image links expire,
 * within about a day.
 *
 * CORS: confirmed open (`access-control-allow-origin: *`) so browser
 * clients can call it directly from both packages. No proxy through any
 * Pantry Host server.
 *
 * Auth: API key as `?key=<apiKey>` query parameter. (Pixabay does not
 * support an Authorization header.) The key appears in the Network
 * panel URL but it's still the user's own credential in their own
 * browser — same practical threat model as any BYO-key flow.
 */

import { isServer } from './env';

const PIXABAY_SEARCH_ENDPOINT = 'https://pixabay.com/api/';
const CACHE_KEY = 'pixabay:cache:v1';

/** One successful hit for a recipe. */
export interface PixabayHit {
  /** ~1280px landscape photo for the card. */
  urlLarge: string;
  /** ~640px photo for narrow viewports. */
  urlWeb: string;
  /** Photographer / uploader username (Pixabay `user` field). */
  photographerName: string;
  /** The photo's Pixabay detail page URL. */
  pageUrl: string;
  failed?: false;
}

/** A recipe Pixabay has no usable photo for. Asked again after MISS_TTL_MS. */
export interface PixabayMiss {
  failed: true;
  at: number;
  /** Set on every miss saved now. Ones without it are from versions that also
   *  saved a miss when Pixabay was busy or a link had expired: not trusted. */
  noMatch?: true;
}

const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 1 week

export type PixabayCacheEntry = PixabayHit | PixabayMiss;

type PixabayCache = Record<string, PixabayCacheEntry>;

// ── Attribution UTM helpers ────────────────────────────────────────────

/**
 * Append `?utm_source=pantry-host&utm_medium=referral` for analytics
 * consistency with the other borrowed-data sources. Pixabay does not
 * require this, but it keeps referrer attribution clean.
 */
export function withPixabayUtm(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set('utm_source', 'pantry-host');
    u.searchParams.set('utm_medium', 'referral');
    return u.toString();
  } catch {
    return url;
  }
}

export const PIXABAY_ROOT_ATTRIBUTION = withPixabayUtm('https://pixabay.com/');

// ── localStorage-backed per-recipe cache ───────────────────────────────

export function loadPixabayCache(): PixabayCache {
  if (isServer) return {};
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as PixabayCache;
    }
  } catch {
    /* corrupt cache → treat as empty */
  }
  return {};
}

export function getPixabayCacheEntry(recipeId: string): PixabayCacheEntry | null {
  const entry = loadPixabayCache()[recipeId];
  if (!entry) return null;
  if (entry.failed && (!entry.noMatch || Date.now() - entry.at > MISS_TTL_MS)) return null;
  return entry;
}

export function savePixabayCacheEntry(recipeId: string, entry: PixabayCacheEntry): void {
  if (isServer) return;
  try {
    const cache = loadPixabayCache();
    cache[recipeId] = entry;
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* storage full or disabled — silently skip */
  }
}

export function clearPixabayCache(): void {
  if (isServer) return;
  try {
    window.localStorage.removeItem(CACHE_KEY);
  } catch {
    /* ignore */
  }
}

// ── API call ───────────────────────────────────────────────────────────

/**
 * The slim slice of a Pixabay hit that we actually use. Pixabay returns
 * many more fields (views, downloads, likes, comments, user_id,
 * userImageURL, etc.) — we intentionally don't store them to keep the
 * localStorage cache small.
 */
interface PixabayApiHit {
  id: number;
  pageURL: string;
  type: string;
  tags: string;
  previewURL: string;
  webformatURL: string;
  largeImageURL: string;
  user: string;
}

interface PixabayApiResponse {
  total: number;
  totalHits: number;
  hits: PixabayApiHit[];
}

function buildSearchUrl(query: string, apiKey: string, withFoodCategory: boolean): string {
  const url = new URL(PIXABAY_SEARCH_ENDPOINT);
  url.searchParams.set('key', apiKey);
  url.searchParams.set('q', query.slice(0, 100)); // Pixabay refuses longer ones
  url.searchParams.set('per_page', '3');
  url.searchParams.set('image_type', 'photo');
  url.searchParams.set('orientation', 'horizontal');
  url.searchParams.set('safesearch', 'true');
  if (withFoodCategory) url.searchParams.set('category', 'food');
  return url.toString();
}

/** Pixabay's rate limit is reached; lookups can go on at `retryAt`. */
export class PixabayBusyError extends Error {
  constructor(readonly retryAt: number) {
    super('Pixabay rate limit reached.');
  }
}

const BUSY_PAUSE_MS = 60_000; // the limit counts requests per minute
const MAX_CONCURRENT = 6;
let busyUntil = 0;
let rejectedKey: string | null = null;
let running = 0;
const waiting: Array<() => void> = [];

/** Run `task` once fewer than MAX_CONCURRENT others are running, so a page of
 *  cards can't send dozens of requests past the limit before the first refusal
 *  comes back. */
async function inTurn<T>(task: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
  else running++;
  try {
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) next(); // takes over this turn
    else running--;
  }
}

function rejectedKeyError(): Error {
  return new Error('Pixabay rejected the API key.');
}

async function fetchSearch(query: string, apiKey: string, withFoodCategory: boolean): Promise<PixabayApiResponse> {
  if (apiKey === rejectedKey) throw rejectedKeyError();
  if (Date.now() < busyUntil) throw new PixabayBusyError(busyUntil);
  // Past the browser's HTTP cache: Pixabay lets it keep an answer for a day,
  // by when the links in it may have expired.
  const res = await fetch(buildSearchUrl(query, apiKey, withFoodCategory), { cache: 'reload' });
  if (res.status === 429) {
    busyUntil = Date.now() + BUSY_PAUSE_MS;
    throw new PixabayBusyError(busyUntil);
  }
  // A bad key is an HTTP 400 ("[ERROR 400] Invalid or missing API key"), and
  // so is a query Pixabay won't take.
  if (res.status === 401 || res.status === 403 || (res.status === 400 && /api key/i.test(await res.text()))) {
    rejectedKey = apiKey;
    throw rejectedKeyError();
  }
  if (res.status === 400) return { total: 0, totalHits: 0, hits: [] };
  if (!res.ok) throw new Error(`Pixabay answered HTTP ${res.status}.`);
  return (await res.json()) as PixabayApiResponse;
}

function firstPhotoHit(response: PixabayApiResponse): PixabayApiHit | null {
  if (!response.hits || response.hits.length === 0) return null;
  // Prefer an actual photo over illustration/vector when the pool has mixed types.
  const photo = response.hits.find((h) => h.type === 'photo');
  return photo ?? response.hits[0];
}

/**
 * Query Pixabay for a single landscape photo matching a recipe title.
 * Two-phase search: first try `category=food`, then fall back to the
 * unfiltered query if the food category yields zero results.
 *
 * Returns null only when Pixabay has no match. Throws when it couldn't
 * answer (PixabayBusyError at the rate limit; otherwise offline, down or a
 * rejected key), which says nothing about the recipe: don't save a miss.
 */
export async function searchPixabayPhoto(
  query: string,
  apiKey: string,
): Promise<PixabayHit | null> {
  const hit = await inTurn(
    async () =>
      firstPhotoHit(await fetchSearch(query, apiKey, true)) ??
      firstPhotoHit(await fetchSearch(query, apiKey, false)),
  );

  if (!hit) return null;

  return {
    urlLarge: hit.largeImageURL,
    urlWeb: hit.webformatURL,
    photographerName: hit.user,
    pageUrl: hit.pageURL,
  };
}
