// Lets a Siri shortcut ask one of the bots. POST {"text":"..."} -> {"response":"..."}
// Each request stands alone: Hermes gets no earlier conversation.
import { createServer } from 'node:http';

const NAME = process.env.RELAY_NAME ?? 'the bot';
const PORT = parseInt(process.env.RELAY_PORT ?? '', 10);
const HERMES_URL = `http://127.0.0.1:${process.env.HERMES_PORT}`;
const API_KEY = process.env.API_SERVER_KEY ?? '';
const MAX_WAIT = parseInt(process.env.RELAY_MAX_WAIT_MS ?? '30000', 10);
const MAX_BODY = 16 * 1024;

if (!API_KEY || !PORT || !process.env.HERMES_PORT) {
  console.error('API_SERVER_KEY, RELAY_PORT and HERMES_PORT must be set');
  process.exit(1);
}

const SPOKEN = 'Siri will read your reply aloud. Answer in one to three short plain sentences. '
  + 'No lists, no Markdown, no IDs, no links. If there are many items, name a few and say how many more. '
  + 'You cannot ask a follow-up question, so if the request is unclear, change nothing and say what was missing.';

class BadRequest extends Error {}

async function ask(text) {
  const res = await fetch(`${HERMES_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: 'hermes',
      messages: [{ role: 'system', content: SPOKEN }, { role: 'user', content: text }],
    }),
    signal: AbortSignal.timeout(MAX_WAIT),
  });
  if (!res.ok) throw new Error(`Hermes returned ${res.status}`);
  const answer = (await res.json()).choices?.[0]?.message?.content?.replace(/[*`]/g, '').trim();
  if (!answer) throw new Error('Hermes returned no answer');
  return answer;
}

const server = createServer(async (req, res) => {
  const reply = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const started = Date.now();
  try {
    // Browsers send Origin on cross-site POSTs; Shortcuts doesn't. This keeps web pages out.
    if (req.headers.origin) { reply(403, { error: 'browser requests are not allowed' }); return; }
    if (req.method !== 'POST') { res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`${NAME} relay OK`); return; }

    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY) throw new BadRequest('request too long');
    }
    let body;
    try { body = JSON.parse(raw); } catch { throw new BadRequest('not valid JSON'); }
    const text = body?.text || body?.message;
    if (typeof text !== 'string' || !text.trim()) throw new BadRequest('no text');

    reply(200, { response: await ask(text.trim()) });
    console.log(`ok ${Date.now() - started}ms`); // never what was asked
  } catch (e) {
    console.error(`${e.name}: ${e.message} ${Date.now() - started}ms`);
    if (e instanceof BadRequest) reply(400, { error: e.message });
    else if (e.name === 'TimeoutError') reply(200, { response: 'Sorry, the request timed out.' });
    else reply(502, { error: 'Hermes is not available', response: `Sorry, ${NAME} isn't available right now.` });
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`${NAME} relay on 127.0.0.1:${PORT}`));
