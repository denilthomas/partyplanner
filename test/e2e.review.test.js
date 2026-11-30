// The review page on a phone: enter the admin code, see product photos,
// tap Keep or Cut, fix a tag, keep the rest in one tap.
process.env.ADMIN_TOKEN = 'secret-code';
process.env.ANTHROPIC_API_KEY = '';
process.env.SERPER_API_KEY = '';
delete process.env.DATABASE_URL;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let server, base, browser, app;

before(async () => {
  app = require('../server.js');
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  await app._catalog.upsert(['stand', 'topper', 'plates', 'napkins'].map((n, i) => ({
    store: 'Etsy', title: `Cherry ${n}`, price: 10 + i, link: `https://www.etsy.com/listing/${i}`, image: h.PX,
    zones: ['dessert'], themes: ['cherry'], colors: ['red'], occasions: ['baby shower'], seed_theme: 'cherry', tagged: true,
    shows_text: n === 'topper' ? 'Happy 5th Birthday' : null,
  })));
  browser = await h.launch();
});
after(async () => { await browser.close(); server.close(); });

test('review on a phone: code, photos, Keep, Cut, fix tags, keep the rest', async () => {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(`${base}/review`);
  await page.waitForSelector('#login:not(.hidden)');
  await page.type('#code', 'wrong');
  await page.click('#go');
  await h.waitFor(page, () => /Wrong admin code/.test(document.querySelector('#login-error').textContent));
  await page.$eval('#code', (el) => { el.value = ''; });
  await page.type('#code', 'secret-code');
  await page.click('#go');
  await page.waitForSelector('.card');
  assert.match(await h.text(page, '#counts'), /4 to review · 0 kept · 0 cut · not saved \(no database yet\)/);
  assert.equal(await page.$$eval('.card', (c) => c.length), 4);
  assert.equal(await page.$eval('.card[data-id="2"] .warn', (e) => e.textContent), 'Says: Happy 5th Birthday', 'printed text is flagged before keeping');

  await page.click('.card[data-id="1"] [data-s="approved"]');
  await page.click('.card[data-id="2"] [data-s="cut"]');
  await h.waitFor(page, () => document.querySelectorAll('.card').length === 2);

  await page.click('.card[data-id="3"] .edit');
  await page.$eval('.card[data-id="3"] input[data-f="colors"]', (el) => { el.value = 'red, white'; });
  await page.click('.card[data-id="3"] [data-save]');
  await h.waitFor(page, () => /white/.test(document.querySelector('.card[data-id="3"] .chips').textContent));

  await page.click('#keep-all');
  await h.waitFor(page, () => !document.querySelector('.card') && !document.querySelector('#empty').classList.contains('hidden'));
  await h.waitFor(page, () => /0 to review · 3 kept · 1 cut/.test(document.querySelector('#counts').textContent));

  await page.click('#tabs [data-status="cut"]');
  await page.waitForSelector('.card[data-id="2"] [data-s="pending"]');
  const kept = await app._catalog.find({ zone: 'dessert', themes: ['cherry'], limit: 10 });
  assert.deepEqual(kept.map((p) => p.id).sort(), [1, 3, 4]);
  assert.deepEqual(kept.find((p) => p.id === 3).colors, ['red', 'white']);
  assert.deepEqual(errors, []);
  await page.close();
});
