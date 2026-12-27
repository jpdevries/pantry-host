import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';

const DAY = 24 * 60 * 60 * 1000;
const realFetch = globalThis.fetch;
const realNow = Date.now;
let requests: URL[] = [];
let clock = realNow();
let pixabay: typeof import('./pixabay');

const photo = { id: 1, pageURL: 'https://p/1', type: 'photo', webformatURL: 'https://p/w.jpg', largeImageURL: 'https://p/l.jpg', user: 'ann' };
const found = () => new Response(JSON.stringify({ total: 1, totalHits: 1, hits: [photo] }));
const none = () => new Response(JSON.stringify({ total: 0, totalHits: 0, hits: [] }));

function answer(reply: (url: URL) => Response | Promise<Response>) {
  globalThis.fetch = (async (url: string) => {
    requests.push(new URL(url));
    return reply(new URL(url));
  }) as typeof fetch;
}

before(async () => {
  // Its cache only works in a browser, which shared/env tells by this function.
  (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 0;
  pixabay = await import('./pixabay');
});
beforeEach(() => {
  requests = [];
  clock += 60 * 60 * 1000; // past any pause an earlier test caused
  Date.now = () => clock;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  delete (globalThis as { window?: unknown }).window;
});

describe('searchPixabayPhoto', () => {
  it('tries food photos, then any photo, and returns null when neither matches', async () => {
    const { searchPixabayPhoto } = pixabay;
    answer(none);
    assert.equal(await searchPixabayPhoto('soup', 'k'), null);
    assert.deepEqual(requests.map((u) => u.searchParams.get('category')), ['food', null]);
  });

  it('shortens titles Pixabay would refuse', async () => {
    const { searchPixabayPhoto } = pixabay;
    answer(found);
    await searchPixabayPhoto('x'.repeat(150), 'k');
    assert.equal(requests[0].searchParams.get('q')!.length, 100);
  });

  it('pauses at the rate limit, then goes on', async () => {
    const { searchPixabayPhoto, PixabayBusyError } = pixabay;
    answer(() => new Response('', { status: 429 }));
    await assert.rejects(searchPixabayPhoto('soup', 'k'), PixabayBusyError);
    await assert.rejects(searchPixabayPhoto('stew', 'k'), PixabayBusyError);
    assert.equal(requests.length, 1);

    answer(found);
    clock += 61_000;
    assert.equal((await searchPixabayPhoto('stew', 'k'))?.photographerName, 'ann');
  });

  it('stops asking with a rejected key, but takes a new one', async () => {
    const { searchPixabayPhoto } = pixabay;
    answer(() => new Response('[ERROR 400] Invalid or missing API key', { status: 400 }));
    await assert.rejects(searchPixabayPhoto('soup', 'bad'), /rejected/);
    await assert.rejects(searchPixabayPhoto('stew', 'bad'), /rejected/);
    assert.equal(requests.length, 1);
    answer(found);
    assert.ok(await searchPixabayPhoto('stew', 'good'));
  });

  it('fails, rather than reporting no match, when Pixabay is down', async () => {
    const { searchPixabayPhoto } = pixabay;
    answer(() => new Response('', { status: 503 }));
    await assert.rejects(searchPixabayPhoto('soup', 'k'), /503/);
  });

  it('runs a few at a time, and all of them', async () => {
    const { searchPixabayPhoto } = pixabay;
    let now = 0;
    let most = 0;
    answer(async () => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 2));
      now--;
      return found();
    });
    const hits = await Promise.all(Array.from({ length: 40 }, (_, i) => searchPixabayPhoto(`r${i}`, 'k')));
    assert.equal(hits.filter(Boolean).length, 40);
    assert.equal(most, 6);
  });
});

describe('getPixabayCacheEntry', () => {
  it('keeps hits, and trusts only recent misses that were real', async () => {
    const at = Date.now();
    const hit = { urlLarge: 'l', urlWeb: 'w', photographerName: 'ann', pageUrl: 'p' };
    const stored = JSON.stringify({
      hit,
      recent: { failed: true, at: at - DAY, noMatch: true },
      old: { failed: true, at: at - 8 * DAY, noMatch: true },
      earlierVersion: { failed: true, at },
    });
    (globalThis as { window?: unknown }).window = { localStorage: { getItem: () => stored } };
    const { getPixabayCacheEntry } = pixabay;
    assert.deepEqual(getPixabayCacheEntry('hit'), hit);
    assert.ok(getPixabayCacheEntry('recent')?.failed);
    assert.equal(getPixabayCacheEntry('old'), null);
    assert.equal(getPixabayCacheEntry('earlierVersion'), null);
    assert.equal(getPixabayCacheEntry('never seen'), null);
  });
});
