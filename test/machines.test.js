const { test } = require('node:test');
const assert = require('node:assert/strict');
const M = require('../public/machines');

test('journey: every transition target exists and every stage has a surface', () => {
  for (const [name, node] of Object.entries(M.JOURNEY.states)) {
    assert.ok(M.STAGE_SURFACE[name], `surface for ${name}`);
    assert.ok(M.STAGE_DESCRIPTION[name], `description for ${name}`);
    for (const [ev, target] of Object.entries(node.on || {})) {
      const targets = typeof target === 'function' ? [target({ hasDirections: true, hasBoard: true }), target({})] : [target];
      for (const t of targets) assert.ok(M.JOURNEY.states[t], `${name} --${ev}--> ${t}`);
    }
  }
});

test('journey: every stage is reachable from home and can get back home', () => {
  const graph = {};
  for (const [s, n] of Object.entries(M.JOURNEY.states)) {
    graph[s] = Object.values(n.on || {}).flatMap((t) => (typeof t === 'function' ? [t({ hasDirections: true, hasBoard: true }), t({})] : [t]));
  }
  const reach = (from) => { const seen = new Set([from]); const q = [from]; while (q.length) for (const n of graph[q.shift()]) if (!seen.has(n)) { seen.add(n); q.push(n); } return seen; };
  assert.deepEqual([...reach('home')].sort(), Object.keys(graph).sort());
  for (const s of Object.keys(graph)) assert.ok(reach(s).has('home'), `${s} can return home`);
});

test('journey: happy path and illegal events', () => {
  const j = M.createJourney();
  assert.equal(j.send('PICK'), false, 'cannot pick a look from home');
  assert.equal(j.send('ADD_TO_CART'), false);
  assert.equal(j.state, 'home');
  for (const ev of ['DESCRIBE', 'DIRECTIONS_READY', 'PICK', 'BOARD_READY', 'ADD_TO_CART']) assert.ok(j.send(ev), ev);
  assert.equal(j.state, 'cart');
  assert.equal(j.history.length, 5);
  assert.equal(M.createJourney('boarding').send('ADD_TO_CART'), false, 'cannot add while still loading');
  assert.equal(M.createJourney('directing').send('PICK'), false, 'cannot pick before the looks arrive');
});

test('journey: Back walks the path in reverse', () => {
  const j = M.createJourney('cart');
  j.send('BACK', { hasBoard: true });
  assert.equal(j.state, 'board');
  j.send('BACK', { hasDirections: true });
  assert.equal(j.state, 'directions', 'back from a board returns to the 3 looks');
  j.send('BACK');
  assert.equal(j.state, 'home');
  const k = M.createJourney('board');
  k.send('BACK', { hasDirections: false });
  assert.equal(k.state, 'home', 'a board without looks in memory goes home');
  const l = M.createJourney('boarding');
  l.send('BACK', { hasDirections: true });
  assert.equal(l.state, 'directions', 'leaving while a board loads returns to the looks');
});

test('journey: the AI-image stages are retired', () => {
  for (const s of ['theme', 'extracting', 'decide', 'shopping']) assert.equal(M.JOURNEY.states[s], undefined, s);
});

test('journey: resume maps transient stages to persisted ones', () => {
  const directions = { looks: [1] };
  const board = { picks: [1] };
  assert.equal(M.resumeStage('cart', { partyBucket: [1] }), 'cart');
  assert.equal(M.resumeStage('cart', { partyBucket: [], board }), 'board');
  assert.equal(M.resumeStage('boarding', { board }), 'board');
  assert.equal(M.resumeStage('boarding', { directions }), 'directions');
  assert.equal(M.resumeStage('directing', { directions }), 'directions');
  assert.equal(M.resumeStage('directing', {}), 'home');
  assert.equal(M.resumeStage('theme', { board }), 'home', 'old saved stages fall back home');
  assert.equal(M.resumeStage(undefined, { board }), 'home');
});

test('plan: readiness and theme label', () => {
  assert.deepEqual(M.planReadiness(M.emptyPlan()), { ready: false, missing: ['party type', 'theme'] });
  assert.equal(M.planReadiness({ eventType: 'Birthday', themePreference: 'Boho' }).ready, true);
  assert.equal(M.themeLabel({ themePreference: 'Boho', theme: null }), 'Boho');
  assert.equal(M.themeLabel({ themePreference: 'Boho', theme: { name: 'Boho Bloom' } }), 'Boho Bloom');
  assert.equal(M.themeRequest({ themePreference: 'Boho', theme: { name: 'Boho Bloom' } }), 'Boho');
});

test('plan: changing type or theme preference invalidates the designed theme', () => {
  const base = { eventType: 'Birthday', themePreference: 'Boho', theme: { name: 'Boho Bloom' } };
  assert.equal(M.applyPlanUpdate(base, { budget: 300 }).plan.theme.name, 'Boho Bloom');
  assert.equal(M.applyPlanUpdate(base, { themePreference: 'Boho' }).invalidatedTheme, false, 'same value is a no-op');
  assert.equal(M.applyPlanUpdate(base, { themePreference: 'Dino' }).plan.theme, null);
  assert.equal(M.applyPlanUpdate(base, { eventType: 'Wedding' }).plan.theme, null);
  assert.deepEqual(M.applyPlanUpdate(base, { budget: 300, guestCount: 40 }).changed, ['budget', 'guestCount']);
});

test('cart: normalizes picks, canonical and legacy lines to one shape', () => {
  const pick = { item_name: 'Plates', bucket: 'tabletop', product: { title: 'Plate pack', retailer: 'Target', link: 'l', price: 10, thumbnail: '' }, quantity: 3 };
  const legacy = { id: 'x', name: 'Garland Kit', price: 25, store: 'Amazon.com', quantity: 2, url: 'u', image: 'i' };
  const [a, b] = M.normalizeCart([pick, legacy]);
  assert.equal(a.product.price, 10);
  assert.equal(b.item_name, 'Garland Kit');
  assert.deepEqual(b.product, { title: 'Garland Kit', retailer: 'Amazon.com', link: 'u', price: 25, thumbnail: 'i' });
  assert.equal(M.subtotal([a, b]), 80);
  assert.deepEqual(M.normalizeLine(a), a, 'idempotent');
});

test('cart: checkout adapter matches the server contract', () => {
  const [l] = M.normalizeCart([{ id: 'i', item_name: 'Plates', bucket: 'tabletop', quantity: 2, product: { title: 'Plate pack', retailer: 'Target', link: 'l', price: 10 } }]);
  assert.deepEqual(M.toCheckoutItems([l]), [{ id: 'i', name: 'Plate pack', price: 10, store: 'Target', bucket: 'tabletop', quantity: 2, url: 'l', image: '' }]);
});

test('cart: find by name matches item or product title; budget status', () => {
  const lines = M.normalizeCart([{ item_name: 'Rattan plates', product: { title: 'Plate pack', price: 10 } }, { item_name: 'Garland', product: { title: 'Kit', price: 25 }, quantity: 4 }]);
  assert.equal(M.findLineByName(lines, 'PLATES'), 0);
  assert.equal(M.findLineByName(lines, 'kit'), 1);
  assert.equal(M.findLineByName(lines, ''), -1);
  assert.deepEqual(M.budgetStatus(lines, 100), { subtotal: 110, budget: 100, state: 'over', delta: 10 });
  assert.equal(M.budgetStatus(lines, null).state, 'no_budget');
});

test('agent: messages always alternate roles; tool_results lead a user turn', () => {
  const msgs = [];
  M.pushMessage(msgs, 'user', 'hi');
  M.pushMessage(msgs, 'user', 'again');
  assert.deepEqual(msgs, [{ role: 'user', content: 'hi\nagain' }]);
  M.pushMessage(msgs, 'assistant', [{ type: 'tool_use', id: 't' }]);
  M.pushMessage(msgs, 'user', [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }]);
  M.pushMessage(msgs, 'user', 'next question');
  assert.equal(msgs.length, 3);
  assert.equal(msgs[2].content[0].type, 'tool_result');
  assert.equal(msgs[2].content[1].text, 'next question');
});

test('agent: transcript rebuild drops leading assistant lines', () => {
  const msgs = M.messagesFromTranscript([{ role: 'assistant', text: 'welcome' }, { role: 'user', text: 'a' }, { role: 'user', text: 'b' }, { role: 'assistant', text: 'c' }]);
  assert.deepEqual(msgs, [{ role: 'user', content: 'a\nb' }, { role: 'assistant', content: 'c' }]);
});

test('agent: loop machine only allows one turn at a time', () => {
  const a = M.createAgent();
  assert.ok(a.send('SEND'));
  assert.equal(a.send('SEND'), false);
  assert.ok(a.send('DONE'));
  assert.equal(a.state, 'idle');
});

test('designer: tokens make stale responses detectable; regen budget is per theme', () => {
  const d = M.createDesigner();
  const t1 = d.begin('Boho');
  const t2 = d.begin('Boho');
  assert.equal(d.isCurrent(t1), false);
  assert.equal(d.isCurrent(t2), true);
  assert.equal(d.regensLeft(), 3);
  d.useRegen(); d.useRegen(); d.useRegen();
  assert.equal(d.regensLeft(), 0);
  assert.equal(d.regensLeft('Dinosaur'), 3);
  assert.equal(d.regensLeft(' boho '), 0, 'normalized key');
});

test('designer: accept requires a pick for every facet that exists', () => {
  const d = M.createDesigner();
  d.begin('x');
  d.status = 'ready';
  d.facets = { backdrop: {}, table: {} };
  d.chosen = { backdrop: 'a' };
  assert.equal(d.canAccept(), false);
  d.chosen.table = 'b';
  assert.equal(d.canAccept(), true);
});

test('plan: optional name, age and date update without touching the theme', () => {
  const M = require('../public/machines.js');
  const base = { ...M.emptyPlan(), eventType: 'Birthday', themePreference: 'Boho', theme: { name: 'Boho Bash' } };
  const { plan, changed, invalidatedTheme } = M.applyPlanUpdate(base, { honoreeName: 'Aarav', honoreeAge: 4, partyDate: '2027-01-16' });
  assert.deepEqual(changed, ['honoreeName', 'honoreeAge', 'partyDate']);
  assert.equal(invalidatedTheme, false);
  assert.equal(plan.theme.name, 'Boho Bash');
  assert.equal(M.planReadiness(M.emptyPlan()).ready, false, 'details stay optional');
});

test('cart: per-guest items scale with the guest count; others keep their quantity', () => {
  const lines = M.normalizeCart([
    { item_name: 'plates', pack_size: 24, quantity: 1, product: { title: 'p', price: 5 } },
    { item_name: 'garland kit', quantity: 1, product: { title: 'g', price: 30 } },
  ]);
  const scaled = M.scaleForGuests(lines, 40);
  assert.deepEqual(scaled.map((l) => l.quantity), [2, 1]);
  assert.equal(M.scaleForGuests(lines, null), lines, 'unknown guests: unchanged');
  assert.deepEqual(M.scaleForGuests(lines, 10).map((l) => l.quantity), [1, 1]);
});

test('parties: titles, status, snapshots and newest-first list', () => {
  assert.equal(M.partyTitle({ partyPlan: { honoreeName: 'Maya', honoreeAge: 5, eventType: 'Birthday' } }), "Maya's 5th");
  assert.equal(M.partyTitle({ partyPlan: { honoreeName: 'Aarav', honoreeAge: 1, eventType: '1st birthday' } }), "Aarav's 1st");
  assert.equal(M.partyTitle({ partyPlan: { honoreeName: 'Sam', honoreeAge: 65, eventType: 'Retirement' } }), "Sam's Retirement");
  assert.equal(M.partyTitle({ partyPlan: { eventType: 'Baby shower' } }), 'Baby shower');
  assert.equal(M.partyTitle({ partyPlan: {}, directions: { text: 'golf retirement for my dad, about 40 people coming' } }), 'golf retirement for my dad, about 40 pe…');
  assert.equal(M.partyTitle({}), 'Untitled party');
  assert.equal(M.partyTitle({ partyPlan: { honoreeName: 'Ana', honoreeAge: 22, eventType: 'Birthday' } }), "Ana's 22nd");
  assert.equal(M.partyTitle({ partyPlan: { honoreeName: 'Ben', honoreeAge: 13, eventType: 'Birthday' } }), "Ben's 13th");

  const cart = M.normalizeCart([{ item_name: 'a', product: { price: 25 } }, { item_name: 'b', product: { price: 10 }, quantity: 2 }]);
  assert.equal(M.partyStatus({ partyBucket: cart }), '2 items in cart · $45.00');
  assert.equal(M.partyStatus({ partyBucket: [], board: { theme: { name: 'Country Club' }, picks: [{ product: {} }, { product: null }] } }), 'Country Club · 1 products');
  assert.equal(M.partyStatus({ directions: { looks: [1] }, savedLooks: [1] }), 'Picking a look · 1 saved');

  assert.equal(M.partyHasContent(M.emptyParty()), false);
  assert.equal(M.partyHasContent({ directions: { looks: [1] } }), true);

  const d = { currentPartyId: 'p1', ...M.emptyParty(), partyBucket: cart };
  const snap = M.snapshotParty(d, 100);
  d.partyBucket.push('mutated');
  assert.equal(snap.partyBucket.length, 2, 'snapshot is a copy');
  const list = M.upsertParty(M.upsertParty([], { id: 'p2', updatedAt: 50 }), snap);
  assert.deepEqual(list.map((p) => p.id), ['p1', 'p2']);
  assert.deepEqual(M.upsertParty(list, { id: 'p2', updatedAt: 200 }).map((p) => p.id), ['p2', 'p1'], 'no duplicates, newest first');
});

test('journey: reset jumps to a stage (restoring a saved party) and is logged', () => {
  const j = M.createJourney();
  const seen = [];
  j.subscribe((s, t) => seen.push([s, t.event]));
  j.reset('board', 'OPEN_PARTY');
  assert.equal(j.state, 'board');
  assert.deepEqual(seen, [['board', 'OPEN_PARTY']]);
  assert.equal(j.history.at(-1).event, 'OPEN_PARTY');
  assert.throws(() => j.reset('nowhere'));
});

test('parties: a party left at Home reopens at its furthest step', () => {
  const look = { looks: [1] };
  assert.equal(M.snapshotParty({ ...M.emptyParty(), stage: 'home', directions: look, partyBucket: [{ product: {} }] }).stage, 'cart');
  assert.equal(M.snapshotParty({ ...M.emptyParty(), stage: 'home', directions: look, board: { picks: [1] } }).stage, 'board');
  assert.equal(M.snapshotParty({ ...M.emptyParty(), stage: 'home', directions: look }).stage, 'directions');
  assert.equal(M.snapshotParty({ ...M.emptyParty(), stage: 'board', partyBucket: [{ product: {} }] }).stage, 'board', 'a real stage wins');
});

test('superheroes: asks which one; the hero becomes the theme', () => {
  let a = M.startAnswers('Birthday');
  a = M.answer(a, 'who', 'kid');
  assert.deepEqual(M.questionsFor(a).slice(0, 2), ['star', 'theme'], 'the name, then a theme: one we carry, typed, or Help me pick');
  a = M.answer(M.answer(M.answer(a, 'star', null), 'theme', 'help'), 'when', 3);
  assert.equal(M.questionsFor(a)[0], 'into');
  a = M.answer(a, 'into', 'Superheroes');
  assert.equal(M.questionsFor(a)[0], 'which');
  assert.equal(M.questionsFor(M.answer(a, 'which', 'Batman'))[0], 'pick', 'then theme cards');
  assert.equal(M.questionFor('which', a).title, 'Any superhero in particular?');
  const spidey = M.answer(a, 'which', 'Spider-Man');
  assert.match(M.describeAnswers(spidey), /Into: Superheroes, especially Spider-Man\./);
  assert.equal(M.planFromAnswers(spidey).themePreference, 'Spider-Man');
  assert.ok(M.answerChips(spidey).some((c) => c.key === 'into' && c.label === 'Spider-Man'));
  const own = M.answer(a, 'which', 'own');
  assert.match(M.describeAnswers(own), /no licensed characters/);
  assert.equal(M.planFromAnswers(own).themePreference, 'Superheroes');
  assert.ok(!M.questionsFor(M.answer(a, 'into', 'Dinosaurs')).includes('which'), 'only for families of characters');
});

test('theme cards say which party they are for', () => {
  const t = (a) => M.questionFor('pick', a).title;
  assert.equal(t({ occasion: 'Birthday', who: 'kid', when: 3 }), "Themes that fit a kid's birthday in March");
  assert.equal(t({ occasion: 'Birthday', who: 'one', name: 'Mia' }), "Themes that fit Mia's 1st birthday");
  assert.equal(t({ occasion: 'Bridal shower', when: 5 }), 'Themes that fit a bridal shower in May');
  assert.equal(t({ occasion: 'Anniversary', when: 'surprise' }), 'Themes that fit an anniversary');
});
