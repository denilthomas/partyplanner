// Shared harness for end-to-end tests: boots the real server on a random port
// (no API keys) and drives the real UI in headless Chrome. External AI/search
// endpoints are mocked at the browser's network layer so runs are free and
// deterministic; pure endpoints (e.g. /api/checkout/plan) hit the real server.
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const p of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']) {
    if (fs.existsSync(p)) return p;
  }
  return undefined; // fall back to puppeteer's bundled browser
}

async function startServer() {
  const port = 4100 + Math.floor(Math.random() * 800);
  const env = { ...process.env, PORT: String(port), ANTHROPIC_API_KEY: '', GEMINI_API_KEY: '', SERPER_API_KEY: '' };
  const proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 8000);
    proc.stdout.on('data', (d) => { if (String(d).includes('running')) { clearTimeout(t); resolve(); } });
    proc.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
  return { url: `http://localhost:${port}`, stop: () => proc.kill() };
}

const PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const prod = (title, retailer, price, link) => ({ title, retailer, price, link: link || `https://www.example.com/${encodeURIComponent(title)}`, thumbnail: PX });
const pick = (item_name, shot, product, extra = {}) => ({ item_name, bucket: shot === 'setup' ? 'wall_backdrop' : 'tabletop', shot, product, quantity: 1, ...extra });

// Three looks for "Retirement", 2 pieces each, and one extra piece the full board adds.
const LOOKS = [
  { name: 'Country Club Classic', description: 'Emerald and gold, like the 19th hole.', palette: ['#1f5c3a', '#c9a227'], signature_motif: 'golf',
    picks: [pick('emerald balloon garland kit', 'setup', prod('Emerald Gold Garland Kit', 'Amazon', 25)), pick('emerald paper plates', 'detail', prod('Emerald Plates 24ct', 'Target', 10), { pack_size: 24 })] },
  { name: 'Hole in One Fun', description: 'Bright greens and playful flags.', palette: ['#4caf50', '#ffffff'], signature_motif: 'flags',
    picks: [pick('green white backdrop', 'setup', prod('Green Stripe Backdrop', 'Walmart', 30)), pick('golf flag napkins', 'detail', prod('Golf Flag Napkins', 'Etsy', 6))] },
  { name: 'Modern Fairway', description: 'Sage, cream and clean lines.', palette: ['#9cb79b', '#faf7f0'], signature_motif: 'none',
    picks: [pick('sage table set', 'setup', prod('Sage Table Set', 'Target', 40)), pick('sage cups', 'detail', prod('Sage Cups 20ct', 'Amazon', 8), { pack_size: 20 })] },
];
const EXTRA = pick('scorecard welcome sign', 'detail', prod('Scorecard Welcome Sign', 'Etsy', 5));

// The /api/directions stream, as the server sends it: plan details, then
// each look as soon as it's written, its pieces as they're searched, its
// products as they're found.
function looksStream(plan = { eventType: 'Retirement' }, looks = LOOKS) {
  return [
    { type: 'plan', plan },
    ...looks.flatMap((l, id) => [
      { type: 'look', id, name: l.name, description: l.description, palette: l.palette, signature_motif: l.signature_motif, role: ['classic', 'twist', 'minimal'][id] },
      ...l.picks.map((p, index) => ({ type: 'piece', dir: id, index, item_name: p.item_name, bucket: p.bucket, shot: p.shot })),
    ]),
    ...looks.flatMap((l, dir) => l.picks.map((p, index) => ({ type: 'pick', dir, index, pick: p }))),
    ...looks.map((l, dir) => ({ type: 'look_done', dir, found: l.picks.length })),
    { type: 'done', timings: {} },
  ];
}

// The /api/moodboard stream for a chosen look: its pieces come back first, then the extra.
function boardStream(body, extra = [EXTRA]) {
  const seed = body.seed || [];
  const theme = body.direction || { name: 'Board', description: '', palette: [] };
  const all = [...seed, ...extra];
  return [
    { type: 'theme', theme, pieces: all.map((p, index) => ({ index, item_name: p.item_name, bucket: p.bucket, shot: p.shot })) },
    ...all.map((p, index) => ({ type: 'pick', index, pick: p })),
    { type: 'done', subtotal: 0, budget: null },
  ];
}

const FIXTURES = { LOOKS, EXTRA };

/**
 * Open the app with mocked AI endpoints.
 * @param {object} opts
 *   routes: { '/api/x': (body, ctx) => ({ status?, json | ndjson: [lines], delay? }) } overrides
 *   storage: object to seed into localStorage('partyplanner')
 */
// Stocked themes the app offers (the real list comes from the catalog).
const THEMES = [
  { theme: 'dinosaurs', label: 'Dinosaurs', photo: null },
  { theme: 'cherry', label: 'Cherry on top', photo: null },
  { theme: 'space', label: 'Outer space', photo: null },
  { theme: 'spider-man', label: 'Spider-Man', photo: null },
];

async function openApp(browser, baseUrl, opts = {}) {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844 });
  const calls = [];
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', async (d) => { errors.push('dialog: ' + d.message()); await d.dismiss(); });

  const defaults = {
    '/api/directions': () => ({ ndjson: looksStream() }),
    '/api/moodboard': (body) => ({ ndjson: boardStream(body) }),
    '/api/chat': () => ({ json: { content: [{ type: 'text', text: 'ok' }] } }),
    '/api/themes': () => ({ json: { themes: THEMES } }),
    '/api/themes/match': (b, { query }) => {
      const t = THEMES.find((x) => x.label.toLowerCase() === String(query.q || '').toLowerCase());
      return { json: t ? { match: t } : { match: null, closest: THEMES.slice(0, 2) } };
    },
  };
  const routes = { ...defaults, ...(opts.routes || {}) };

  await page.setRequestInterception(true);
  page.on('request', async (req) => {
    const u = new URL(req.url());
    if (u.hostname.includes('stripe')) return req.respond({ status: 200, contentType: 'application/javascript', body: '' });
    const handler = routes[u.pathname];
    if (!handler || !u.pathname.startsWith('/api/')) return req.continue();
    let body = {};
    try { body = JSON.parse(req.postData() || '{}'); } catch {}
    calls.push({ path: u.pathname, body });
    const r = await handler(body, { calls, query: Object.fromEntries(u.searchParams) });
    if (r.delay) await new Promise((res) => setTimeout(res, r.delay));
    if (r.ndjson) return req.respond({ status: r.status || 200, contentType: 'application/x-ndjson', body: r.ndjson.map((l) => JSON.stringify(l)).join('\n') + '\n' });
    req.respond({ status: r.status || 200, contentType: 'application/json', body: JSON.stringify(r.json) });
  });

  // Every test starts from its own storage (seeded or empty); reloads within a
  // test keep whatever the app persisted.
  await page.evaluateOnNewDocument((s) => {
    if (!sessionStorage.getItem('__seeded')) {
      if (s) localStorage.setItem('partyplanner', JSON.stringify(s));
      else localStorage.removeItem('partyplanner');
      sessionStorage.setItem('__seeded', '1');
    }
  }, opts.storage || null);
  await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });
  await ready(page);
  return { page, calls, errors };
}

const visible = (page, sel) => page.$eval(sel, (el) => !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none').catch(() => false);
const text = (page, sel) => page.$eval(sel, (el) => el.textContent.trim());

// Programmatic tap (logic only — see realTap for hit-testing).
async function tap(page, sel) {
  await page.$eval(sel, (el) => el.click());
}

// Real pointer tap at the element's centre: fails if something covers it.
// Returns what a finger would actually hit at the element's centre.
async function hitTarget(page, sel) {
  return page.$eval(sel, (el) => {
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return { ok: !!hit && (hit === el || el.contains(hit)), hit: hit ? (hit.id || hit.className) : null };
  });
}

async function waitFor(page, fn, ...args) {
  return page.waitForFunction(fn, { timeout: 5000 }, ...args);
}

// The app has booted (home chips rendered).
async function ready(page) {
  await page.waitForSelector('#home-occasions .pp-chip');
}

const stage = (page) => page.evaluate(() => document.body.dataset.stage);

// Home: tap an occasion chip (or type a description) → wait for the 3 looks.
async function startLooks(page, occasion = 'Retirement', { typed = false } = {}) {
  if (typed) {
    await page.type('#home-chat-input', occasion);
    await tap(page, '#home-chat-send');
  } else {
    await page.evaluate((o) => {
      const c = [...document.querySelectorAll('#home-occasions .pp-chip')].find((b) => b.textContent === o);
      if (!c) throw new Error('no occasion chip ' + o);
      c.click();
    }, occasion);
  }
  await skipQuestions(page);
  await waitFor(page, () => document.body.dataset.stage === 'directions' && document.querySelectorAll('.look-card').length >= 1
    && !document.querySelector('.look-card .board-skel'));
}

// Tap Skip through any quick questions until the looks start loading.
async function skipQuestions(page) {
  for (let i = 0; i < 10; i++) {
    const s = await page.evaluate(() => document.body.dataset.stage);
    if (s !== 'asking') return;
    await page.$eval('#ask-skip', (b) => b.click());
  }
}

// Looks → tap one → wait for the full board to finish.
async function pickLook(page, i = 0) {
  await page.$eval(`.look-card[data-look="${i}"]`, (el) => el.click());
  await waitFor(page, () => document.body.dataset.stage === 'board' && !document.querySelector('#board-add').disabled);
}

// Drive home → looks → board → cart; closes the guests question if it opens.
async function reachCart(page) {
  await startLooks(page);
  await pickLook(page, 0);
  await tap(page, '#board-add');
  await waitFor(page, () => document.body.dataset.stage === 'cart');
  if (await visible(page, '#field-picker')) await tap(page, '#field-picker-done');
}

async function launch() {
  return puppeteer.launch({ headless: true, executablePath: findChrome(), args: ['--no-sandbox'] });
}

module.exports = { THEMES, startServer, openApp, launch, ready, stage, visible, text, startLooks, skipQuestions, pickLook, reachCart, waitFor, tap, hitTarget, looksStream, boardStream, FIXTURES, PX };
