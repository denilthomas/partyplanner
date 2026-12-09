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
  assert.ok(chips.includes('Retirement') && chips.includes('Birthday') && !chips.includes('1st birthday') && !chips.includes("Kid's birthday"), chips.join());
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

const chipFor = (page, label) => page.waitForFunction((l) => [...document.querySelectorAll('#ask-body .pp-chip')].some((b) => b.textContent === l), {}, label)
  .then(() => page.evaluate((l) => [...document.querySelectorAll('#ask-body .pp-chip')].find((b) => b.textContent === l).click(), label));

test('an occasion chip asks a few quick questions, then shows 3 looks built from the answers', async () => {
  const { page, calls, errors } = await h.openApp(browser, server.url, {
    routes: { '/api/directions': () => ({ delay: 300, ndjson: h.looksStream({ eventType: 'Birthday' }) }) },
  });
  await page.evaluate(() => [...document.querySelectorAll('#home-occasions .pp-chip')].find((b) => b.textContent === "Birthday").click());
  assert.equal(await h.stage(page), 'asking');
  assert.equal(await h.text(page, '#ask-title'), "Who's it for?");
  assert.equal(await h.text(page, '#ask-progress'), '1 of 4');
  await chipFor(page, 'Kid (5–12)');
  assert.equal(await h.text(page, '#ask-title'), "Who's the star?", 'the name comes early');
  await page.type('#ask-body input[data-k="name"]', 'Leo');
  await page.type('#ask-body input[data-k="age"]', '6');
  await h.tap(page, '#ask-next');
  assert.equal(await h.text(page, '#ask-title'), 'Do you have a theme in mind?');
  await chipFor(page, 'Dinosaurs'); // a theme we've stocked
  assert.equal(await h.text(page, '#ask-title'), 'Where, and about how many?');
  await page.evaluate(() => [...document.querySelectorAll('#ask-body [data-k="where"] .pp-chip')].find((b) => b.textContent === 'Backyard / outdoors').click());
  await page.evaluate(() => [...document.querySelectorAll('#ask-body [data-k="size"] .pp-chip')].find((b) => b.textContent === '15–30').click());
  await h.tap(page, '#ask-next');

  await h.waitFor(page, () => document.body.dataset.stage === 'directions' && !document.querySelector('.look-card .board-skel'));
  assert.equal(calls.find((c) => c.path === '/api/directions').body.text,
    "Birthday for Leo, turning 6. Theme: Dinosaurs. Backyard / outdoors. About 25 people.");
  const plan = await page.evaluate(() => JSON.parse(localStorage.getItem('partyplanner')).partyPlan);
  assert.deepEqual([plan.eventType, plan.honoreeName, plan.honoreeAge, plan.guestCount, plan.setting, plan.themePreference], ['Birthday', 'Leo', 6, 25, 'outdoor', 'Dinosaurs']);
  const chips = await page.$$eval('#because .because-chip', (els) => els.map((e) => e.textContent));
  assert.deepEqual(chips, ['Birthday', 'Leo, turning 6 ✎', 'Dinosaurs ✎', 'outdoors ✎', '~25 people ✎']);
  assert.equal((await page.$$('.look-card')).length, 3);
  assert.deepEqual(errors, []);
  await page.close();
});

test('Help me pick: the month, what they are into, then theme cards; works for grown-ups too', async () => {
  const { page, calls, errors } = await h.openApp(browser, server.url);
  await page.evaluate(() => [...document.querySelectorAll('#home-occasions .pp-chip')].find((b) => b.textContent === 'Birthday').click());
  await chipFor(page, 'Grown-up');
  assert.equal(await h.text(page, '#ask-title'), "Who's the star?");
  await page.type('#ask-body input[data-k="name"]', 'Raj');
  await h.tap(page, '#ask-next');
  await h.tap(page, '.help-pick');
  assert.equal(await h.text(page, '#ask-title'), 'When is the party?');
  const months = await page.$$eval('#ask-body .pp-chip', (els) => els.map((e) => e.textContent));
  assert.equal(months.length, 13, 'the next 12 months, then not sure');
  await chipFor(page, months[2]);
  assert.equal(await h.text(page, '#ask-title'), 'What are they into?');
  await chipFor(page, 'Golf');
  assert.match(await h.text(page, '#ask-title'), /^Themes that fit Raj's birthday in [A-Z][a-z]+$/);
  const themesCall = calls.filter((c) => c.path === '/api/themes').at(-1);
  assert.ok(themesCall, 'cards come from the stocked themes');
  await page.waitForSelector('.theme-card');
  await page.$$eval('.theme-card', (els) => els[1].click());
  assert.equal(await h.text(page, '#ask-title'), 'Where, and about how many?');
  await h.skipQuestions(page);
  await h.waitFor(page, () => document.body.dataset.stage === 'directions');
  const text = calls.find((c) => c.path === '/api/directions').body.text;
  assert.match(text, /Theme: Cherry on top\. Into: Golf\. In [A-Z][a-z]+\./);
  const plan = await page.evaluate(() => JSON.parse(localStorage.getItem('partyplanner')).partyPlan);
  assert.match(plan.partyDate, /^\d{4}-\d{2}-15$/);
  assert.deepEqual(errors, []);
  await page.close();
});

test('a typed theme: ours is used by its name; one we do not carry goes ahead as typed (remixed)', async () => {
  const { page, calls } = await h.openApp(browser, server.url);
  await page.evaluate(() => [...document.querySelectorAll('#home-occasions .pp-chip')].find((b) => b.textContent === 'Baby shower').click());
  assert.equal(await h.text(page, '#ask-title'), 'Do you have a theme in mind?');
  await page.type('#ask-body .ask-free input', 'farm animals');
  await h.tap(page, '#ask-body .ask-free button');
  await h.waitFor(page, () => document.querySelector('#ask-title').textContent !== 'Do you have a theme in mind?');
  assert.ok(calls.some((c) => c.path === '/api/themes/match'), 'checked against what we carry (and noted)');
  await h.skipQuestions(page);
  await h.waitFor(page, () => document.body.dataset.stage === 'directions');
  assert.match(calls.find((c) => c.path === '/api/directions').body.text, /Theme: farm animals\./);
  await page.close();
});

test('every question can be skipped, and Back goes to the previous question', async () => {
  const { page, calls } = await h.openApp(browser, server.url);
  await page.evaluate(() => [...document.querySelectorAll('#home-occasions .pp-chip')].find((b) => b.textContent === 'Birthday').click());
  assert.equal(await h.text(page, '#ask-title'), "Who's it for?");
  assert.equal(await page.$eval('#ask-body .pp-chip', (b) => b.textContent), 'Turning 1 🎂', '1st birthdays first');
  await page.evaluate(() => document.querySelector('#ask-body .pp-chip').click());
  assert.equal(await h.text(page, '#ask-title'), "What's the little one's name?");
  await h.tap(page, '#ask-skip');
  assert.equal(await h.text(page, '#ask-title'), 'Do you have a theme in mind?');
  await chipFor(page, 'Cherry on top');
  assert.equal(await h.text(page, '#ask-title'), 'Where, and about how many?');
  await h.tap(page, '#ask-back');
  assert.equal(await h.text(page, '#ask-title'), 'Do you have a theme in mind?');
  await h.skipQuestions(page);
  await h.waitFor(page, () => document.body.dataset.stage === 'directions');
  assert.equal(calls.find((c) => c.path === '/api/directions').body.text, 'Birthday, turning 1.');
  await page.close();
});

test('a "Because you said" chip asks just that question again and refreshes the looks', async () => {
  const { page, calls } = await h.openApp(browser, server.url);
  await page.evaluate(() => [...document.querySelectorAll('#home-occasions .pp-chip')].find((b) => b.textContent === "Birthday").click());
  await chipFor(page, 'Kid (5–12)');
  await h.tap(page, '#ask-skip');
  await chipFor(page, 'Dinosaurs');
  await h.skipQuestions(page);
  await h.waitFor(page, () => document.body.dataset.stage === 'directions' && !document.querySelector('.look-card .board-skel'));
  await page.$$eval('#because .because-chip', (bs) => bs.find((b) => b.textContent.startsWith('Dinosaurs')).click());
  assert.equal(await h.stage(page), 'asking');
  assert.equal(await h.text(page, '#ask-title'), 'Do you have a theme in mind?');
  assert.equal(await h.text(page, '#ask-progress'), 'Change your answer');
  await chipFor(page, 'Outer space');
  await h.waitFor(page, () => document.body.dataset.stage === 'directions' && !document.querySelector('.look-card .board-skel'));
  assert.match(calls.filter((c) => c.path === '/api/directions').at(-1).body.text, /Theme: Outer space\./);
  assert.equal(calls.filter((c) => c.path === '/api/directions').length, 2, 'only the one question was asked again');
  await page.close();
});

test('a full sentence skips the questions', async () => {
  const { page, calls } = await h.openApp(browser, server.url);
  await page.type('#home-chat-input', 'golf retirement for my dad, about 40 people');
  await h.tap(page, '#home-chat-send');
  await h.waitFor(page, () => document.body.dataset.stage === 'directions');
  assert.equal(calls.find((c) => c.path === '/api/directions').body.text, 'golf retirement for my dad, about 40 people');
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
  await h.skipQuestions(page);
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

test('each look is a 6-photo collage: shows as soon as written, fills in, never blank, thin looks dropped', async () => {
  const L = h.FIXTURES.LOOKS;
  const six = { ...L[0], picks: [L[0].picks[1], L[0].picks[0], ...['cupcake stand', 'cake topper', 'napkins', 'sash', 'favor box'].map((n, k) => ({ ...L[0].picks[1], item_name: n, pack_size: undefined, product: { ...L[0].picks[1].product, title: `${n} ${k}` } }))] };
  const thin = { ...L[2], picks: [L[2].picks[0]] }; // only 1 photo found
  const stream = h.looksStream({ eventType: 'Retirement' }, [six, L[1], thin]);
  // look 0 arrives first and fills in before the others are written
  const cut = stream.findIndex((l) => l.type === 'look' && l.id === 1);
  const first = stream.slice(0, cut).concat(stream.filter((l) => l.type === 'pick' && l.dir === 0));
  const rest = stream.filter((l) => !first.includes(l));
  const { page, errors } = await h.openApp(browser, server.url, {
    routes: { '/api/directions': () => ({ ndjson: first.concat(rest) }) },
  });
  await h.startLooks(page);
  

  const cards = await page.$$eval('#directions-list .look-card:not(.look-loading)', (els) => els.map((c) => ({
    name: c.querySelector('.look-name').textContent,
    slots: c.querySelectorAll('.look-tile').length,
    photos: c.querySelectorAll('.look-tile img').length,
    swatches: c.querySelectorAll('.look-swatch').length,
    heroAlt: (c.querySelector('.look-hero img') || {}).alt || null,
    skeletons: c.querySelectorAll('.board-skel').length,
  })));
  assert.deepEqual(cards.map((c) => c.name), ['Country Club Classic', 'Hole in One Fun'], 'a look with 1 photo is left out');
  assert.deepEqual(cards.map((c) => c.slots), [6, 6], '1 big + 5 small');
  assert.equal(cards[0].photos, 6, 'first 6 found, not all 7');
  assert.equal(cards[0].heroAlt, 'emerald balloon garland kit', 'the statement piece is the big photo');
  assert.deepEqual([cards[1].photos, cards[1].swatches], [2, 4], 'slots that never filled show the look\'s colors');
  assert.ok(cards.every((c) => c.skeletons === 0), 'no loading boxes once done');
  // bento: the hero spans 2 columns and both top rows; .b3 is a single small tile
  const g = await page.$eval('#directions-list .look-card .look-hero', (el) => {
    const r = el.getBoundingClientRect(), small = el.parentElement.querySelector('.look-tile.b3').getBoundingClientRect();
    return { w: r.width / small.width, h: r.height / small.height };
  });
  assert.ok(g.w > 1.9 && g.h > 1.9, JSON.stringify(g));
  assert.deepEqual(errors, []);
  await page.close();
});

test('a look that does not load is called out, with Try again', async () => {
  const L = h.FIXTURES.LOOKS;
  const stream = h.looksStream({ eventType: 'Retirement' }, L).filter((l) => !(l.dir === 1 || l.id === 1));
  const { page, errors } = await h.openApp(browser, server.url, { routes: { '/api/directions': () => ({ ndjson: stream }) } });
  await h.startLooks(page);
  assert.equal(await page.$$eval('#directions-list .look-card', (els) => els.length), 2);
  assert.equal(await h.text(page, '.looks-missing'), "1 look didn't load.");
  assert.equal(await h.text(page, '.looks-again'), 'Try again');
  assert.deepEqual(errors, []);
  await page.close();
});

test('a theme with real party photos shows those first; Get this look builds the board from one', async () => {
  const photo = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="50"><rect width="40" height="50" fill="#c0392b"/></svg>');
  const posts = [
    { id: 7, url: 'https://sweetblog.com/cherry', title: 'A Very Cherry Baby Shower', image: photo, site: 'Sweet Blog', author: 'Anna' },
    { id: 8, url: 'https://other.blog/cherry', title: 'Cherry on top brunch', image: photo, site: 'other.blog', author: '' },
  ];
  const { page, calls, errors } = await h.openApp(browser, server.url, {
    routes: {
      '/api/inspo': () => ({ json: { posts } }),
      '/api/inspo/7/look': () => ({ delay: 100, json: { direction: { name: 'Red Gingham Cherry', description: 'Cherries and gingham.', palette: ['#c0392b', '#ffffff'], signature_motif: 'red cherries', seen: ['red gingham tablecloth'], source: posts[0] } } }),
    },
  });
  await page.evaluate(() => [...document.querySelectorAll('#home-occasions .pp-chip')].find((b) => b.textContent === 'Baby shower').click());
  await chipFor(page, 'Cherry on top');
  await h.skipQuestions(page);
  await h.waitFor(page, () => document.body.dataset.stage === 'directions' && document.querySelector('.inspo-card'));
  assert.equal(await h.text(page, '#directions-title'), 'Real parties');
  assert.equal(await h.text(page, '#directions-sub'), 'Cherry on top · from party bloggers');
  assert.ok(!calls.some((c) => c.path === '/api/directions'), 'no product looks written while photos are enough');
  assert.equal(await page.$$eval('.inspo-card', (els) => els.length), 2);
  assert.equal(await h.text(page, '.inspo-card .inspo-credit'), 'by Anna · Sweet Blog', 'credit on every card');
  await page.$eval('.inspo-card', (el) => el.click());
  await page.waitForSelector('.inspo-sheet');
  assert.equal(await page.$eval('.inspo-read', (a) => a.href), 'https://sweetblog.com/cherry', 'a tap away from the post');
  assert.equal(await page.$eval('.inspo-read', (a) => a.target), '_blank');
  await h.tap(page, '.inspo-get');
  await h.waitFor(page, () => document.body.dataset.stage === 'board');
  const board = calls.find((c) => c.path === '/api/moodboard').body;
  assert.equal(board.direction.name, 'Red Gingham Cherry');
  assert.deepEqual(board.direction.seen, ['red gingham tablecloth']);
  await h.waitFor(page, () => document.querySelector('.inspo-from'));
  assert.match(await h.text(page, '.inspo-from'), /Inspired by A Very Cherry Baby Shower · Sweet Blog/);
  assert.deepEqual(errors, []);
  await page.close();
});

test('no photos for a theme: the 3 product looks, as before', async () => {
  const { page, calls } = await h.openApp(browser, server.url, { routes: { '/api/inspo': () => ({ json: { posts: [] } }) } });
  await page.evaluate(() => [...document.querySelectorAll('#home-occasions .pp-chip')].find((b) => b.textContent === 'Baby shower').click());
  await chipFor(page, 'Cherry on top');
  await h.skipQuestions(page);
  await h.waitFor(page, () => document.body.dataset.stage === 'directions' && document.querySelector('.look-card'));
  assert.ok(calls.some((c) => c.path === '/api/directions'));
  await page.close();
});
