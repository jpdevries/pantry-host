import { afterEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { fetchFeedSearch } from './feed-search';

const realFetch = globalThis.fetch;
let requested: URL;

function answer(body: unknown, status = 200) {
  globalThis.fetch = (async (url: string) => {
    requested = new URL(url);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

afterEach(() => { globalThis.fetch = realFetch; });

describe('fetchFeedSearch', () => {
  it('sends the search, and the collection and cursor only when given', async () => {
    answer({ recipes: [], cursor: null, total: 0 });
    await fetchFeedSearch({ query: 'mac & cheese' });
    assert.equal(requested.searchParams.get('q'), 'mac & cheese');
    assert.deepEqual([...requested.searchParams.keys()], ['q', 'limit']);

    await fetchFeedSearch({ query: 'soup', collection: 'exchange.recipe.collection', cursor: '50' });
    assert.equal(requested.searchParams.get('collection'), 'exchange.recipe.collection');
    assert.equal(requested.searchParams.get('cursor'), '50');
  });

  it('fails instead of passing off the plain feed as results', async () => {
    // An indexer that predates search ignores `q` and sends no `total`.
    answer({ recipes: [{ atUri: 'at://x' }], cursor: 'a|b' });
    await assert.rejects(fetchFeedSearch({ query: 'soup' }));
  });

  it('fails on an error status', async () => {
    answer({ error: 'nope' }, 500);
    await assert.rejects(fetchFeedSearch({ query: 'soup' }));
  });
});
