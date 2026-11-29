// Regression tests for bugs that came from IMPLICIT state (state spread across
// DOM classes, closures and loosely-shaped objects). Each test names the
// machine it exercises. All of these failed before the explicit-FSM refactor.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let server, browser;
before(async () => { server = await h.startServer(); browser = await h.launch(); });
after(async () => { await browser?.close(); server?.stop(); });

// Garland $25 + plates $10 = $35, 2 lines
const cartShapeBucket = () => h.FIXTURES.LOOKS[0].picks.map((p, i) => ({ id: 'L' + i, ...p }));

// ── Journey machine: one stage → exactly one surface ──

test('journey: footer CTAs are tappable (not covered by the bottom sheet)', async () => {
  const { page } = await h.openApp(browser, server.url);
  await h.startLooks(page);
  assert.equal((await h.hitTarget(page, '.look-card[data-look="0"]')).ok, true);
  await h.pickLook(page, 0);
  assert.deepEqual(await h.hitTarget(page, '#board-add'), { ok: true, hit: 'board-add' });
  await h.tap(page, '#board-add');
  await h.waitFor(page, () => document.body.dataset.stage === 'cart');
  await h.tap(page, '#field-picker-done');
  assert.equal((await h.hitTarget(page, '#cart-checkout')).ok, true);
  await page.close();
});

test('journey: reload mid-flow resumes at the cart', async () => {
  const { page } = await h.openApp(browser, server.url);
  await h.reachCart(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await h.ready(page);
  assert.ok(await h.visible(page, '#cart-screen'), 'cart screen restored');
  assert.equal(await h.visible(page, '#landing-overlay'), false);
  assert.equal(await h.text(page, '#cart-sub'), '3 items');
  // Back after a reload still walks cart → board → looks → home (all persisted)
  await h.tap(page, '#cart-back');
  assert.equal(await h.stage(page), 'board');
  await h.tap(page, '#board-back');
  assert.equal(await h.stage(page), 'directions');
  await h.tap(page, '#directions-back');
  assert.ok(await h.visible(page, '#landing-overlay'));
  await page.close();
});

test('journey: checkout Done returns to home (no blank screen)', async () => {
  const { page } = await h.openApp(browser, server.url);
  await h.reachCart(page);
  await h.tap(page, '#cart-checkout');
  await h.waitFor(page, () => document.querySelectorAll('.checkout-retailer-group').length > 0);
  await page.type('#checkout-email', 'a@b.co');
  await page.type('#checkout-street', '1 Main');
  await h.tap(page, '#checkout-place-order-btn');
  await h.waitFor(page, () => !!document.querySelector('#checkout-done-btn'));
  await h.tap(page, '#checkout-done-btn');
  assert.ok(await h.visible(page, '#landing-overlay'), 'landing visible after Done');
  await page.close();
});

// ── Sheet/checkout machine ──

test('checkout: a second checkout in the same session still works', async () => {
  const { page, errors } = await h.openApp(browser, server.url);
  for (let round = 0; round < 2; round++) {
    await h.reachCart(page);
    await h.tap(page, '#cart-checkout');
    await h.waitFor(page, () => document.querySelectorAll('.checkout-retailer-group').length > 0);
    await page.$eval('#checkout-email', (e) => { e.value = 'a@b.co'; });
    await page.$eval('#checkout-street', (e) => { e.value = '1 Main'; });
    await h.tap(page, '#checkout-place-order-btn');
    await h.waitFor(page, () => !!document.querySelector('#checkout-done-btn'));
    await h.tap(page, '#checkout-done-btn');
  }
  assert.deepEqual(errors, []);
  await page.close();
});

// ── Cart model: one line shape everywhere ──

test('cart: bucket total is a number after shopping + reload', async () => {
  const { page } = await h.openApp(browser, server.url, {
    storage: { partyPlan: { eventType: 'Birthday', budget: 200 }, partyBucket: cartShapeBucket() },
  });
  assert.equal(await h.text(page, '#bucket-total-price'), '$35.00');
  assert.equal(await h.text(page, '#bucket-count-badge'), '2');
  await page.close();
});

test('cart: legacy checkout-shaped lines migrate on load', async () => {
  const { page } = await h.openApp(browser, server.url, {
    storage: { partyBucket: [{ id: 'x', name: 'Garland Kit', price: 25, store: 'Amazon.com', bucket: 'wall_backdrop', quantity: 2, url: 'https://example.com/g', image: '' }] },
  });
  assert.equal(await h.text(page, '#bucket-total-price'), '$50.00');
  await page.close();
});

test('cart: agent remove works on shopped lines (no crash)', async () => {
  let n = 0;
  const { page, errors } = await h.openApp(browser, server.url, {
    routes: {
      '/api/chat': () => (n++ === 0
        ? { json: { content: [{ type: 'tool_use', id: 't1', name: 'update_party_bucket', input: { actions: [{ action: 'remove', item_name: 'plates' }] } }] } }
        : { json: { content: [{ type: 'text', text: 'Removed.' }] } }),
    },
  });
  await h.reachCart(page);
  await h.tap(page, '#chat-open-btn');
  await page.type('#chat-input', 'remove the plates');
  await h.tap(page, '#chat-send-btn');
  await h.waitFor(page, () => [...document.querySelectorAll('#chat-messages .chat-message')].some((m) => m.textContent === 'Removed.'));
  assert.deepEqual(errors, []);
  assert.equal(await h.text(page, '#cart-sub'), '2 items', 'cart screen re-rendered');
  assert.equal(await h.text(page, '#bucket-total-price'), '$30.00');
  await page.close();
});

// ── Agent loop machine ──

test('agent: one request in flight at a time (no interleaved turns)', async () => {
  let inflight = 0, maxInflight = 0;
  const { page, calls } = await h.openApp(browser, server.url, {
    routes: {
      '/api/chat': async () => {
        inflight++; maxInflight = Math.max(maxInflight, inflight);
        await new Promise((r) => setTimeout(r, 400));
        inflight--;
        return { json: { content: [{ type: 'text', text: 'ok' }] } };
      },
    },
  });
  await h.tap(page, '#chat-open-btn');
  await page.type('#chat-input', 'one');
  await h.tap(page, '#chat-send-btn');
  await page.type('#chat-input', 'two');
  await h.tap(page, '#chat-send-btn');
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(maxInflight, 1);
  // every request alternates user/assistant correctly
  for (const c of calls.filter((x) => x.path === '/api/chat')) {
    const roles = c.body.messages.map((m) => m.role);
    for (let i = 1; i < roles.length; i++) assert.notEqual(roles[i], roles[i - 1], 'roles alternate: ' + roles);
  }
  await page.close();
});

test('agent: tool loop is bounded', async () => {
  const { page, calls } = await h.openApp(browser, server.url, {
    routes: { '/api/chat': () => ({ json: { content: [{ type: 'tool_use', id: 't' + Math.random(), name: 'update_party_plan', input: { guestCount: 10 } }] } }) },
  });
  await h.tap(page, '#chat-open-btn');
  await page.type('#chat-input', 'loop forever');
  await h.tap(page, '#chat-send-btn');
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(calls.filter((c) => c.path === '/api/chat').length <= 6, 'capped turns');
  await page.close();
});

test('agent: sees the journey stage and cart in its context', async () => {
  const { page, calls } = await h.openApp(browser, server.url);
  await h.reachCart(page);
  await h.tap(page, '#chat-open-btn');
  await page.type('#chat-input', 'how am I doing on budget?');
  await h.tap(page, '#chat-send-btn');
  await h.waitFor(page, () => document.querySelectorAll('#chat-messages .chat-message.assistant').length >= 1);
  const sys = calls.filter((c) => c.path === '/api/chat').pop().body.system;
  assert.match(sys, /Stage: cart/);
  assert.match(sys, /Cart: 3 lines, \$40\.00/);
  assert.match(sys, /Look chosen: Country Club Classic/);
  await page.close();
});

test('agent: conversation memory survives reload', async () => {
  const { page, calls } = await h.openApp(browser, server.url, {
    storage: { chatHistory: [{ role: 'user', text: 'boho first birthday' }, { role: 'assistant', text: 'Love it!' }] },
  });
  await h.tap(page, '#chat-open-btn');
  await page.type('#chat-input', 'make it 30 people');
  await h.tap(page, '#chat-send-btn');
  await h.waitFor(page, () => document.querySelectorAll('#chat-messages .chat-message.assistant').length >= 2);
  const msgs = calls.find((c) => c.path === '/api/chat').body.messages;
  assert.equal(msgs[0].content, 'boho first birthday');
  assert.equal(msgs.length, 3);
  await page.close();
});
