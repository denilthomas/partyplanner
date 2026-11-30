// Fit check: a fast model picks the first listing that fits the party and the
// look; the big setup pieces are checked with their photos.
process.env.ANTHROPIC_API_KEY = 'sk-test';
process.env.SERPER_API_KEY = 'serper-test';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const realFetch = global.fetch;
let fitCalls = [];
let answer = () => ({ index: 0 });
let fail = null; // (body) => error message to return as a 400, or null

global.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.anthropic.com')) {
    const body = JSON.parse(init.body);
    fitCalls.push(body);
    const msg = fail && fail(body);
    if (msg) return new Response(JSON.stringify({ error: { message: msg } }), { status: 400 });
    return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 't', name: body.tools[0].name, input: answer(body) }] }), { status: 200 });
  }
  if (u.startsWith('https://google.serper.dev')) {
    const q = JSON.parse(init.body).q;
    return new Response(JSON.stringify({ shopping: [
      { title: `${q} rainbow red`, price: '$1.00', source: 'Walmart', link: `https://www.walmart.com/ip/${encodeURIComponent(q)}/1`, imageUrl: 'https://img/r.jpg' },
      { title: `${q} emerald`, price: '$9.00', source: 'Target', link: `https://www.target.com/p/${encodeURIComponent(q)}/-/2`, imageUrl: 'https://img/e.jpg' },
    ] }), { status: 200 });
  }
  return realFetch(url, init);
};

const { fitCheck, chooseFrom, findBoardProduct, FIT_SYSTEM } = require('../server.js')._board;

const ctx = { occasion: 'Retirement', look: 'Country Club Classic', description: 'Emerald and gold', palette: ['#1f5c3a', '#c9a227'] };
const cand = (name, image = 'https://img/x.jpg') => ({ name, price: 20, retailer: 'Etsy', image, url: `https://www.etsy.com/listing/${encodeURIComponent(name)}` });

beforeEach(() => { fitCalls = []; answer = () => ({ index: 0 }); fail = null; delete process.env.FIT_CHECK; });

test('setup piece: photos are checked, and a listing shot at someone else\'s party is skipped', async () => {
  answer = () => ({ index: 1, reason: 'Listing 0 shows a baby shower sign' });
  const used = new Set();
  const results = [cand('Sage Gold Balloon Arch (Baby Chatha shower)', 'https://img/baby.jpg'), cand('Emerald Gold Balloon Arch Kit', 'https://img/arch.jpg'), cand('Gold Arch Kit')];
  const { c } = await chooseFrom(results, { item_name: 'balloon garland arch kit', shot: 'setup' }, used, ctx);
  assert.equal(c.name, 'Emerald Gold Balloon Arch Kit');
  const content = fitCalls[0].messages[0].content;
  assert.ok(Array.isArray(content), 'setup check includes photos');
  assert.deepEqual(content.filter((b) => b.type === 'image').map((b) => b.source.url), ['https://img/baby.jpg', 'https://img/arch.jpg', 'https://img/x.jpg']);
  assert.match(content[0].text, /Party: Retirement/);
  assert.match(content[0].text, /Look: Country Club Classic — Emerald and gold/);
  assert.equal(fitCalls[0].tool_choice.name, 'choose_listing');
  assert.match(FIT_SYSTEM, /different occasion/);
  assert.ok(used.size > 0, 'the chosen listing is claimed for this board');
});

const golf = { ...ctx, theme: 'golf' };

test('themed detail piece: text-only check; when nothing fits, search tries theme + occasion next', async () => {
  answer = (body) => (body.messages[0].content.includes('emerald golf paper plates rainbow red') ? { index: -1 } : { index: 1 });
  const misses = [];
  const c = await findBoardProduct({ item_name: 'golf paper plates', shot: 'detail', search_query: 'emerald golf paper plates' }, new Set(), misses, golf);
  assert.equal(typeof fitCalls[0].messages[0].content, 'string', 'detail checks are text only (cheaper)');
  assert.equal(c.name, 'retirement golf paper plates emerald', 'second search (theme + occasion + item), fit picked listing 1');
  assert.equal(misses.length, 0);
});

test('a piece where nothing fits anywhere is left off, and the reason is logged', async () => {
  answer = () => ({ index: -1 });
  const misses = [];
  const c = await findBoardProduct({ item_name: 'golf plates', shot: 'detail', search_query: 'emerald golf plates' }, new Set(), misses, golf);
  assert.equal(c, null);
  assert.equal(misses[0].rejected_by_fit, 4, 'three searches + kit search, all rejected');
});

test('plain basics skip the check; the big photo, themed, licensed and personalized pieces get it', async () => {
  const { needsFitCheck } = require('../server.js')._board;
  const { c } = await chooseFrom([cand('White Plates A'), cand('White Plates B')], { item_name: 'white paper plates', shot: 'detail', search_query: 'white paper plates' }, new Set(), golf);
  assert.equal(c.name, 'White Plates A');
  assert.equal(fitCalls.length, 0, 'no check, no wait');
  assert.equal(needsFitCheck({ shot: 'setup' }, golf), true);
  assert.equal(needsFitCheck({ search_query: 'golf ball cake topper' }, golf), true);
  assert.equal(needsFitCheck({ search_query: 'cherry cupcake stand' }, { theme: 'cherries' }), true, 'cherries ~ cherry');
  assert.equal(needsFitCheck({ search_query: 'cake topper', personalized: true }, golf), true);
  assert.equal(needsFitCheck({ search_query: 'red napkins', licensed: true }, golf), true);
  assert.equal(needsFitCheck({ search_query: 'gold cups' }, golf), false);
});

test('if the check fails, the board still fills (search order)', async () => {
  fail = () => 'overloaded';
  const { c } = await chooseFrom([cand('A'), cand('B')], { item_name: 'plates', shot: 'detail' }, new Set(), ctx);
  assert.equal(c.name, 'A');
});

test('if photos cannot be fetched, it checks again without them', async () => {
  fail = (body) => (Array.isArray(body.messages[0].content) ? 'Could not process image' : null);
  answer = () => ({ index: 1 });
  const { c } = await chooseFrom([cand('A'), cand('B')], { item_name: 'arch', shot: 'setup' }, new Set(), ctx);
  assert.equal(c.name, 'B');
  assert.equal(fitCalls.length, 2);
});

test('if the fast model is unavailable, it switches to the main model', async () => {
  fail = (body) => (body.model === 'claude-haiku-4-5' ? 'model: claude-haiku-4-5 not found' : null);
  answer = () => ({ index: 1 });
  const i = await fitCheck({ item_name: 'plates', shot: 'detail' }, [cand('A'), cand('B')], ctx);
  assert.equal(i, 1);
  assert.equal(fitCalls.at(-1).model, 'claude-sonnet-4-6');
  const j = await fitCheck({ item_name: 'cups', shot: 'detail' }, [cand('C'), cand('D')], ctx);
  assert.equal(j, 1);
  assert.equal(fitCalls.at(-1).model, 'claude-sonnet-4-6', 'remembers the switch');
});

test('FIT_CHECK=off skips the check entirely', async () => {
  process.env.FIT_CHECK = 'off';
  const { c } = await chooseFrom([cand('A'), cand('B')], { item_name: 'plates', shot: 'detail' }, new Set(), ctx);
  assert.equal(c.name, 'A');
  assert.equal(fitCalls.length, 0);
});

test('an out-of-range answer is ignored (search order)', async () => {
  answer = () => ({ index: 7 });
  const { c } = await chooseFrom([cand('A'), cand('B')], { item_name: 'plates', shot: 'detail' }, new Set(), ctx);
  assert.equal(c.name, 'A');
});
