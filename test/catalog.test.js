// Catalog-first: reviewed products fill looks in milliseconds; live search
// only fills gaps, and what it finds waits for review. Stocking and review
// run from the admin page.
process.env.ANTHROPIC_API_KEY = 'sk-test';
process.env.SERPER_API_KEY = 'serper-test';
process.env.FIT_CHECK = 'off';
process.env.ADMIN_TOKEN = 'secret-code';
delete process.env.DATABASE_URL;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { memoryCatalog, pgCatalog, norm } = require('../lib/catalog');

const realFetch = global.fetch;
const serperCalls = [];
const tagCalls = [];
let server, base, app;

const piece = (item, zone, extra = {}) => ({ item_name: item, bucket: 'tabletop', shot: zone === 'statement' ? 'setup' : 'detail', zone, search_query: `cherry ${item}`, ...extra });
const LOOK = (name, pieces) => ({ name, description: 'Red gingham and cherries.', palette: ['#c62828', '#ffffff'], signature_motif: 'cherries', pieces });
const LOOKS = [
  LOOK('The Cherry on Top Is on the Way', [piece('balloon garland kit', 'statement'), piece('cupcake stand', 'dessert'), piece('paper plates', 'tabletop'), piece('napkins', 'tabletop')]),
  LOOK('Cherry Picked', [piece('backdrop', 'statement'), piece('cake topper', 'dessert'), piece('cups', 'tabletop'), piece('favor bags', 'favors')]),
  LOOK('Sweet Little Cherry', [piece('satin bows', 'statement'), piece('dessert plates', 'dessert'), piece('table cover', 'tabletop'), piece('centerpiece', 'accent')]),
];

before(async () => {
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.anthropic.com')) {
      const body = JSON.parse(init.body);
      const tool = body.tools[0].name;
      if (tool === 'tag_listings') {
        tagCalls.push(body);
        const c = body.messages[0].content;
        const text = typeof c === 'string' ? c : c.map((b) => b.text || '').join('\n');
        const lines = text.split('\n').filter((l) => /^\d+\. /.test(l));
        // not party supplies: yoga pants, and (for the stocking test) one favor-bag result
        const listings = lines.map((l, i) => ({ i, item_type: 'cupcake toppers', zones: ['dessert'], themes: ['cherries'], colors: ['red'], occasions: ['baby shower', 'birthday'], styles: ['classic'], keep: !/yoga|favor bags B/i.test(l) }));
        return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 't', name: tool, input: { listings } }] }), { status: 200 });
      }
      const i = Number((body.messages[0].content.match(/look (\d) of 3/) || [])[1]) - 1;
      const input = i === 0 ? { plan: { eventType: 'Baby shower', themePreference: 'cherry on top' }, look: LOOKS[0] } : { look: LOOKS[i] };
      return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 't', name: tool, input }] }), { status: 200 });
    }
    if (u.startsWith('https://www.etsy.com/listing/777')) {
      return new Response('<meta property="og:title" content="Cherry gingham banner"><meta property="og:image" content="https://i.etsystatic.com/banner.jpg"><meta property="product:price:amount" content="16.00">', { status: 200 });
    }
    if (u.startsWith('https://a.co/d/yoga')) { // Amazon serves the server some other product
      const r = new Response('<link rel="canonical" href="https://www.amazon.com/CRZ-YOGA/dp/B0YOGA0000"><span id="productTitle">CRZ YOGA Womens High Rise Leggings</span><img data-old-hires="https://m.media-amazon.com/yoga.jpg"><span class="a-offscreen">$32.00</span>', { status: 200 });
      Object.defineProperty(r, 'url', { value: 'https://www.amazon.com/CRZ-YOGA/dp/B0YOGA0000' });
      return r;
    }
    if (u.startsWith('https://www.amazon.com/')) return new Response('<title>Robot Check</title> captcha', { status: 503 });
    if (u.startsWith('https://google.serper.dev')) {
      const q = JSON.parse(init.body).q;
      serperCalls.push(q);
      if (u.includes('/images') && /site:amazon\.com/.test(q)) {
        const base = q.replace(' site:amazon.com', '');
        return new Response(JSON.stringify({ images: [
          { title: `Amazon.com : ${base} Amazon pick : Toys & Games`, imageUrl: 'https://m.media-amazon.com/a.jpg', link: `https://www.amazon.com/${encodeURIComponent(base)}/dp/B0${String(base.length).padStart(8, '0')}` },
          { title: 'Not a product page', imageUrl: 'https://x/y.jpg', link: 'https://www.amazon.com/s?k=x' },
        ] }), { status: 200 });
      }
      if (u.includes('/images')) return new Response(JSON.stringify({ images: [] }), { status: 200 });
      return new Response(JSON.stringify({ shopping: [
        { title: `${q} A`, price: '$9.00', source: 'Etsy', link: `https://www.etsy.com/listing/${encodeURIComponent(q)}-a`, imageUrl: 'https://img/a.jpg' },
        { title: `${q} B`, price: '$11.00', source: 'Amazon', link: `https://www.amazon.com/dp/${encodeURIComponent(q)}-b`, imageUrl: 'https://img/b.jpg' },
      ] }), { status: 200 });
    }
    return realFetch(url, init);
  };
  app = require('../server.js');
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
});
after(() => { server.close(); global.fetch = realFetch; });

const call = async (method, path, body, token = 'secret-code') => {
  const r = await realFetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { 'x-admin-token': token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const type = r.headers.get('content-type') || '';
  if (type.includes('ndjson')) return { status: r.status, lines: (await r.text()).trim().split('\n').map((l) => JSON.parse(l)) };
  return { status: r.status, json: type.includes('json') ? await r.json() : null, text: type.includes('html') ? await r.text() : null };
};

// ---------- the store ----------
async function storeContract(c) {
  await c.init();
  await c.clear();
  await c.upsert([
    { store: 'Etsy', title: 'Cherry cupcake stand', price: 24, link: 'https://etsy.com/listing/1', image: 'i', item_type: 'cupcake stand', zones: ['dessert'], themes: ['Cherries'], colors: ['red'], occasions: ['baby shower'], seed_theme: 'cherry', tagged: true },
    { store: 'Amazon', title: 'Happy 5th Birthday cherry topper', price: 8, link: 'https://amazon.com/dp/2', image: 'i', item_type: 'cake topper', zones: ['dessert'], themes: ['cherry'], occasions: ['birthday'], shows_text: 'Happy 5th Birthday', seed_theme: 'cherry' },
    { store: 'Target', title: 'Paw Patrol plates', price: 5, link: 'https://target.com/p/3', image: 'i', zones: ['tabletop'], themes: ['paw patrol'], licensed: true, seed_theme: 'paw patrol' },
  ]);
  assert.equal((await c.find({ zone: 'dessert', themes: ['cherry'] })).length, 0, 'nothing shows until a person keeps it');
  for (const p of await c.list({ status: 'pending' })) await c.update(p.id, { status: 'approved' });
  const shower = await c.find({ zone: 'dessert', themes: ['cherries'], occasion: 'baby shower', item: 'cupcake stand' });
  assert.deepEqual(shower.map((p) => p.title), ['Cherry cupcake stand'], 'a "Happy 5th Birthday" item never reaches a baby shower');
  assert.equal((await c.find({ zone: 'tabletop', themes: ['cherry'] })).length, 0, 'a character only for a party that asked for it');
  assert.equal((await c.find({ zone: 'tabletop', themes: ['paw patrol'] })).length, 1);
  const [stand] = shower;
  assert.equal((await c.find({ zone: 'dessert', themes: ['cherry'], occasion: 'baby shower', exclude: new Set([stand.key]) })).length, 0, 'no item twice');
  // a re-import refreshes the price, never the tags or the decision
  await c.update(stand.id, { status: 'cut', colors: ['red', 'white'] });
  const { added } = await c.upsert([{ store: 'Etsy', title: 'Cherry cupcake stand', price: 26, link: 'https://etsy.com/listing/1?ref=new', image: 'i2', themes: ['other'] }]);
  assert.equal(added, 0);
  const [again] = (await c.list({ status: 'cut' }));
  assert.deepEqual([again.price, again.status, again.colors, again.themes], [26, 'cut', ['red', 'white'], ['cherry']]);
  const stats = await c.stats();
  assert.deepEqual([stats.approved, stats.cut, stats.themes.cherry.approved], [2, 1, 1]);
}

test('catalog: only kept items show; occasion, characters and repeats are respected; re-imports keep decisions', async () => {
  await storeContract(memoryCatalog());
});

test('catalog on Postgres behaves the same', { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run' }, async () => {
  const c = pgCatalog(process.env.TEST_DATABASE_URL);
  try { await storeContract(c); } finally { await c.end(); }
});

test('theme words: plurals and case are one word', () => {
  assert.equal(norm('Cherries'), 'cherry');
  assert.equal(norm('Superheroes'), 'superhero');
  assert.equal(norm('Paw Patrol'), 'paw patrol');
  assert.equal(norm('dress'), 'dress');
});

// ---------- admin ----------
test('the review page and its API need the admin code', async () => {
  const page = await call('GET', '/review', null, null);
  assert.equal(page.status, 200);
  assert.match(page.text, /Review the catalog/);
  assert.equal((await call('GET', '/api/admin/stats', null, null)).status, 401);
  assert.equal((await call('GET', '/api/admin/stats', null, 'wrong')).status, 401);
  const ok = await call('GET', '/api/admin/stats');
  assert.equal(ok.status, 200);
  assert.equal(ok.json.store, 'memory');
  assert.ok(ok.json.themes_planned.includes('cherry'));
});

test('stocking a theme: searches each party zone, tags with Claude, drops non-party items, waits for review', async () => {
  serperCalls.length = 0;
  const started = await call('POST', '/api/admin/seed', { themes: ['cherry'] });
  assert.equal(started.status, 200);
  for (let i = 0; i < 50 && app._seedJob.running; i++) await new Promise((r) => setTimeout(r, 50));
  const job = app._seedJob;
  assert.equal(job.running, false);
  assert.equal(job.error, null);
  assert.ok(serperCalls.includes('cherry cupcake stand') && serperCalls.includes('cherry mom to be sash') && serperCalls.includes('cherry balloon garland kit'), serperCalls.join(' | '));
  assert.equal(job.done, job.total);
  assert.ok(tagCalls.length >= 1 && tagCalls[0].model === 'claude-haiku-4-5');
  assert.ok(job.dropped > 0, 'Claude said "not party supplies": left out');
  const { json } = await call('GET', '/api/admin/products?status=pending&theme=cherry');
  assert.equal(json.products.length, job.added);
  assert.ok(json.products.every((p) => p.tagged && p.themes.includes('cherry') && p.status === 'pending'));
  const amazon = json.products.filter((p) => p.store === 'Amazon' && /^https:\/\/www\.amazon\.com\/dp\/B0/.test(p.link));
  assert.ok(amazon.length >= 10, 'Amazon items found through image search, one per stocking search');
  assert.ok(amazon.some((p) => p.title === 'cherry cupcake stand Amazon pick'), 'the "Amazon.com :" prefix and category suffix are trimmed');
  assert.ok(serperCalls.includes('cherry cupcake stand site:amazon.com'));
});

test('review: keep one, cut one, fix tags, keep the rest in bulk', async () => {
  const { json } = await call('GET', '/api/admin/products?status=pending&theme=cherry');
  const [a, b, ...rest] = json.products;
  assert.equal((await call('POST', `/api/admin/products/${a.id}`, { status: 'approved', zones: ['statement'], key: 'hacked' })).json.product.zones[0], 'statement');
  assert.equal((await call('POST', `/api/admin/products/${b.id}`, { status: 'cut' })).json.product.status, 'cut');
  assert.equal((await call('POST', '/api/admin/products', { ids: rest.map((p) => p.id), status: 'approved' })).json.updated, rest.length);
  assert.equal((await call('POST', '/api/admin/products', { ids: [a.id], status: 'deleted' })).status, 400);
  const stats = (await call('GET', '/api/admin/stats')).json;
  assert.equal(stats.themes.cherry.cut, 1);
  assert.equal(stats.themes.cherry.approved, rest.length + 1);
});

// ---------- looks ----------
test('looks come from the catalog first; only gaps search, and their finds wait for review', async () => {
  process.env.CATALOG_ONLY = '0'; // live search for gaps (the old way; curated themes now stay in the catalog)
  // nothing kept for favors: that piece is a gap
  const kept = (await call('GET', '/api/admin/products?status=approved&limit=200')).json.products;
  await call('POST', '/api/admin/products', { ids: kept.filter((p) => p.zones.includes('favors')).map((p) => p.id), status: 'cut' });
  serperCalls.length = 0;
  const { status, lines } = await call('POST', '/api/directions', { text: 'Baby shower with cherry on top theme' }, null);
  assert.equal(status, 200);
  const done = lines.at(-1);
  assert.equal(done.type, 'done');
  const fromCatalog = done.timings.catalog.reduce((a, b) => a + b, 0);
  assert.ok(fromCatalog >= 3, `kept cherry items fill pieces without a search (got ${fromCatalog})`);
  const picks = lines.filter((l) => l.type === 'pick' && l.pick.product);
  const titles = picks.map((p) => p.pick.product.title);
  assert.equal(new Set(titles).size, titles.length, 'no item twice across the looks');
  assert.ok(!titles.some((t) => /cut/.test(t)));
  assert.ok(serperCalls.length < 12 * 3, 'far fewer searches than one per piece');
  // live finds were saved for review, not shown to the next person yet
  await new Promise((r) => setTimeout(r, 50));
  const gaps = (await call('GET', '/api/admin/products?status=pending')).json.products.filter((p) => p.source === 'gap');
  assert.ok(gaps.length > 0, 'gap finds are kept for review');
  assert.ok(gaps.every((p) => p.themes.includes('cherry')));
  delete process.env.CATALOG_ONLY;
});

test('no theme word, no catalog guess: the catalog is skipped', async () => {
  const { catalogPick } = app._board;
  assert.equal(await catalogPick({ item_name: 'plates', zone: 'tabletop' }, {}), null);
});

test('your picks: paste links, each is read (or found by search), tagged and kept under the theme', async () => {
  const text = 'love these https://www.etsy.com/listing/777/cherry-banner and https://www.amazon.com/Cherry-Napkins/dp/B0CHERRY01/ref=x and https://www.amazon.com/s?k=nothing';
  const { status, json } = await call('POST', '/api/admin/picks', { text, theme: 'cherry' });
  assert.equal(status, 200);
  assert.equal(json.added, 2);
  const [etsy, amazon, bad] = json.results;
  assert.deepEqual([etsy.ok, etsy.via, etsy.title, etsy.price], [true, 'page', 'Cherry gingham banner', 16]);
  assert.deepEqual([amazon.ok, amazon.via, amazon.store], [true, 'search', 'Amazon'], 'Amazon blocked the page; search found it');
  assert.equal(bad.ok, false);
  assert.ok(json.products.every((p) => p.status === 'approved' && p.source === 'picked' && p.seed_theme === 'cherry' && p.themes.includes('cherry')));
  assert.ok(json.products.some((p) => p.link === 'https://www.amazon.com/dp/B0CHERRY01' || /amazon\.com/.test(p.link)));
  assert.equal((await call('POST', '/api/admin/picks', { text: 'no links here' })).status, 400);
  assert.equal((await call('POST', '/api/admin/picks', { text }, 'wrong')).status, 401);
});

test('a link that opens something that is not party supplies is not added, and says why', async () => {
  const { json } = await call('POST', '/api/admin/picks', { text: 'https://a.co/d/yoga123', theme: 'cherry' });
  assert.equal(json.added, 0);
  assert.equal(json.results[0].ok, false);
  assert.match(json.results[0].error, /isn't party supplies/);
  const all = (await call('GET', '/api/admin/products?status=all&limit=200')).json.products;
  assert.ok(!all.some((p) => /yoga/i.test(p.title)));
});

test('characters: a Spider-Man party never gets Batman; old items gain their character', async () => {
  const { memoryCatalog } = require('../lib/catalog');
  const c = memoryCatalog();
  await c.init();
  await c.upsert([
    { store: 'Amazon', title: 'Spiderman balloon arch kit', link: 'https://amazon.com/dp/S1', image: 'i', zones: ['statement'], themes: ['superheroes'], licensed: true, status: 'approved' },
    { store: 'Amazon', title: 'Batman balloon arch kit', link: 'https://amazon.com/dp/B1', image: 'i', zones: ['statement'], themes: ['superheroes', 'batman'], licensed: true, status: 'approved' },
    { store: 'Walmart', title: 'Bat logo balloons', link: 'https://walmart.com/ip/B2', image: 'i', zones: ['statement'], themes: ['superheroes', 'Batman'], licensed: false, status: 'approved' },
    { store: 'Etsy', title: 'Red comic burst balloon garland', link: 'https://etsy.com/listing/G1', image: 'i', zones: ['statement'], themes: ['superheroes', 'comic'], status: 'approved' },
  ]);
  const app = require('../server.js');
  await app._retagCharacters(c);
  const want = { zone: 'statement', themes: ['superhero', 'Spider-Man'], licensed: true, character: 'Spider-Man', limit: 10 };
  const titles = (await c.find(want)).map((p) => p.title);
  assert.deepEqual(titles.sort(), ['Red comic burst balloon garland', 'Spiderman balloon arch kit'], 'Spider-Man or unbranded only');
  const bat = (await c.find({ ...want, themes: ['superhero', 'batman'], character: 'batman' })).map((p) => p.title);
  assert.ok(!bat.includes('Spiderman balloon arch kit') && bat.includes('Batman balloon arch kit'));
  assert.equal((await c.list({ status: null, theme: 'spider-man' })).length, 1, 'shows under Spider-Man on the review page');
});

test('themes: only stocked ones are offered; a typed one we lack shows the closest and is noted', async () => {
  const c = app._catalog;
  const dinos = Array.from({ length: 9 }, (_, k) => ({ store: 'Etsy', title: `Dino piece ${k}`, price: 5 + k, link: `https://etsy.com/listing/dino${k}`, image: `https://img/d${k}.jpg`,
    zones: [['statement', 'dessert', 'tabletop', 'accent', 'favors', 'honoree'][k % 6]], themes: ['dinosaurs'], occasions: ['birthday'], seed_theme: 'dinosaurs', status: 'approved', tagged: true }));
  await c.upsert(dinos);
  app._resetThemeStock();
  const kid = (await call('GET', '/api/themes?occasion=Birthday&who=kid', null, null)).json.themes;
  assert.ok(kid.some((t) => t.label === 'Dinosaurs' && t.photo), 'stocked, with a photo');
  assert.ok(!kid.some((t) => t.label === 'Spider-Man'), 'not stocked yet, not offered');
  const adult = (await call('GET', '/api/themes?occasion=Birthday&who=adult', null, null)).json.themes;
  assert.ok(!adult.some((t) => t.label === 'Dinosaurs'), "kids' themes stay off grown-up parties");
  const hit = (await call('GET', '/api/themes/match?q=dino&occasion=Birthday&who=kid', null, null)).json;
  assert.equal(hit.match.label, 'Dinosaurs');
  const miss = (await call('GET', '/api/themes/match?q=farm%20animals&occasion=Birthday&who=kid', null, null)).json;
  assert.equal(miss.match, null);
  assert.ok(miss.closest.some((t) => t.label === 'Dinosaurs'));
  await new Promise((r) => setTimeout(r, 20));
  const asks = (await call('GET', '/api/admin/requests')).json.requests;
  assert.ok(asks.some((r) => r.q === 'farm animal' && r.n >= 1), 'the ask is noted for stocking');

  // a stocked theme stays in the catalog: no live searches
  serperCalls.length = 0;
  const { lines } = await call('POST', '/api/directions', { text: 'Birthday for a kid turning 6. Theme: Dinosaurs.', plan: { eventType: 'Birthday', honoreeAge: 6, themePreference: 'Dinosaurs' } }, null);
  assert.equal(lines.at(-1).type, 'done');
  assert.equal(serperCalls.length, 0, 'catalog only');
});

test('remix: a theme we do not carry borrows vetted basics by color; only themed pieces search live', async () => {
  const c = app._catalog;
  await c.upsert([
    { store: 'Amazon', title: 'Red and white gingham tablecloth', price: 12, link: 'https://amazon.com/dp/GING1', image: 'https://img/g.jpg', item_type: 'tablecloth', zones: ['tabletop'], colors: ['red', 'white'], themes: ['cherry'], occasions: ['any'], seed_theme: 'cherry', status: 'approved', tagged: true },
    { store: 'Amazon', title: 'Cherry print paper plates', price: 8, link: 'https://amazon.com/dp/CHP1', image: 'https://img/c.jpg', item_type: 'paper plates', zones: ['tabletop'], colors: ['red'], themes: ['cherry'], occasions: ['any'], seed_theme: 'cherry', status: 'approved', tagged: true },
  ]);
  const { isBasic } = require('../lib/catalog');
  const [ging, cherry] = await Promise.all(['GING1', 'CHP1'].map(async (k) => (await c.list({ status: 'approved', limit: 500 })).find((p) => p.link.includes(k))));
  assert.ok(isBasic(ging), 'a plain gingham cloth fits any theme');
  assert.ok(!isBasic(cherry), 'cherry plates belong to cherry');
  const ctx = { theme: 'farm animals', palette: ['#c0392b', '#ffffff'], occasion: 'Birthday', liveLeft: 1 };
  const used = new Set();
  const base = await app._board.findForPiece({ item_name: 'red gingham tablecloth', zone: 'tabletop', bucket: 'tableware', shot: 'detail', search_query: 'red gingham tablecloth' }, used, [], ctx, new Set());
  assert.equal(base.name, 'Red and white gingham tablecloth');
  assert.ok(base.basic && !base.fresh);
  serperCalls.length = 0;
  const themed = await app._board.findForPiece({ item_name: 'farm animals cake topper', bucket: 'tableware', shot: 'detail', search_query: 'farm animals cake topper' }, used, [], ctx, new Set());
  assert.ok(serperCalls.length > 0, 'the themed piece searched live');
  if (themed) assert.equal(themed.fresh, true);
  assert.equal(ctx.liveLeft, 0);
  serperCalls.length = 0;
  const over = await app._board.findForPiece({ item_name: 'farm animals banner', bucket: 'decor', shot: 'detail', search_query: 'farm animals banner' }, used, [], ctx, new Set());
  assert.equal(over, null, 'live budget spent: the slot shows the look colors');
  assert.equal(serperCalls.length, 0);
});
