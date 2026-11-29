// The Utsav flow, end to end in a phone-sized browser:
// "What are we celebrating?" → 3 looks → full board → cart (guests asked there).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let server, browser;
before(async () => { server = await h.startServer(); browser = await h.launch(); });
after(async () => { await browser?.close(); server?.stop(); });

const plan = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('partyplanner')).partyPlan);

test('home asks one thing: what are we celebrating (one line + occasion chips, no pickers)', async () => {
  const { page, errors } = await h.openApp(browser, server.url);
  assert.equal(await h.text(page, '.home-heading'), 'What are we celebrating?');
  const chips = await page.$$eval('#home-occasions .pp-chip', (els) => els.map((e) => e.textContent));
  assert.ok(chips.includes('Retirement') && chips.includes('1st birthday'), chips.join());
  assert.equal(await h.visible(page, '#landing-overlay #plan-cards'), false, 'no plan rows on home');
  assert.equal(await page.$('#design-theme-btn'), null, 'no Design button');
  // everything on home fits above the sheet peek
  const m = await page.evaluate(() => ({
    chips: document.querySelector('#home-occasions').getBoundingClientRect().bottom,
    sheet: document.querySelector('#bottom-sheet').getBoundingClientRect().top,
  }));
  assert.ok(m.chips <= m.sheet, `chips (${m.chips}) above the sheet (${m.sheet})`);
  assert.equal((await h.hitTarget(page, '#home-occasions .pp-chip')).ok, true);
  assert.deepEqual(errors, []);
  await page.close();
});

test('one tap → 3 looks, each a mini board of real products', async () => {
  const { page, calls, errors } = await h.openApp(browser, server.url, {
    routes: { '/api/directions': () => ({ delay: 300, ndjson: h.looksStream() }) },
  });
  await page.evaluate(() => [...document.querySelectorAll('#home-occasions .pp-chip')].find((b) => b.textContent === 'Retirement').click());
  await h.waitFor(page, () => document.body.dataset.stage === 'directing');
  assert.equal(await h.text(page, '#directions-title'), 'Finding 3 looks…');
  assert.equal((await page.$$('.look-loading')).length, 3, 'skeletons while loading');
  await h.waitFor(page, () => document.body.dataset.stage === 'directions' && !document.querySelector('.look-card .board-skel'));

  assert.equal(calls.find((c) => c.path === '/api/directions').body.text, 'Retirement');
  const names = await page.$$eval('.look-card .look-name', (els) => els.map((e) => e.textContent));
  assert.deepEqual(names, ['Country Club Classic', 'Hole in One Fun', 'Modern Fairway']);
  assert.equal((await page.$$('.look-card[data-look="0"] .look-tile img')).length, 2);
  assert.equal((await page.$$('.look-card[data-look="0"] .look-hero')).length, 1, 'the big piece leads');
  assert.equal((await plan(page)).eventType, 'Retirement', 'plan details read from the words');
  assert.equal((await h.hitTarget(page, '.look-card[data-look="2"]')).ok, true);
  assert.deepEqual(errors, []);
  await page.close();
});

test('typing a description works too, and details in it land in the plan', async () => {
  const { page, calls } = await h.openApp(browser, server.url, {
    routes: { '/api/directions': () => ({ ndjson: h.looksStream({ eventType: 'Retirement', guestCount: 40, honoreeName: 'Dad' }) }) },
  });
  await h.startLooks(page, 'golf retirement for my dad, 40 people', { typed: true });
  assert.equal(calls.find((c) => c.path === '/api/directions').body.text, 'golf retirement for my dad, 40 people');
  const p = await plan(page);
  assert.deepEqual([p.eventType, p.guestCount, p.honoreeName], ['Retirement', 40, 'Dad']);
  assert.equal(await h.text(page, '#directions-sub'), 'For: golf retirement for my dad, 40 people');
  await page.close();
});

test('picking a look grows it into a full board that keeps its pieces', async () => {
  const { page, calls } = await h.openApp(browser, server.url);
  await h.startLooks(page);
  await h.pickLook(page, 0);
  const body = calls.find((c) => c.path === '/api/moodboard').body;
  assert.equal(body.direction.name, 'Country Club Classic');
  assert.deepEqual(body.seed.map((p) => p.product.title), ['Emerald Gold Garland Kit', 'Emerald Plates 24ct']);
  assert.equal(await h.text(page, '#board-title'), 'Country Club Classic');
  assert.equal((await page.$$('#board-setup .board-tile')).length, 1);
  assert.equal((await page.$$('#board-details .board-tile')).length, 2, 'plates + the extra piece');
  assert.equal(await h.text(page, '#board-add'), 'Add all to cart · $40.00');
  assert.equal((await h.hitTarget(page, '#board-add')).ok, true);
  await page.close();
});

test('Back walks the path in reverse: cart → board → looks → home', async () => {
  const { page } = await h.openApp(browser, server.url);
  await h.reachCart(page);
  await h.tap(page, '#cart-back');
  assert.equal(await h.stage(page), 'board');
  await h.tap(page, '#board-back');
  assert.equal(await h.stage(page), 'directions');
  assert.equal((await page.$$('.look-card')).length, 3, 'the looks are still there');
  await h.tap(page, '#directions-back');
  assert.equal(await h.stage(page), 'home');
  await page.close();
});

test('cart asks for guests, and per-guest items scale to it', async () => {
  const { page } = await h.openApp(browser, server.url);
  await h.startLooks(page);
  await h.pickLook(page, 0);
  await h.tap(page, '#board-add');
  await h.waitFor(page, () => document.body.dataset.stage === 'cart');
  assert.ok(await h.visible(page, '#field-picker'), 'guests question opens right away');
  assert.equal(await h.text(page, '#field-picker-title'), 'Guests');
  assert.equal(await h.text(page, '#cart-sub'), '3 items');
  assert.equal(await h.text(page, '#budget-label'), 'Subtotal: $40.00');
  // 40 guests: plates come 24 to a pack → 2 packs
  for (let i = 0; i < 8; i++) await h.tap(page, '#field-picker .pp-step:last-child');
  await h.tap(page, '#field-picker-done');
  assert.equal(await h.text(page, '.pp-row[data-field=guestCount] .pp-row-value'), '40 guests');
  assert.equal(await h.text(page, '#budget-label'), 'Subtotal: $50.00');
  const qty = await page.$$eval('.cart-card', (cards) => cards.map((c) => [c.querySelector('.cart-name').textContent, c.querySelector('.cart-qty').textContent]));
  assert.deepEqual(qty, [['emerald balloon garland kit', '1'], ['emerald paper plates', '2'], ['scorecard welcome sign', '1']]);
  // budget is optional and lives here too
  await page.click('#plan-cards .pp-row[data-field=budget]');
  await page.evaluate(() => [...document.querySelectorAll('#field-picker .pp-chip')].find((b) => b.textContent === '$100–300').click());
  assert.equal(await h.text(page, '#budget-label'), "You've used $50.00 of $200.00");
  await page.close();
});

test('"Show me 3 different looks" keeps the plan; a new celebration starts fresh', async () => {
  const { page, calls } = await h.openApp(browser, server.url, {
    routes: { '/api/directions': () => ({ ndjson: h.looksStream({ eventType: 'Retirement', guestCount: 40 }) }) },
  });
  await h.startLooks(page, 'golf retirement, 40 people', { typed: true });
  await page.$eval('.looks-again', (b) => b.click());
  await h.waitFor(page, () => document.body.dataset.stage === 'directions' && !document.querySelector('.look-card .board-skel'));
  const again = calls.filter((c) => c.path === '/api/directions')[1].body;
  assert.equal(again.text, 'golf retirement, 40 people');
  assert.equal(again.plan.guestCount, 40, 'known details go along');

  await h.tap(page, '#directions-back');
  await page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem('partyplanner'));
    s.partyPlan.budget = 999; localStorage.setItem('partyplanner', JSON.stringify(s));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await h.ready(page);
  await h.startLooks(page, 'Baby shower');
  const fresh = calls.filter((c) => c.path === '/api/directions').at(-1).body;
  assert.equal(fresh.plan.budget, null, 'a new celebration does not inherit the old budget');
  await page.close();
});

test('reload resumes where you were: looks, board, cart', async () => {
  const { page } = await h.openApp(browser, server.url);
  await h.startLooks(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await h.ready(page);
  assert.equal(await h.stage(page), 'directions');
  assert.equal((await page.$$('.look-card')).length, 3);
  await h.pickLook(page, 1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await h.ready(page);
  assert.equal(await h.stage(page), 'board');
  assert.equal(await h.text(page, '#board-title'), 'Hole in One Fun');
  await h.tap(page, '#board-back');
  assert.equal(await h.stage(page), 'directions', 'Back still reaches the looks after a reload');
  await page.close();
});

test('failures are retryable: looks and board', async () => {
  let d = 0, b = 0;
  const { page } = await h.openApp(browser, server.url, {
    routes: {
      '/api/directions': () => (d++ === 0 ? { status: 500, json: { error: 'Could not come up with looks' } } : { ndjson: h.looksStream() }),
      '/api/moodboard': (body) => (b++ === 0 ? { status: 500, json: { error: 'Mood board failed' } } : { ndjson: h.boardStream(body) }),
    },
  });
  await page.evaluate(() => document.querySelector('#home-occasions .pp-chip').click());
  await h.waitFor(page, () => !!document.querySelector('#directions-screen .stage-error'));
  assert.equal(await h.stage(page), 'directions');
  await page.$eval('#directions-screen .stage-error button', (x) => x.click());
  await h.waitFor(page, () => document.querySelectorAll('.look-card').length === 3 && !document.querySelector('.look-card .board-skel'));

  await page.$eval('.look-card[data-look="0"]', (el) => el.click());
  await h.waitFor(page, () => !!document.querySelector('#board-screen .stage-error'));
  await page.$eval('#board-screen .stage-error button', (x) => x.click());
  await h.waitFor(page, () => document.querySelectorAll('.board-tile:not(.board-skel)').length === 3);
  await page.close();
});

test('board: remove a tile, sharper photo and exact link swap in, chat button stays off the photos', async () => {
  const big = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"/>');
  const { page } = await h.openApp(browser, server.url, {
    routes: { '/api/moodboard': (body) => {
      const lines = h.boardStream(body);
      lines.splice(lines.length - 1, 0, { type: 'image', index: 0, url: big, link: 'https://www.target.com/p/garland/-/A-123' });
      return { ndjson: lines };
    } },
  });
  await h.startLooks(page);
  await h.pickLook(page, 0);
  await h.waitFor(page, () => document.querySelector('#board-setup img').src.startsWith('data:image/svg'));
  assert.equal(await page.$eval('#board-setup .board-img', (a) => a.href), 'https://www.target.com/p/garland/-/A-123');
  await page.$$eval('#board-details .board-remove', (bs) => bs[1].click());
  assert.equal(await h.text(page, '#board-add'), 'Add all to cart · $35.00');
  await h.waitFor(page, () => {
    const fab = document.querySelector('.chat-open-btn').getBoundingClientRect();
    return fab.top >= document.querySelector('.board-footer').getBoundingClientRect().top - 1;
  });
  assert.equal((await h.hitTarget(page, '#board-refresh')).ok, true);
  await page.close();
});

test('assistant: show_looks opens the 3 looks from a conversation', async () => {
  let n = 0;
  const { page, calls } = await h.openApp(browser, server.url, {
    routes: { '/api/chat': () => (n++ === 0
      ? { json: { content: [{ type: 'tool_use', id: 't1', name: 'show_looks', input: { description: 'garden first birthday' } }] } }
      : { json: { content: [{ type: 'text', text: 'Here are three looks!' }] } }) },
  });
  await h.tap(page, '#chat-open-btn');
  await page.type('#chat-input', 'help me plan a garden first birthday');
  await h.tap(page, '#chat-send-btn');
  await h.waitFor(page, () => document.body.dataset.stage === 'directions');
  assert.equal(calls.find((c) => c.path === '/api/directions').body.text, 'garden first birthday');
  const tools = calls.find((c) => c.path === '/api/chat').body.tools.map((t) => t.name);
  assert.ok(tools.includes('show_looks') && !tools.includes('create_theme'), tools.join());
  await page.close();
});

test('when guests are known, the board total matches the cart (same pack math)', async () => {
  const { page } = await h.openApp(browser, server.url, {
    routes: { '/api/directions': () => ({ ndjson: h.looksStream({ eventType: 'Retirement', guestCount: 40 }) }) },
  });
  await h.startLooks(page);
  await h.pickLook(page, 0);
  assert.equal(await h.text(page, '#board-add'), 'Add all to cart · $50.00', 'plates: 2 packs of 24 for 40 guests');
  await h.tap(page, '#board-add');
  await h.waitFor(page, () => document.body.dataset.stage === 'cart');
  assert.equal(await h.visible(page, '#field-picker'), false, 'guests already known: no question');
  assert.equal(await h.text(page, '#budget-label'), 'Subtotal: $50.00');
  await page.close();
});
