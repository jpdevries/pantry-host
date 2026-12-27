import { describe, it, before, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { harness } from './helpers/harness.ts';

// The MCP server's HTTP transport keeps sessions in memory, so a restart
// forgets them. A client holding an old session ID must get 404 (MCP spec,
// Streamable HTTP, "Session Management"): that is its cue to initialize again.
// A 400 left Hermes failing every tool call until it was reconnected by hand.
const REPO = join(import.meta.dirname, '..', '..');
const TSX_LOADER = join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs');
// Same constraint as mcp-books.test.ts: MCP_NODE points at a Node 20 binary.
const MCP_NODE = process.env.MCP_NODE || process.execPath;
const API_KEY = 'test-key';

async function freePort(): Promise<number> {
  const srv = createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address() as AddressInfo;
  srv.close();
  await once(srv, 'close');
  return port;
}

describe('MCP over HTTP: sessions', () => {
  let port: number;
  let child: ChildProcess | undefined;

  async function start(): Promise<void> {
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    // --import, not the tsx CLI: the CLI runs the server in a child of its
    // own, and stop() has to end the server itself.
    child = spawn(MCP_NODE, ['--import', TSX_LOADER, join(REPO, 'packages', 'mcp', 'src', 'index.ts'), '--http'], {
      env: { ...env, MCP_PORT: String(port), MCP_API_KEY: API_KEY, GRAPHQL_URL: `${harness().url}/graphql` },
      stdio: 'ignore',
    });
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) break;
      if (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'OPTIONS' }).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`The MCP server didn't start under ${MCP_NODE}. Set MCP_NODE to a Node 20 binary.`);
  }

  async function stop(): Promise<void> {
    const c = child;
    child = undefined;
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    const exited = once(c, 'exit');
    c.kill('SIGKILL');
    await exited;
  }

  function send(method: string, sessionId?: string, body?: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/mcp`, {
      method,
      headers: {
        authorization: `Bearer ${API_KEY}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  const listTools = { jsonrpc: '2.0', id: 2, method: 'tools/list' };

  async function initialize(): Promise<string> {
    const res = await send('POST', undefined, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-http-session-test', version: '1.0.0' } },
    });
    assert.equal(res.status, 200);
    await res.text();
    const id = res.headers.get('mcp-session-id');
    assert.ok(id, 'initialize returned no session ID');
    return id;
  }

  before(async () => {
    port = await freePort();
    await start();
  });

  after(stop);

  it('answers 404 to a session from before a restart, and accepts a new one', async () => {
    const old = await initialize();
    const ok = await send('POST', old, listTools);
    assert.equal(ok.status, 200);
    await ok.text();

    await stop();
    await start();

    const stale = await send('POST', old, listTools);
    assert.equal(stale.status, 404);
    const body = await stale.text();
    assert.deepEqual(JSON.parse(body), { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found: no valid session ID' }, id: null });
    // IronClaw 0.23 initializes again only when the first 200 characters of
    // the body say this; it doesn't act on the 404 itself.
    assert.match(body.slice(0, 200), /no valid session id/i);

    const fresh = await send('POST', await initialize(), listTools);
    assert.equal(fresh.status, 200);
    await fresh.text();
  });

  it('answers 404 to an unknown session on GET and DELETE too', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await send(method, 'no-such-session');
      assert.equal(res.status, 404, method);
      await res.text();
    }
  });

  it('still answers 400 when the session ID is missing', async () => {
    const res = await send('GET');
    assert.equal(res.status, 400);
    await res.text();
  });

  it('checks the API key before the session', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET', headers: { 'mcp-session-id': 'no-such-session' } });
    assert.equal(res.status, 401);
    await res.text();
  });
});
