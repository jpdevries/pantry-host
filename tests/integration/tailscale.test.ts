import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { fetchAsGuest, fetchAsOwner, parseJson } from './helpers/http.ts';

// The machine running the suite may really be on Tailscale, so this never
// connects or serves as the owner. What the states mean is covered by the unit
// tests in packages/server/src/tailscale.rs.

describe('Tailscale', () => {
  it('anyone can read the status, and it says who may change it', async () => {
    for (const [ask, canChange] of [[fetchAsOwner, true], [fetchAsGuest, false]] as const) {
      const res = await ask('/api/tailscale/status');
      assert.equal(res.status, 200);
      const body = parseJson<{ state: string; canChange: boolean }>(res);
      assert.equal(typeof body.state, 'string');
      assert.equal(body.canChange, canChange);
    }
  });

  it('guests cannot connect or turn HTTPS on', async () => {
    for (const path of ['connect', 'enable-serve']) {
      const res = await fetchAsGuest(`/api/tailscale/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 403, path);
    }
  });
});
