import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { fetchAsGuest, fetchAsOwner, parseJson } from './helpers/http.ts';

// The harness is not the Pi image: no helper socket, no PANTRY_UPDATE_DIR. So
// this covers the HTTP surface and that such an install leaves itself alone.
// The install itself is covered by the unit tests in src/update_apply.rs.

const post = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('software updates', () => {
  it('GET /api/version says which version answers', async () => {
    const res = await fetchAsGuest('/api/version');
    assert.equal(res.status, 200);
    assert.match(parseJson<{ version: string }>(res).version, /^\d+\.\d+\.\d+/);
  });

  it('is off, and unsupported, outside the Pi image', async () => {
    const res = await fetchAsOwner('/api/update/status');
    assert.equal(res.status, 200);
    const body = parseJson<Record<string, unknown>>(res);
    assert.equal(body.supported, false);
    assert.equal(body.auto, false);
    assert.equal(body.autoChosen, false);
    assert.equal(body.state, 'idle');
    assert.equal(body.canChange, true);
    assert.match(String(body.version), /^\d+\.\d+\.\d+/);
  });

  it('will not check or install where it is unsupported', async () => {
    for (const path of ['/api/update/check', '/api/update/install']) {
      const res = await fetchAsOwner(path, post({}));
      assert.equal(res.status, 409, path);
      assert.ok(parseJson<{ error: string }>(res).error);
    }
  });

  it('guests can look but not touch', async () => {
    const status = await fetchAsGuest('/api/update/status');
    assert.equal(parseJson<{ canChange: boolean }>(status).canChange, false);
    for (const path of ['auto', 'check', 'install']) {
      const res = await fetchAsGuest(`/api/update/${path}`, post({ on: true }));
      assert.equal(res.status, 403, path);
    }
  });

  it('remembers the automatic setting, and saving other settings keeps it', async () => {
    const on = await fetchAsOwner('/api/update/auto', post({ on: true }));
    assert.equal(parseJson<{ auto: boolean }>(on).auto, true);
    await fetchAsOwner('/api/settings-write', post({ values: { SHOW_COCKTAILDB: true } }));
    const status = await fetchAsOwner('/api/update/status');
    assert.equal(parseJson<{ auto: boolean }>(status).auto, true);
    const off = await fetchAsOwner('/api/update/auto', post({ on: false }));
    assert.equal(parseJson<{ auto: boolean }>(off).auto, false);
    // An "off" the owner chose is not the same as never having been asked.
    const after = await fetchAsOwner('/api/update/status');
    assert.equal(parseJson<{ autoChosen: boolean }>(after).autoChosen, true);
    assert.equal((await fetchAsOwner('/api/update/auto', post({}))).status, 422);
    await fetchAsOwner('/api/settings-write', post({ values: { SHOW_COCKTAILDB: null } }));
  });
});
