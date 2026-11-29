// My Parties: each celebration is saved on its own; hearts keep looks and tiles.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let server, browser;
before(async () => { server = await h.startServer(); browser = await h.launch(); });
after(async () => { await browser?.close(); server?.stop(); });

const rows = (page) => page.$$eval('#parties-list .party-row', (els) => els.map((e) => [e.querySelector('.party-title').textContent, e.querySelector('.party-status').textContent]));
const goHome = async (page) => {
  for (const sel of ['#cart-back', '#board-back', '#directions-back']) {
    if (await page.evaluate(() => document.body.dataset.stage) === 'home') break;
    if (await h.visible(page, sel.replace('-back', '-screen').replace('#', '#'))) await h.tap(page, sel);
  }
  await h.waitFor(page, () => document.body.dataset.stage === 'home');
};

test('a party is saved as you go, and a new celebration starts a second one', async () => {
  const { page, errors } = await h.openApp(browser, server.url, {
    routes: { '/api/directions': (body) => ({ ndjson: h.looksStream(/shower/i.test(body.text) ? { eventType: 'Baby shower' } : { eventType: 'Retirement', honoreeName: 'Dad' }) }) },
  });
  assert.equal(await h.visible(page, '#my-parties'), false, 'nothing saved yet: no section');
  await h.reachCart(page);
  await goHome(page);
  assert.deepEqual(await rows(page), [["Dad's Retirement", '3 items in cart · $40.00']]);

  await h.startLooks(page, 'Baby shower');
  await h.tap(page, '#directions-back');
  assert.deepEqual(await rows(page), [['Baby shower', 'Picking a look'], ["Dad's Retirement", '3 items in cart · $40.00']], 'newest first');
  assert.equal(await h.text(page, '#bucket-count-badge'), '0', 'the new party has its own (empty) cart');
  assert.deepEqual(errors, []);
  await page.close();
});

test('Continue reopens a party exactly where it was left, and survives a reload', async () => {
  const { page } = await h.openApp(browser, server.url, {
    routes: { '/api/directions': (body) => ({ ndjson: h.looksStream(/shower/i.test(body.text) ? { eventType: 'Baby shower' } : { eventType: 'Retirement' }) }) },
  });
  await h.reachCart(page);
  await goHome(page);
  await h.startLooks(page, 'Baby shower');
  await h.pickLook(page, 1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await h.ready(page);
  assert.equal(await h.stage(page), 'board', 'reload keeps the open party');
  await h.tap(page, '#board-back');
  await h.tap(page, '#directions-back');

  await page.$$eval('#parties-list .party-open', (bs) => bs.find((b) => b.textContent.includes('Retirement')).click());
  assert.equal(await h.stage(page), 'cart', 'back to the Retirement cart');
  assert.equal(await h.text(page, '#cart-sub'), '3 items');
  await h.tap(page, '#cart-back');
  assert.equal(await h.text(page, '#board-title'), 'Country Club Classic', 'its own board');
  await h.tap(page, '#board-back');
  assert.equal(await page.$eval('#because .because-chip', (e) => e.textContent), 'Retirement', 'its own looks and answers');

  await h.tap(page, '#directions-back');
  await page.$$eval('#parties-list .party-open', (bs) => bs.find((b) => b.textContent.includes('Baby shower')).click());
  assert.equal(await h.stage(page), 'board');
  assert.equal(await h.text(page, '#board-title'), 'Hole in One Fun');
  await page.close();
});

test('remove takes two taps', async () => {
  const { page } = await h.openApp(browser, server.url);
  await h.startLooks(page);
  await h.tap(page, '#directions-back');
  await h.tap(page, '#parties-list .party-remove');
  assert.equal(await h.text(page, '#parties-list .party-remove'), 'Remove?');
  assert.equal((await rows(page)).length, 1, 'still there after one tap');
  await h.tap(page, '#parties-list .party-remove');
  assert.equal((await rows(page)).length, 0);
  assert.equal(await h.visible(page, '#my-parties'), false);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await h.ready(page);
  assert.equal((await rows(page)).length, 0, 'stays removed');
  await page.close();
});

test('a hearted look stays when you ask for 3 different looks, and can still be picked', async () => {
  let n = 0;
  const second = h.FIXTURES.LOOKS.map((l, i) => ({ ...l, name: ['Sunset Soirée', 'Tropical Toast', 'Black Tie Bash'][i] }));
  const { page, calls } = await h.openApp(browser, server.url, {
    routes: { '/api/directions': () => ({ ndjson: n++ === 0 ? h.looksStream() : h.looksStream({ eventType: 'Retirement' }, second) }) },
  });
  await h.startLooks(page);
  await page.$eval('.look-card[data-look="0"] .heart', (b) => b.click());
  assert.equal(await h.stage(page), 'directions', 'the heart does not pick the look');
  assert.equal(await page.$eval('.look-card[data-saved="0"] .heart', (b) => b.getAttribute('aria-pressed')), 'true');

  await page.$eval('.looks-again', (b) => b.click());
  await h.waitFor(page, () => document.body.dataset.stage === 'directions' && !document.querySelector('.look-card .board-skel'));
  const names = await page.$$eval('.look-card .look-name', (els) => els.map((e) => e.textContent));
  assert.deepEqual(names, ['Country Club Classic', 'Sunset Soirée', 'Tropical Toast', 'Black Tie Bash'], 'saved look first, then the new ideas');
  const sections = await page.$$eval('.looks-section', (els) => els.map((e) => e.textContent));
  assert.deepEqual(sections, ['Saved (1)', 'New ideas']);

  await page.$eval('.look-card[data-saved="0"]', (el) => el.click());
  await h.waitFor(page, () => document.body.dataset.stage === 'board' && !document.querySelector('#board-add').disabled);
  assert.equal(calls.filter((c) => c.path === '/api/moodboard').at(-1).body.direction.name, 'Country Club Classic');
  await page.close();
});

test('a hearted tile stays on the board when you ask for a new board', async () => {
  const { page, calls } = await h.openApp(browser, server.url);
  await h.startLooks(page);
  await h.pickLook(page, 0);
  await page.$eval('#board-setup .board-heart', (b) => b.click());
  assert.equal(await page.$eval('#board-setup .board-heart', (b) => b.getAttribute('aria-pressed')), 'true');
  await h.tap(page, '#board-refresh');
  await h.waitFor(page, () => document.body.dataset.stage === 'board' && !document.querySelector('#board-add').disabled);
  const seed = calls.filter((c) => c.path === '/api/moodboard').at(-1).body.seed;
  assert.deepEqual(seed.map((p) => p.product.title), ['Emerald Gold Garland Kit'], 'only the hearted tile is kept');
  assert.equal((await h.hitTarget(page, '#board-setup .board-heart')).ok, true);
  await page.close();
});

test('a party from before My Parties existed is filed on first load', async () => {
  const look = h.FIXTURES.LOOKS[0];
  const { page } = await h.openApp(browser, server.url, {
    storage: { partyPlan: { eventType: 'Graduation' }, board: { theme: { name: look.name }, picks: look.picks }, stage: 'board' },
  });
  assert.equal(await h.stage(page), 'board');
  await h.tap(page, '#board-back');
  assert.deepEqual(await rows(page), [['Graduation', 'Country Club Classic · 2 products']]);
  await page.close();
});
