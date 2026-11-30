#!/usr/bin/env node
// Live check: asks the real, deployed app for 3 looks, the way the phone
// does, and fails if it's slow or comes back thin. Uses the app's own keys
// (on Render); this script needs none.
//
//   node scripts/live-check.js [baseUrl] ["what we're celebrating"]
//
// Exit code 1 = a check failed (GitHub emails the repo owner).

const BASE = (process.argv[2] || process.env.LIVE_URL || 'https://utsav-8qx5.onrender.com').replace(/\/$/, '');
const TEXT = process.argv[3] || process.env.LIVE_TEXT || 'Baby shower with cherry on top theme';

// What "good" means (milliseconds). Her patience was about 5 seconds.
const LIMITS = {
  firstLook: Number(process.env.LIMIT_FIRST_LOOK_MS) || 5000, // a look on screen
  firstPhoto: Number(process.env.LIMIT_FIRST_PHOTO_MS) || 8000, // a real photo on screen
  total: Number(process.env.LIMIT_TOTAL_MS) || 30000, // everything done
  minLooks: 3,
  minPhotosPerLook: 4, // of the 6 collage slots
};

async function wake() {
  // Render's free plan sleeps; the first request after a nap can take ~1 min.
  const t0 = Date.now();
  for (let i = 0; i < 12; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(20000) });
      if (r.ok) return Date.now() - t0;
    } catch {}
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`${BASE} did not wake up within ~4 minutes`);
}

async function run() {
  const wakeMs = await wake();
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/directions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: TEXT, plan: {} }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok || !(res.headers.get('content-type') || '').includes('ndjson')) {
    throw new Error(`looks request failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
  const looks = {};
  let firstLook = null;
  let firstPhoto = null;
  let done = null;
  let serverTimings = null;
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      const now = Date.now() - t0;
      if (ev.type === 'look') {
        looks[ev.id] = { name: ev.name, role: ev.role, photos: 0, tries: 0, misses: [] };
        if (firstLook == null) firstLook = now;
      } else if (ev.type === 'pick' && looks[ev.dir]) {
        looks[ev.dir].tries++;
        if (ev.pick.product) {
          looks[ev.dir].photos++;
          if (firstPhoto == null) firstPhoto = now;
        } else looks[ev.dir].misses.push(ev.pick.item_name);
      } else if (ev.type === 'done') {
        done = now;
        serverTimings = ev.timings;
      }
    }
  }
  const total = done ?? Date.now() - t0;
  const list = Object.values(looks);
  const failures = [];
  if (firstLook == null || firstLook > LIMITS.firstLook) failures.push(`first look took ${fmt(firstLook)} (limit ${fmt(LIMITS.firstLook)})`);
  if (firstPhoto == null || firstPhoto > LIMITS.firstPhoto) failures.push(`first photo took ${fmt(firstPhoto)} (limit ${fmt(LIMITS.firstPhoto)})`);
  if (done == null) failures.push('the stream never finished');
  else if (total > LIMITS.total) failures.push(`all looks took ${fmt(total)} (limit ${fmt(LIMITS.total)})`);
  if (list.length < LIMITS.minLooks) failures.push(`only ${list.length} of 3 looks came back`);
  for (const l of list) {
    if (Math.min(6, l.photos) < LIMITS.minPhotosPerLook) failures.push(`"${l.name}" has only ${l.photos} photos`);
  }

  const report = [
    `## Utsav live check — ${failures.length ? 'FAILED' : 'passed'}`,
    '',
    `Asked: "${TEXT}" at ${BASE}`,
    '',
    '| Moment | Time | Limit |',
    '|---|---|---|',
    `| App woke up | ${fmt(wakeMs)} | — |`,
    `| First look on screen | ${fmt(firstLook)} | ${fmt(LIMITS.firstLook)} |`,
    `| First photo on screen | ${fmt(firstPhoto)} | ${fmt(LIMITS.firstPhoto)} |`,
    `| Everything done | ${fmt(total)} | ${fmt(LIMITS.total)} |`,
    '',
    '| Look | Job | Photos (of 6 slots) | Searched | Not found |',
    '|---|---|---|---|---|',
    ...list.map((l) => `| ${l.name} | ${l.role || ''} | ${Math.min(6, l.photos)} | ${l.tries} | ${l.misses.join(', ') || '—'} |`),
    '',
    failures.length ? `**Problems:**\n${failures.map((f) => `- ${f}`).join('\n')}` : 'All checks passed.',
    '',
    `Server timings: \`${JSON.stringify(serverTimings)}\``,
  ].join('\n');
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) require('fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n');
  if (failures.length) process.exitCode = 1;
}

function fmt(ms) { return ms == null ? 'never' : `${(ms / 1000).toFixed(1)}s`; }

run().catch((err) => {
  console.error('Live check could not run:', err.message);
  if (process.env.GITHUB_STEP_SUMMARY) require('fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Utsav live check — could not run\n\n${err.message}\n`);
  process.exitCode = 1;
});
