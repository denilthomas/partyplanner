// /api/directions: one sentence in → plan details + 3 looks with real products.
// /api/moodboard with a chosen look keeps its name, palette and found pieces.
process.env.ANTHROPIC_API_KEY = 'sk-test';
process.env.SERPER_API_KEY = 'serper-test';
process.env.FIT_CHECK = 'off'; // fit check has its own tests (fit.test.js)

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const realFetch = global.fetch;
const anthropicCalls = [];
const serperCalls = [];
let server, base;

const piece = (item, shot, extra = {}) => ({ item_name: item, bucket: 'tabletop', shot, search_query: `${item}`, ...extra });
const DIRECTIONS = {
  plan: { eventType: 'Retirement', guestCount: '40', honoreeName: 'Dad', budget: 'lots', setting: 'garage', partyDate: 'next week', themePreference: 'golf' },
  directions: [
    { name: 'Country Club Classic', description: 'Emerald and gold, like the 19th hole.', palette: ['#1f5c3a', '#c9a227', '#f5f0e6'], signature_motif: 'golf',
      pieces: [piece('emerald balloon garland kit', 'setup'), piece('emerald paper plates', 'detail', { pack_size: 24 }), piece('gold rim cups', 'detail', { pack_size: 20 }), piece('golf cake topper', 'detail')] },
    { name: 'Hole in One Fun', description: 'Bright greens and playful flags.', palette: ['#4caf50', '#ffffff', '#e53935'], signature_motif: 'flags',
      pieces: [piece('green white backdrop', 'setup'), piece('golf flag napkins', 'detail'), piece('emerald paper plates', 'detail'), piece('golf ball favor bags', 'detail')] },
    { name: 'Modern Fairway', description: 'Sage, cream and clean lines.', palette: ['#9cb79b', '#faf7f0', '#333333'], signature_motif: 'none',
      pieces: [piece('sage table set', 'setup'), piece('cream napkins', 'detail'), piece('sage cups', 'detail')] },
  ],
};
const BOARD = { name: 'Ignored Name', palette: ['#000000'], pieces: [piece('scorecard sign', 'detail'), piece('tee favors', 'detail')] };

before(async () => {
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.anthropic.com')) {
      const body = JSON.parse(init.body);
      anthropicCalls.push(body);
      const tool = body.tools[0].name;
      const input = tool === 'propose_directions' ? DIRECTIONS : BOARD;
      return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 't', name: tool, input }] }), { status: 200 });
    }
    if (u.startsWith('https://google.serper.dev')) {
      const body = JSON.parse(init.body);
      serperCalls.push({ url: u, q: body.q });
      if (u.includes('/images')) return new Response(JSON.stringify({ images: [] }), { status: 200 });
      // the same plates listing comes back for "emerald paper plates" in both looks
      const q = body.q;
      return new Response(JSON.stringify({ shopping: [
        { title: `${q} P1`, price: '$10.00', source: 'Target', link: `https://www.target.com/p/${encodeURIComponent(q)}/-/1`, imageUrl: 'https://img/1.jpg' },
        { title: `${q} P2`, price: '$12.00', source: 'Walmart', link: `https://www.walmart.com/ip/${encodeURIComponent(q)}/2`, imageUrl: 'https://img/2.jpg' },
      ] }), { status: 200 });
    }
    return realFetch(url, init);
  };
  const app = require('../server.js');
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
});
after(() => { server.close(); global.fetch = realFetch; });

const post = async (path, body) => {
  const r = await realFetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const type = r.headers.get('content-type') || '';
  return { status: r.status, lines: type.includes('ndjson') ? (await r.text()).trim().split('\n').map((l) => JSON.parse(l)) : null, json: type.includes('json') && !type.includes('ndjson') ? await r.json() : null };
};

test('one sentence → stated plan details + 3 looks, each with real products', async () => {
  const { status, lines } = await post('/api/directions', { text: 'golf retirement for my dad, 40 people' });
  assert.equal(status, 200);
  assert.match(anthropicCalls.at(-1).messages[0].content, /golf retirement for my dad/);

  assert.equal(lines[0].type, 'plan');
  // only well-formed details survive: guests parsed, nonsense budget/setting/date dropped
  assert.deepEqual(lines[0].plan, { eventType: 'Retirement', honoreeName: 'Dad', guestCount: 40, themePreference: 'golf' });

  assert.equal(lines[1].type, 'directions');
  assert.deepEqual(lines[1].directions.map((d) => d.name), ['Country Club Classic', 'Hole in One Fun', 'Modern Fairway']);
  assert.deepEqual(lines[1].directions[0].pieces.map((p) => p.shot), ['setup', 'detail', 'detail', 'detail']);

  const picks = lines.filter((l) => l.type === 'pick');
  assert.equal(picks.length, 11, 'one pick per piece across the 3 looks');
  assert.ok(picks.every((p) => [0, 1, 2].includes(p.dir)));
  const plates = picks.filter((p) => p.pick.item_name === 'emerald paper plates').map((p) => p.pick.product.title);
  assert.equal(new Set(plates).size, 2, 'the same listing never appears in two looks');
  assert.equal(picks.find((p) => p.dir === 0 && p.index === 1).pick.pack_size, 24);

  const imageLookups = serperCalls.filter((c) => c.url.includes('/images')).length;
  assert.equal(imageLookups, 3, 'sharp-photo lookup only for the big piece of each look');
  assert.equal(lines.at(-1).type, 'done');
});

test('empty description is a clear error', async () => {
  const { status, json } = await post('/api/directions', { text: '   ' });
  assert.equal(status, 400);
  assert.match(json.error, /celebrating/);
});

test('board from a chosen look keeps its name, palette and found pieces', async () => {
  const seed = [
    { item_name: 'emerald balloon garland kit', shot: 'setup', bucket: 'wall_backdrop', quantity: 1, product: { title: 'Emerald Garland P1', retailer: 'Target', price: 30, link: 'https://www.target.com/p/x/-/1', thumbnail: 'https://img/1.jpg' } },
    { item_name: 'emerald paper plates', shot: 'detail', bucket: 'tabletop', quantity: 2, product: { title: 'Emerald Plates P1', retailer: 'Target', price: 10, link: 'https://www.target.com/p/y/-/1', thumbnail: 'https://img/1.jpg' } },
  ];
  const direction = { name: 'Country Club Classic', description: 'Emerald and gold.', palette: ['#1f5c3a', '#c9a227'], signature_motif: 'golf' };
  const { lines } = await post('/api/moodboard', { plan: { eventType: 'Retirement' }, direction, seed });

  const msg = anthropicCalls.at(-1).messages[0].content;
  assert.match(msg, /Country Club Classic/);
  assert.match(msg, /Already on the board.*emerald balloon garland kit; emerald paper plates/);

  assert.equal(lines[0].type, 'theme');
  assert.equal(lines[0].theme.name, 'Country Club Classic', 'the chosen look, not the planner\'s new name');
  assert.deepEqual(lines[0].pieces.map((p) => p.item_name), ['emerald balloon garland kit', 'emerald paper plates', 'scorecard sign', 'tee favors']);
  const picks = lines.filter((l) => l.type === 'pick');
  assert.equal(picks.find((p) => p.index === 0).pick.product.title, 'Emerald Garland P1', 'seed pieces come back as they were');
  assert.equal(picks.length, 4);
  assert.equal(lines.at(-1).subtotal, 30 + 20 + 10 + 10);
});

test('names: lazy patterns lose to a real pun; the planner gets the bar and the season rule', () => {
  const { bestName, LAZY_NAME, DIRECTIONS_SYSTEM } = require('../server.js')._board;
  assert.equal(bestName({ name: 'Cool Blue Adventure', name_options: ['Rainbow Burst', 'Three-Rex', 'Dino-mite Day'] }), 'Three-Rex');
  assert.equal(bestName({ name: 'Some BUNNY Turned One', name_options: ['Bunny Burst'] }), 'Some BUNNY Turned One');
  assert.equal(bestName({ name: 'Magical Unicorn Dreams', name_options: [] }), 'Magical Unicorn Dreams', 'nothing better: keep it rather than blank');
  for (const lazy of ['Cool Blue Adventure', 'Rainbow Burst', 'Woodland Whimsy', 'Golden Elegance']) assert.ok(LAZY_NAME.test(lazy), lazy);
  assert.match(DIRECTIONS_SYSTEM, /Some BUNNY Turned One/);
  assert.match(DIRECTIONS_SYSTEM, /Our Little Pumpkin/);
  assert.match(DIRECTIONS_SYSTEM, /Never: adjective \+ color \+ buzzword/);
  assert.match(DIRECTIONS_SYSTEM, /kids' birthdays \(ages 2-12\) follow what the kid is into, not the season/);
  assert.match(DIRECTIONS_SYSTEM, /2 looks draw their colors and materials from the season/);
  assert.match(DIRECTIONS_SYSTEM, /Never guess a gender or relationship/);
});

test('the planner is told today\'s date (for the season) and asked for 5 name candidates', async () => {
  await post('/api/directions', { text: 'Retirement.' });
  const body = anthropicCalls.at(-1);
  assert.match(body.messages[0].content, /Today is \d{4}-\d{2}-\d{2}\./);
  assert.ok(body.tools[0].input_schema.properties.directions.items.required.includes('name_options'));
});
