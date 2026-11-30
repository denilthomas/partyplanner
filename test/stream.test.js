// Streaming: Claude's tool input arrives a few characters at a time; we act
// on each complete piece as soon as it's written.
process.env.ANTHROPIC_API_KEY = 'sk-test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parsePartialJson } = require('../lib/partial-json');

test('partial JSON: everything complete so far, nothing half-written', () => {
  assert.equal(parsePartialJson(''), undefined);
  assert.deepEqual(parsePartialJson('{"a":1,"b":[{"x":"hi"},{"x":"wo'), { a: 1, b: [{ x: 'hi' }, {}] });
  assert.deepEqual(parsePartialJson('{"name":"Cherry \\"Top\\"","pieces":['), { name: 'Cherry "Top"', pieces: [] });
  assert.deepEqual(parsePartialJson('{"n":12'), {}, 'a number may still be growing');
  assert.deepEqual(parsePartialJson('{"ok":true,"n":12,'), { ok: true, n: 12 });
  assert.deepEqual(parsePartialJson('{"na'), {});
});

test('streamed tool input: onPartial sees it grow, then the whole thing', async () => {
  const { streamAgentTool } = require('../server.js')._board;
  const input = { look: { name: 'Wild ONE', pieces: [{ item_name: 'a' }, { item_name: 'b' }] } };
  const json = JSON.stringify(input);
  const chunks = [];
  for (let i = 0; i < json.length; i += 7) {
    chunks.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(i, i + 7) } })}\n\n`);
  }
  const realFetch = global.fetch;
  let body;
  global.fetch = async (url, init) => {
    body = JSON.parse(init.body);
    assert.ok(init.signal, 'every call has a time limit');
    const enc = new TextEncoder();
    // split SSE lines across network chunks too
    const raw = enc.encode(chunks.join(''));
    const stream = new ReadableStream({ start(c) { for (let i = 0; i < raw.length; i += 13) c.enqueue(raw.slice(i, i + 13)); c.close(); } });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const seen = [];
  const out = await streamAgentTool({ system: 's', tool: { name: 't', input_schema: {} }, messages: [], onPartial: (p, final) => seen.push({ n: (p.look?.pieces || []).length, final }) });
  global.fetch = realFetch;
  assert.equal(body.stream, true);
  assert.deepEqual(out, input);
  assert.equal(seen.at(-1).final, true);
  assert.ok(seen.filter((s) => !s.final).length > 3, 'partial updates along the way');
  assert.ok(seen.some((s) => !s.final && s.n === 1), 'saw the first piece before the second');
});

test('search ladder leads with the theme and occasion, plain words only', () => {
  const { queryLadder } = require('../server.js')._board;
  const ladder = queryLadder({ item_name: 'cupcake stand', search_query: 'burgundy botanical cherry cupcake stand' }, { theme: 'cherries', occasion: 'Baby shower' });
  assert.deepEqual(ladder, ['burgundy botanical cherry cupcake stand', 'cherries baby shower cupcake stand', 'cupcake stand']);
  assert.equal(queryLadder({ item_name: 'plates' }, { theme: 'dinosaur', occasion: "Kid's 1st birthday" })[1], 'dinosaur first birthday plates');
});
