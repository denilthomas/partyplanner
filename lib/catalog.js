// The catalog: party products we keep, tagged once and reviewed by a
// person, so looks are built from vetted items in milliseconds instead of
// live web searches. Postgres when DATABASE_URL is set, else in memory
// (tests, local dev).
//
// A product: { id, key, store, title, price, link, image, item_type,
//   zones[], themes[], colors[], occasions[], styles[], statement,
//   personalized, licensed, shows_text, photo_kind, status, source,
//   seed_theme, tagged, checked_at, created_at }
// status: pending (not shown to anyone but the person whose search found
// it) · approved · cut

const { canonical, NAMES: CHARACTER_NAMES } = require('./characters');

const ZONES = ['statement', 'dessert', 'tabletop', 'accent', 'honoree', 'favors'];
const STATUSES = ['pending', 'approved', 'cut'];

// "Cherries", "cherry" and "CHERRY" are one theme word.
function norm(w) {
  let s = String(w || '').toLowerCase().trim().replace(/[^a-z0-9& -]/g, '').replace(/\s+/g, ' ');
  if (s.length > 4 && s.endsWith('ies')) s = `${s.slice(0, -3)}y`;
  else if (s.length > 3 && s.endsWith('es') && /(ches|shes|xes|sses)$/.test(s)) s = s.slice(0, -2);
  else if (s.length > 5 && s.endsWith('oes')) s = s.slice(0, -2); // heroes → hero
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  return canonical(s);
}
const normAll = (list) => [...new Set((list || []).map(norm).filter(Boolean))];

function productKey(p) {
  const link = String(p.link || '').split('?')[0].toLowerCase();
  return link && !/\/search|[?&]q=/.test(String(p.link)) ? link : `${String(p.store || '').toLowerCase()}|${String(p.title || '').toLowerCase().slice(0, 80)}`;
}

function clean(p) {
  return {
    key: p.key || productKey(p),
    store: String(p.store || '').slice(0, 60),
    title: String(p.title || '').slice(0, 300),
    price: Number(p.price) || 0,
    link: String(p.link || ''),
    image: String(p.image || ''),
    item_type: norm(p.item_type || ''),
    zones: (p.zones || []).filter((z) => ZONES.includes(z)),
    themes: normAll(p.themes),
    colors: normAll(p.colors),
    occasions: normAll(p.occasions && p.occasions.length ? p.occasions : ['any']),
    styles: normAll(p.styles),
    statement: p.statement ? norm(p.statement) : null,
    personalized: !!p.personalized,
    licensed: !!p.licensed,
    shows_text: p.shows_text ? String(p.shows_text).slice(0, 80) : null,
    photo_kind: ['scene', 'product'].includes(p.photo_kind) ? p.photo_kind : null,
    status: STATUSES.includes(p.status) ? p.status : 'pending',
    source: String(p.source || 'seed').slice(0, 40),
    seed_theme: p.seed_theme ? norm(p.seed_theme) : null,
    tagged: !!p.tagged,
  };
}

// Best first: item type, then theme words, then colors; a styled scene wins
// for the big photo.
// Words that tie an item to one theme: a cherry plate can't go to a farm
// party. Items with none of them (plain red balloons, gold cake stand) are
// "basics" any theme can borrow by color.
const NOT_DISTINCT = new Set(['first', 'birthday', 'spring', 'summer', 'fall', 'winter', 'little', 'party', 'boho', 'milestone', 'black', 'gold', 'sunshine', 'blooms', 'top', 'some', 'outer', 'the', 'and']);
let distinct = null;
function distinctWords() {
  if (distinct) return distinct;
  const seed = require('../data/seed-themes.json');
  const words = new Set();
  for (const t of seed.themes) for (const w of `${t.theme} ${t.word || ''} ${t.label || ''}`.toLowerCase().split(/[^a-z]+/)) {
    const n = norm(w);
    if (n.length > 3 && !NOT_DISTINCT.has(n)) words.add(n);
  }
  for (const c of CHARACTER_NAMES) words.add(c);
  return (distinct = [...words]);
}
function isBasic(p) {
  if (p.licensed || p.shows_text || p.personalized) return false;
  // the title, not the tags: everything stocked for cherry is tagged cherry, plain cloths included
  const text = ` ${normAll(String(p.title || '').split(/[^a-zA-Z]+/)).join(' ')} `;
  return !distinctWords().some((w) => text.includes(` ${w} `) || text.includes(` ${w}`));
}

function rank(products, want) {
  const themes = normAll(want.themes);
  const colors = normAll(want.colors);
  const styles = normAll(want.styles);
  const itemWords = normAll(String(want.item || '').split(/\s+/)).filter((w) => w.length > 2);
  const score = (p) => {
    const typeHit = p.item_type && itemWords.some((w) => p.item_type.includes(w)) ? 4 : 0;
    const themeHits = p.themes.filter((t) => themes.some((w) => t === w || t.includes(w) || w.includes(t))).length;
    const colorHits = p.colors.filter((c) => colors.includes(c)).length;
    const scene = want.zone === 'statement' && p.photo_kind === 'scene' ? 1 : 0;
    const styleHits = p.styles.filter((x) => styles.includes(x)).length;
    const told = p.shows_text ? -3 : 0; // printed ages or messages fit fewer parties
    return themeHits * 10 + typeHit + colorHits * 2 + styleHits + scene + told;
  };
  // basics need the look's color or the right item type
  const min = want.basic ? 2 : (themes.length ? 10 : -Infinity);
  return products.filter((p) => !want.basic || isBasic(p)).map((p) => ({ p, s: score(p) })).filter((x) => x.s >= min).sort((a, b) => b.s - a.s).map((x) => x.p);
}

// Character items only show for that character: a Spider-Man party gets
// Spider-Man or unbranded items, never Batman. With no character named,
// branded items need a licensed piece or a theme match, as before.
function fitsCharacter(p, want, themes) {
  const named = themes.filter((t) => CHARACTER_NAMES.has(t));
  const ch = want.character ? norm(want.character) : (named.length === 1 ? named[0] : null);
  if (ch) {
    if (p.themes.some((t) => CHARACTER_NAMES.has(t) && t !== ch)) return false;
    return !p.licensed || p.themes.includes(ch);
  }
  return !!want.licensed || !p.licensed || themes.some((t) => p.themes.includes(t));
}

function fitsOccasion(p, occasion) {
  const o = norm(occasion || '');
  return !o || p.occasions.includes('any') || p.occasions.some((x) => x === o || o.includes(x) || x.includes(o));
}

// ---------- in memory ----------
// Themes people typed that we don't carry yet, most asked first.
function summarize(asks) {
  const by = new Map();
  for (const a of asks) {
    const k = a.q;
    const r = by.get(k) || { q: k, n: 0, occasions: [], last: a.at };
    r.n++;
    if (a.occasion && !r.occasions.includes(a.occasion)) r.occasions.push(a.occasion);
    if (a.at > r.last) r.last = a.at;
    by.set(k, r);
  }
  return [...by.values()].sort((a, b) => b.n - a.n || (a.last < b.last ? 1 : -1));
}

function memoryCatalog() {
  const asks = [];
  const inspo = [];
  let inspoNext = 1;
  const rows = new Map();
  let next = 1;
  const api = {
    kind: 'memory',
    async init() {},
    async upsert(list) {
      let added = 0;
      for (const raw of list) {
        const p = clean(raw);
        const old = [...rows.values()].find((r) => r.key === p.key);
        if (old) {
          // a known item: refresh what changes at the store; its tags and a
          // person's decision stay as they are
          for (const c of FRESH) if (p[c]) old[c] = p[c];
          old.checked_at = new Date().toISOString();
        } else {
          rows.set(next, { ...p, id: next, created_at: new Date().toISOString(), checked_at: new Date().toISOString() });
          next++;
          added++;
        }
      }
      return { added };
    },
    async find(want = {}) {
      const exclude = want.exclude || new Set();
      const pool = [...rows.values()].filter((p) => p.status === 'approved'
        && (!want.zone || p.zones.includes(want.zone))
        && fitsOccasion(p, want.occasion)
        && !exclude.has(p.key)
        && fitsCharacter(p, want, normAll(want.themes)));
      return rank(pool, want).slice(0, want.limit || 5);
    },
    async list({ status = 'pending', theme, untagged, limit = 60, offset = 0 } = {}) {
      return [...rows.values()]
        .filter((p) => (!status || p.status === status) && (!theme || p.seed_theme === norm(theme) || p.themes.includes(norm(theme))) && (!untagged || !p.tagged))
        .sort((a, b) => a.id - b.id)
        .slice(offset, offset + limit);
    },
    async setStatusByKey(key, status) {
      const p = [...rows.values()].find((r) => r.key === key);
      if (p) p.status = status;
      return p || null;
    },
    async update(id, changes) {
      const p = rows.get(Number(id));
      if (!p) return null;
      const merged = clean({ ...p, ...changes, key: p.key });
      Object.assign(p, merged, { checked_at: new Date().toISOString() });
      return p;
    },
    async stats() {
      const out = { pending: 0, approved: 0, cut: 0, themes: {} };
      for (const p of rows.values()) {
        out[p.status]++;
        const t = p.seed_theme || '(gap)';
        out.themes[t] = out.themes[t] || { pending: 0, approved: 0, cut: 0 };
        out.themes[t][p.status]++;
      }
      return out;
    },
    async clear() { rows.clear(); next = 1; asks.length = 0; inspo.length = 0; },
    // blog posts: { id, url, theme, title, image, site, author, status, source, look }
    async addInspo(posts) {
      let added = 0;
      for (const x of posts) {
        if (inspo.some((y) => y.url === x.url)) continue;
        inspo.push({ id: inspoNext++, status: 'pending', source: 'auto', look: null, ...x, theme: norm(x.theme) });
        added++;
      }
      return added;
    },
    async listInspo({ theme, status, limit = 60 } = {}) {
      return inspo.filter((x) => (!theme || x.theme === norm(theme)) && (!status || x.status === status)).slice(0, limit);
    },
    async getInspo(id) { return inspo.find((x) => x.id === Number(id)) || null; },
    async refreshInspo(p) { const x = inspo.find((y) => y.url === p.url); if (x) Object.assign(x, { title: p.title, image: p.image, site: p.site, author: p.author }); return !!x; },
    async updateInspo(id, changes) {
      const x = inspo.find((y) => y.id === Number(id));
      if (!x) return null;
      for (const k of ['status', 'look', 'theme']) if (k in changes) x[k] = k === 'theme' ? norm(changes[k]) : changes[k];
      return x;
    },
    async logRequest({ q, occasion }) { asks.push({ q: norm(q), occasion: occasion || null, at: new Date().toISOString() }); },
    async requests() { return summarize(asks); },
  };
  return api;
}

// ---------- Postgres ----------
// What a store can change; everything else is ours (tags, review).
const FRESH = ['title', 'price', 'link', 'image'];
const COLS = ['key', 'store', 'title', 'price', 'link', 'image', 'item_type', 'zones', 'themes', 'colors', 'occasions', 'styles', 'statement', 'personalized', 'licensed', 'shows_text', 'photo_kind', 'status', 'source', 'seed_theme', 'tagged'];

function pgCatalog(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, // Render's internal URL (host with no dots) and localhost need no TLS; an external URL does.
    ssl: /@(localhost|127\.0\.0\.1|[a-z0-9-]+)(:\d+)?\//i.test(url) ? false : { rejectUnauthorized: false }, max: 5 });
  const fromRow = (r) => ({ ...r, price: Number(r.price) });
  const api = {
    kind: 'postgres',
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS products (
        id SERIAL PRIMARY KEY, key TEXT UNIQUE NOT NULL, store TEXT, title TEXT, price NUMERIC, link TEXT, image TEXT,
        item_type TEXT, zones TEXT[] DEFAULT '{}', themes TEXT[] DEFAULT '{}', colors TEXT[] DEFAULT '{}',
        occasions TEXT[] DEFAULT '{any}', styles TEXT[] DEFAULT '{}', statement TEXT, personalized BOOLEAN DEFAULT false,
        licensed BOOLEAN DEFAULT false, shows_text TEXT, photo_kind TEXT, status TEXT DEFAULT 'pending', source TEXT,
        seed_theme TEXT, tagged BOOLEAN DEFAULT false, checked_at TIMESTAMPTZ DEFAULT now(), created_at TIMESTAMPTZ DEFAULT now())`);
      await pool.query('CREATE INDEX IF NOT EXISTS products_status ON products (status)');
      await pool.query('CREATE INDEX IF NOT EXISTS products_themes ON products USING GIN (themes)');
      await pool.query(`CREATE TABLE IF NOT EXISTS inspirations (
        id SERIAL PRIMARY KEY, url TEXT UNIQUE NOT NULL, theme TEXT NOT NULL, title TEXT, image TEXT, site TEXT, author TEXT,
        status TEXT NOT NULL DEFAULT 'pending', source TEXT, look JSONB, created_at TIMESTAMPTZ DEFAULT now())`);
      await pool.query('CREATE TABLE IF NOT EXISTS theme_requests (id SERIAL PRIMARY KEY, q TEXT NOT NULL, occasion TEXT, at TIMESTAMPTZ DEFAULT now())');
    },
    async addInspo(posts) {
      let added = 0;
      for (const x of posts) {
        const r = await pool.query(`INSERT INTO inspirations (url, theme, title, image, site, author, status, source)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (url) DO NOTHING`,
          [x.url, norm(x.theme), x.title || '', x.image || '', x.site || '', x.author || '', x.status || 'pending', x.source || 'auto']);
        added += r.rowCount;
      }
      return added;
    },
    async listInspo({ theme, status, limit = 60 } = {}) {
      const params = [];
      const where = [];
      if (theme) { params.push(norm(theme)); where.push(`theme = $${params.length}`); }
      if (status) { params.push(status); where.push(`status = $${params.length}`); }
      params.push(limit);
      const r = await pool.query(`SELECT * FROM inspirations ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id LIMIT $${params.length}`, params);
      return r.rows;
    },
    async getInspo(id) { return (await pool.query('SELECT * FROM inspirations WHERE id = $1', [Number(id)])).rows[0] || null; },
    async refreshInspo(p) {
      const r = await pool.query('UPDATE inspirations SET title = $2, image = $3, site = $4, author = $5 WHERE url = $1', [p.url, p.title || '', p.image || '', p.site || '', p.author || '']);
      return r.rowCount > 0;
    },
    async updateInspo(id, changes) {
      const sets = [];
      const params = [];
      for (const k of ['status', 'look', 'theme']) if (k in changes) {
        params.push(k === 'look' ? JSON.stringify(changes[k]) : k === 'theme' ? norm(changes[k]) : changes[k]);
        sets.push(`${k} = $${params.length}`);
      }
      if (!sets.length) return this.getInspo(id);
      params.push(Number(id));
      return (await pool.query(`UPDATE inspirations SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params)).rows[0] || null;
    },
    async logRequest({ q, occasion }) { await pool.query('INSERT INTO theme_requests (q, occasion) VALUES ($1, $2)', [norm(q), occasion || null]); },
    async requests() {
      const r = await pool.query('SELECT q, occasion, at FROM theme_requests ORDER BY at DESC LIMIT 2000');
      return summarize(r.rows.map((x) => ({ q: x.q, occasion: x.occasion, at: new Date(x.at).toISOString() })));
    },
    async upsert(list) {
      let added = 0;
      for (const raw of list) {
        const p = clean(raw);
        const vals = COLS.map((c) => p[c]);
        const r = await pool.query(
          `INSERT INTO products (${COLS.join(',')}) VALUES (${COLS.map((_, i) => `$${i + 1}`).join(',')})
           ON CONFLICT (key) DO UPDATE SET ${FRESH.map((c) => `${c} = COALESCE(NULLIF(EXCLUDED.${c}, ${c === 'price' ? 0 : "''"}), products.${c})`).join(', ')}, checked_at = now()
           RETURNING (xmax = 0) AS inserted`, vals);
        if (r.rows[0] && r.rows[0].inserted) added++;
      }
      return { added };
    },
    async find(want = {}) {
      const themes = normAll(want.themes);
      const params = ['approved'];
      let where = 'status = $1';
      if (want.zone) { params.push(want.zone); where += ` AND $${params.length} = ANY(zones)`; }
      if (themes.length) { params.push(themes); where += ` AND themes && $${params.length}`; }
      const r = await pool.query(`SELECT * FROM products WHERE ${where} LIMIT 300`, params);
      const exclude = want.exclude || new Set();
      const pool2 = r.rows.map(fromRow).filter((p) => fitsOccasion(p, want.occasion) && !exclude.has(p.key)
        && fitsCharacter(p, want, themes));
      return rank(pool2, want).slice(0, want.limit || 5);
    },
    async list({ status = 'pending', theme, untagged, limit = 60, offset = 0 } = {}) {
      const params = [];
      const where = [];
      if (status) { params.push(status); where.push(`status = $${params.length}`); }
      if (theme) { params.push(norm(theme)); where.push(`(seed_theme = $${params.length} OR $${params.length} = ANY(themes))`); }
      if (untagged) where.push('NOT tagged');
      params.push(limit, offset);
      const r = await pool.query(`SELECT * FROM products ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
      return r.rows.map(fromRow);
    },
    async setStatusByKey(key, status) {
      const r = await pool.query('UPDATE products SET status = $2 WHERE key = $1 RETURNING *', [key, status]);
      return r.rows[0] ? fromRow(r.rows[0]) : null;
    },
    async update(id, changes) {
      const r0 = await pool.query('SELECT * FROM products WHERE id = $1', [Number(id)]);
      if (!r0.rows[0]) return null;
      const p = clean({ ...fromRow(r0.rows[0]), ...changes, key: r0.rows[0].key });
      const cols = COLS.filter((c) => c !== 'key');
      const r = await pool.query(`UPDATE products SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, checked_at = now() WHERE id = $1 RETURNING *`, [Number(id), ...cols.map((c) => p[c])]);
      return fromRow(r.rows[0]);
    },
    async stats() {
      const r = await pool.query("SELECT COALESCE(seed_theme, '(gap)') AS theme, status, count(*)::int AS n FROM products GROUP BY 1, 2");
      const out = { pending: 0, approved: 0, cut: 0, themes: {} };
      for (const { theme, status, n } of r.rows) {
        out[status] = (out[status] || 0) + n;
        out.themes[theme] = out.themes[theme] || { pending: 0, approved: 0, cut: 0 };
        out.themes[theme][status] = n;
      }
      return out;
    },
    async clear() { await pool.query('TRUNCATE products RESTART IDENTITY'); },
    async end() { await pool.end(); },
  };
  return api;
}

function createCatalog(url = process.env.DATABASE_URL) {
  return url ? pgCatalog(url) : memoryCatalog();
}

module.exports = { fitsCharacter, isBasic, createCatalog, memoryCatalog, pgCatalog, norm, normAll, rank, productKey, ZONES, STATUSES };
