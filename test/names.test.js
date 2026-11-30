// The name bank: people-written names, picked to fit the party.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { candidates, occasionOf } = require('../lib/names');
const NOV = new Date('2026-11-30T12:00:00');
const APR = new Date('2027-04-10T12:00:00');

test('picks names for the occasion and theme, fills in name and age', () => {
  assert.equal(candidates({ text: 'Baby shower with cherry on top theme', today: NOV })[0], 'The Cherry on Top Is on the Way');
  assert.deepEqual(candidates({ text: 'Birthday, into superheroes', plan: { honoreeName: 'Ezra' }, today: NOV }).slice(0, 2), ["Ezra's Super Power Hour", 'Calling All Heroes']);
  assert.equal(candidates({ text: 'Birthday for Leo, turning 3. Into: Dinosaurs.', plan: { honoreeName: 'Leo', honoreeAge: 3 }, today: NOV })[0], 'Three-Rex');
});

test('never a name for another theme, age, season or a guessed gender', () => {
  const unicorn = candidates({ text: 'Birthday for Mia, turning 3. Into: Unicorns.', plan: { honoreeName: 'Mia', honoreeAge: 3 }, today: NOV });
  assert.ok(!unicorn.includes('Three-Rex'), 'no dinosaur name for a unicorn party');
  assert.ok(!candidates({ text: '1st birthday bunny', plan: { honoreeAge: 1 }, today: NOV }).includes('Some BUNNY Turned One'), 'spring name not in November');
  assert.ok(candidates({ text: '1st birthday bunny', plan: { honoreeAge: 1 }, today: APR }).includes('Some BUNNY Turned One'));
  assert.ok(!candidates({ text: 'nautical baby shower', today: NOV }).includes("Oh Buoy, It's a Boy"), 'no gender guessed');
  assert.ok(candidates({ text: "nautical baby shower, it's a boy", today: NOV }).includes("Oh Buoy, It's a Boy"));
  assert.ok(!candidates({ text: 'superhero birthday', today: NOV }).some((n) => n.includes('{')), 'no blanks when the name is unknown');
});

test('occasion is read from the plan or the words', () => {
  assert.equal(occasionOf('Birthday, turning 1.', {}), 'first birthday');
  assert.equal(occasionOf('', { eventType: 'Birthday', honoreeAge: 1 }), 'first birthday');
  assert.equal(occasionOf('golf retirement for my dad'), 'retirement');
  assert.equal(occasionOf('boho spring party'), null);
});
