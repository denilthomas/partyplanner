// These cover live search; Remix and catalog-only are tested in catalog.test.js.
process.env.CATALOG_ONLY = '0';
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
      const i = Number((body.messages[0].content.match(/look (\d) of 3/) || [])[1]) - 1;
      const input = tool === 'propose_look' ? (i === 0 ? { plan: DIRECTIONS.plan, look: DIRECTIONS.directions[0] } : { look: DIRECTIONS.directions[i] }) : BOARD;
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

test('one sentence → stated plan details + 3 looks, written in parallel, each with real products', async () => {
  anthropicCalls.length = 0;
  serperCalls.length = 0;
  const { status, lines } = await post('/api/directions', { text: 'golf retirement for my dad, 40 people' });
  assert.equal(status, 200);
  assert.equal(anthropicCalls.length, 3, 'one Claude call per look, in parallel');
  assert.ok(anthropicCalls.every((c) => /golf retirement for my dad/.test(c.messages[0].content)));
  assert.deepEqual(anthropicCalls.map((c) => (c.messages[0].content.match(/look \d of 3 — (\w+)/) || [])[1]).sort(), ['CLASSIC', 'COLOR', 'MINIMAL']);
  assert.ok(anthropicCalls.every((c) => c.stream === true), 'streamed, so a look shows while the rest is written');
  assert.equal(anthropicCalls.filter((c) => c.tools[0].input_schema.properties.plan).length, 1, 'only one look records the plan');

  // only well-formed details survive: guests parsed, nonsense budget/setting/date dropped
  const plan = lines.find((l) => l.type === 'plan');
  assert.deepEqual(plan.plan, { eventType: 'Retirement', honoreeName: 'Dad', guestCount: 40, themePreference: 'golf' });

  const looks = lines.filter((l) => l.type === 'look').sort((a, b) => a.id - b.id);
  assert.deepEqual(looks.map((d) => d.name), ['Country Club Classic', 'Hole in One Fun', 'Modern Fairway']);
  assert.deepEqual(looks.map((d) => d.role), ['classic', 'twist', 'minimal']);
  const firstPiece = lines.findIndex((l) => l.type === 'piece' && l.dir === 0);
  assert.ok(lines.findIndex((l) => l.type === 'look' && l.id === 0) < firstPiece, 'the look shows before its tiles');
  assert.deepEqual(lines.filter((l) => l.type === 'piece' && l.dir === 0).map((p) => p.shot), ['setup', 'detail', 'detail', 'detail']);

  const picks = lines.filter((l) => l.type === 'pick');
  assert.ok(picks.every((p) => [0, 1, 2].includes(p.dir)));
  const plates = picks.filter((p) => p.pick.item_name === 'emerald paper plates').map((p) => p.pick.product.title);
  assert.equal(new Set(plates).size, 2, 'the same listing never appears in two looks');
  assert.equal(picks.find((p) => p.dir === 0 && p.index === 0).pick.item_name, 'emerald balloon garland kit');
  assert.equal(picks.find((p) => p.dir === 0 && p.item_name === undefined && p.pick.item_name === 'emerald paper plates').pick.pack_size, 24);

  // the third look only had 3 pieces: it gets broad searches so it is never thin
  const third = picks.filter((p) => p.dir === 2);
  assert.ok(third.filter((p) => p.pick.product).length >= 4, 'a thin look is topped up');
  assert.deepEqual([...new Set(third.map((p) => p.index))].sort((a, b) => a - b), third.map((_, k) => k), 'tiles numbered without gaps');
  assert.ok(serperCalls.some((c) => /^golf retirement party decorations/.test(c.q)), 'top-up searches lead with the theme and occasion');

  assert.deepEqual(lines.filter((l) => l.type === 'look_done').map((l) => l.dir).sort(), [0, 1, 2]);
  const imageLookups = serperCalls.filter((c) => c.url.includes('/images')).length;
  assert.equal(imageLookups, 3, 'sharp-photo lookup only for the big piece of each look');
  assert.equal(lines.at(-1).type, 'done');
});

test('a look that never comes back does not block the others', async () => {
  const before = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.anthropic.com') && /look 2 of 3/.test(JSON.parse(init.body).messages[0].content)) {
      return new Response('{"error":{"message":"overloaded"}}', { status: 529 });
    }
    return before(url, init);
  };
  const { status, lines } = await post('/api/directions', { text: 'golf retirement for my dad' });
  global.fetch = before;
  assert.equal(status, 200);
  assert.deepEqual(lines.filter((l) => l.type === 'look').map((l) => l.id).sort(), [0, 2]);
  assert.equal(lines.at(-1).type, 'done');
});

test('no looks at all is a clear error', async () => {
  const before = global.fetch;
  global.fetch = async (url, init) => (String(url).startsWith('https://api.anthropic.com') ? new Response('{"error":{"message":"overloaded"}}', { status: 529 }) : before(url, init));
  const { status, json } = await post('/api/directions', { text: 'golf retirement for my dad' });
  global.fetch = before;
  assert.equal(status, 502);
  assert.match(json.error, /looks/);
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
  assert.deepEqual(lines[0].pieces.map((p) => p.item_name), ['emerald balloon garland kit', 'emerald paper plates'], 'the board shows at once with what was already found');
  assert.deepEqual(lines.filter((l) => l.type === 'piece').map((p) => [p.index, p.item_name]), [[2, 'scorecard sign'], [3, 'tee favors']]);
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
  assert.match(DIRECTIONS_SYSTEM, /Never adjective \+ color \+ buzzword/);
  assert.match(DIRECTIONS_SYSTEM, /Kids' birthdays \(ages 2-12\) follow what the kid is into, not the season/);
  assert.match(DIRECTIONS_SYSTEM, /Never guess a gender or relationship/);
});

test('each look gets today\'s date (for the season), a fixed job, name candidates and the zones', async () => {
  const { LOOK_ROLES, DIRECTIONS_SYSTEM } = require('../server.js')._board;
  await post('/api/directions', { text: 'Retirement.' });
  const body = anthropicCalls.at(-1);
  assert.match(body.messages[0].content, /Today is \d{4}-\d{2}-\d{2}\./);
  assert.ok(body.tools[0].input_schema.properties.look.properties.name_source, 'says whether the name came from the bank');
  assert.equal(body.model, 'claude-haiku-4-5', 'looks are written by the fast model');
  assert.match(LOOK_ROLES.find((r) => r.key === 'twist').brief, /season of the party date/);
  assert.match(LOOK_ROLES.find((r) => r.key === 'minimal').brief, /No balloons/);
  assert.match(LOOK_ROLES.find((r) => r.key === 'minimal').brief, /not white by default/);
  assert.match(LOOK_ROLES.find((r) => r.key === 'classic').brief, /balloon/);
  assert.match(DIRECTIONS_SYSTEM, /dessert table: themed cupcake stand/);
  assert.match(DIRECTIONS_SYSTEM, /Never niche colors/);
});

test('the name bank goes to every look; a kid\'s interest party gets playful jobs', async () => {
  anthropicCalls.length = 0;
  await post('/api/directions', { text: 'Birthday for Ezra (a kid). Into: Superheroes.', plan: { eventType: 'Birthday', honoreeName: 'Ezra', themePreference: 'Superheroes' } });
  assert.equal(anthropicCalls.length, 3);
  for (const c of anthropicCalls) {
    assert.match(c.messages[0].content, /NAME BANK \(best first\):\n1\. Ezra's Super Power Hour\n2\. Calling All Heroes/);
  }
  const jobs = anthropicCalls.map((c) => (c.messages[0].content.match(/look \d of 3 — (\w+)/) || [])[1]).sort();
  assert.deepEqual(jobs, ['ALL', 'BOLD', 'PLAY'], 'no white-and-cream minimal for a superhero kid');
});

test('which jobs: kids\' interests vs showers, 1st birthdays and grown-ups', () => {
  const { rolesFor, KID_ROLES, LOOK_ROLES } = require('../server.js')._board;
  assert.equal(rolesFor('Birthday for Leo, turning 6. Into: Dinosaurs.', { honoreeAge: 6 }), KID_ROLES);
  assert.equal(rolesFor('dinosaur birthday for my 4 year old son', {}), KID_ROLES);
  assert.equal(rolesFor('Birthday, turning 1.', { honoreeAge: 1 }), LOOK_ROLES, '1st birthday: parents\' taste and the season');
  assert.equal(rolesFor('Baby shower with cherry on top theme', {}), LOOK_ROLES);
  assert.equal(rolesFor('golf retirement for my dad', {}), LOOK_ROLES);
  assert.equal(rolesFor('50th birthday, golf', { honoreeAge: 50 }), LOOK_ROLES);
});

test('a motif becomes a clean search word', () => {
  const { cleanMotif } = require('../server.js')._board;
  assert.equal(cleanMotif('comic burst / superhero shield'), 'comic burst');
  assert.equal(cleanMotif('Cherries'), 'cherries');
  assert.equal(cleanMotif('none'), '');
  assert.equal(cleanMotif('bows and ribbons'), 'bows');
});
