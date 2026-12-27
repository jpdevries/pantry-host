/**
 * Search across every record the feed indexer holds, not just the page of the
 * feed that is loaded. The text goes to feed.pantryhost.app, so callers run it
 * when someone asks for a search, never while they type.
 */
import { useCallback, useRef, useState } from 'react';

const FEED_RECIPES_API = 'https://feed.pantryhost.app/api/recipes';

/** A record as the feed and its search return it. */
export interface FeedRecord<V> {
  atUri: string;
  did: string;
  handle: string;
  value: V;
  createdAt: string;
}

export interface FeedSearchPage<V> {
  recipes: FeedRecord<V>[];
  cursor: string | null;
  /** How many records match, over all pages. */
  total: number;
}

export async function fetchFeedSearch<V>({ query, collection, cursor, limit = 50 }: {
  query: string;
  /** Lexicon to search; the indexer's default is recipes. */
  collection?: string;
  cursor?: string | null;
  limit?: number;
}): Promise<FeedSearchPage<V>> {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  if (collection) params.set('collection', collection);
  if (cursor) params.set('cursor', cursor);
  const res = await fetch(`${FEED_RECIPES_API}?${params}`);
  if (!res.ok) throw new Error(`Feed search answered ${res.status}`);
  const data = (await res.json()) as FeedSearchPage<V>;
  // An indexer without search ignores `q` and answers with the plain feed.
  if (typeof data.total !== 'number') throw new Error('This feed has no search');
  return data;
}

interface Results<T> {
  query: string;
  items: T[];
  cursor: string | null;
  total: number;
}

export interface FeedSearch<T> {
  /** Results of the last search; empty before the first one. */
  items: T[];
  total: number;
  hasMore: boolean;
  status: 'idle' | 'searching' | 'error';
  loadingMore: boolean;
  /** Whether `text` is what was searched for, so the results belong on screen. */
  isShowing: (text: string) => boolean;
  search: (text: string) => Promise<void>;
  /** `onAppend` gets the index of the first new item, just before it renders. */
  loadMore: (onAppend: (firstNew: number, added: number) => void) => Promise<void>;
}

/** `toItem` must be stable (define it outside the component). */
export function useFeedSearch<V, T>(
  toItem: (record: FeedRecord<V>) => T,
  collection?: string,
): FeedSearch<T> {
  const [results, setResults] = useState<Results<T> | null>(null);
  const [status, setStatus] = useState<FeedSearch<T>['status']>('idle');
  const [loadingMore, setLoadingMore] = useState(false);
  // Only the newest search may answer; an older one that is slow is dropped.
  const latest = useRef(0);

  const search = useCallback(async (text: string) => {
    const query = text.trim();
    if (!query) return;
    const id = ++latest.current;
    setStatus('searching');
    setLoadingMore(false);
    try {
      const page = await fetchFeedSearch<V>({ query, collection });
      if (id !== latest.current) return;
      setResults({ query, items: page.recipes.map(toItem), cursor: page.cursor, total: page.total });
      setStatus('idle');
    } catch {
      if (id !== latest.current) return;
      setResults(null);
      setStatus('error');
    }
  }, [toItem, collection]);

  const loadMore = useCallback(async (onAppend: (firstNew: number, added: number) => void) => {
    if (!results?.cursor || loadingMore) return;
    const id = latest.current;
    setLoadingMore(true);
    try {
      const page = await fetchFeedSearch<V>({ query: results.query, collection, cursor: results.cursor });
      if (id !== latest.current) return;
      onAppend(results.items.length, page.recipes.length);
      setResults({
        ...results,
        items: [...results.items, ...page.recipes.map(toItem)],
        cursor: page.cursor,
        total: page.total,
      });
    } catch {
      // The button stays enabled for another try.
    } finally {
      if (id === latest.current) setLoadingMore(false);
    }
  }, [results, loadingMore, toItem, collection]);

  return {
    items: results?.items ?? [],
    total: results?.total ?? 0,
    hasMore: Boolean(results?.cursor),
    status,
    loadingMore,
    isShowing: (text) => results !== null && text.trim() === results.query,
    search,
    loadMore,
  };
}
