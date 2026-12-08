const { charactersIn, characterOf } = require('./characters');
// Stocking the catalog: search each theme by zone, tag what comes back
// with Claude (once per item), save it for review. Runs in the background
// from the admin page; a re-run only adds items it hasn't seen.

const SEED = require('../data/seed-themes.json');
const { ZONES } = require('./catalog');

// Something for the guest of honor depends on the occasion.
const HONOREE = {
  birthday: '{w} birthday crown',
  'first birthday': '{w} high chair banner',
  'baby shower': '{w} mom to be sash',
  retirement: 'retirement sash',
  graduation: 'graduation sash',
  diwali: 'Diwali rangoli decoration',
  any: '{w} party sign',
};

function queriesFor(t) {
  const o = t.occasions[0] === 'any' ? 'party' : t.occasions[0];
  const out = [];
  for (const zone of ZONES) {
    const templates = zone === 'honoree' ? [HONOREE[t.occasions[0]] || HONOREE.any] : SEED.queries[zone] || [];
    for (const q of templates) out.push({ zone, q: q.replace('{w}', t.word).replace('{o}', o).replace(/\s+/g, ' ').trim() });
  }
  return out;
}

const TAG_SYSTEM = [
  'You tag party supplies for a party-planning catalog. For each listing, from its title (and photo when given):',
  '- item_type: what it is in 1-3 words (cupcake stand, paper plates, balloon garland).',
  '- zones: where it goes at a party, one or two of: statement (balloon arch, backdrop, big banner, throne chair, neon sign, big bows), dessert (cake topper, cupcake stand or toppers, dessert plates, treat jars), tabletop (plates, napkins, cups, tablecloth, centerpiece), accent (garland, small signs, florals, candles), honoree (sash, crown, high chair banner, chair), favors (favor bags or boxes, games, photo props, guest book).',
  '- themes: 1-4 plain theme words a parent would use (cherries, superheroes, Paw Patrol, boho). colors: 1-3 plain color words (red, pink, gold, sage green).',
  '- occasions: which parties it fits (birthday, first birthday, baby shower, retirement, graduation, diwali, any). Text on it decides: "Happy 5th Birthday" is birthday only.',
  '- styles: 1-2 of classic, playful, minimal, modern, elegant, rustic, boho.',
  '- statement: for a statement piece, its kind (balloon arch, backdrop, banner, throne, bows, neon sign); else omit.',
  '- personalized: true if it is made with a name/date. licensed: true if it shows a brand character or logo.',
  '- shows_text: any specific age, name or message printed on it ("Emily is 5", "Oh Baby"); omit if none.',
  '- photo_kind: scene (styled at a party) or product (plain shot), when a photo is given.',
  '- keep: false if it is not party supplies (a toy, clothing, food, a book) or is broken or adult; else true.',
].join('\n');

const TAG_TOOL = {
  name: 'tag_listings',
  description: 'Tag each listing, in the order given.',
  input_schema: {
    type: 'object',
    properties: {
      listings: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            i: { type: 'integer' },
            item_type: { type: 'string' },
            zones: { type: 'array', items: { type: 'string', enum: ZONES } },
            themes: { type: 'array', items: { type: 'string' } },
            colors: { type: 'array', items: { type: 'string' } },
            occasions: { type: 'array', items: { type: 'string' } },
            styles: { type: 'array', items: { type: 'string' } },
            statement: { type: 'string' },
            personalized: { type: 'boolean' },
            licensed: { type: 'boolean' },
            shows_text: { type: 'string' },
            photo_kind: { type: 'string', enum: ['scene', 'product'] },
            keep: { type: 'boolean' },
          },
          required: ['i', 'item_type', 'zones', 'themes', 'colors', 'occasions', 'keep'],
        },
      },
    },
    required: ['listings'],
  },
};

// Tag up to ~8 listings in one call; photos when we can, words alone if a
// photo can't be fetched.
async function tagBatch(items, { callTool, model, photos = true }) {
  const lines = items.map((p, i) => `${i}. ${p.title} · ${p.store} · $${p.price}`).join('\n');
  const content = photos
    ? [
      ...items.flatMap((p, i) => (p.image && /^https?:/.test(p.image) ? [{ type: 'text', text: `Photo for listing ${i}:` }, { type: 'image', source: { type: 'url', url: p.image } }] : [])),
      { type: 'text', text: `Listings:\n${lines}` },
    ]
    : `Listings:\n${lines}`;
  try {
    const out = await callTool({ system: TAG_SYSTEM, tool: TAG_TOOL, messages: [{ role: 'user', content }], max_tokens: 2500, model, timeout: 60000 });
    return items.map((p, i) => ({ p, tags: (out.listings || []).find((t) => t.i === i) || null }));
  } catch (err) {
    if (photos) return tagBatch(items, { callTool, model, photos: false });
    throw err;
  }
}

// One seed run. job is updated as it goes, so the admin page can show progress.
async function runSeed({ catalog, searchProducts, searchAmazonImages, callTool, model, themes, perQuery = 10, job, log = console.log }) {
  const list = SEED.themes.filter((t) => !themes || !themes.length || themes.includes(t.theme));
  job.total = list.reduce((n, t) => n + queriesFor(t).length, 0);
  job.done = 0;
  job.added = 0;
  job.dropped = 0;
  for (const t of list) {
    job.theme = t.theme;
    const found = [];
    for (const { zone, q } of queriesFor(t)) {
      if (job.stop) return job;
      try {
        // Google Shopping (most stores) and Google Images for Amazon, side by side
        const [shop, amazon] = await Promise.all([
          searchProducts(q, perQuery),
          searchAmazonImages ? searchAmazonImages(q, perQuery) : [],
        ]);
        for (const r of [...(shop || []).filter((x) => x.price > 0), ...(amazon || [])]) {
          if (!r.image) continue;
          found.push({ store: r.retailer, title: r.name, price: r.price, link: r.url, image: r.image, zones: [zone], seed_theme: t.theme, source: `seed: ${q}` });
        }
      } catch (err) { log(`[seed] search failed "${q}": ${err.message}`); }
      job.done++;
    }
    // dedupe within the theme, then tag in batches
    const seen = new Set();
    const unique = found.filter((p) => { const k = `${p.store}|${p.title}`.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    for (let k = 0; k < unique.length; k += 8) {
      if (job.stop) return job;
      const batch = unique.slice(k, k + 8);
      let tagged;
      try { tagged = await tagBatch(batch, { callTool, model }); } catch (err) { log(`[seed] tagging failed: ${err.message}`); tagged = batch.map((p) => ({ p, tags: null })); }
      const keep = [];
      for (const { p, tags } of tagged) {
        if (tags && tags.keep === false) { job.dropped++; continue; }
        // a Spider-Man search also turns up Batman plates: those keep their own character, not this one
        const named = charactersIn(p.title, tags ? tags.themes : []);
        const ownTheme = t.character && named.length && !named.includes(characterOf(t.theme)) ? [] : [t.theme];
        const branded = named.length > 0;
        keep.push(tags
          ? { ...p, ...tags, zones: [...new Set([...(tags.zones || []), ...p.zones])], themes: [...new Set([...(tags.themes || []), ...named, ...ownTheme])], occasions: tags.occasions && tags.occasions.length ? tags.occasions : t.occasions, licensed: !!tags.licensed || branded, tagged: true }
          : { ...p, themes: [...new Set([...named, ...ownTheme])], occasions: t.occasions, licensed: !!t.licensed || branded, tagged: false });
      }
      const { added } = await catalog.upsert(keep);
      job.added += added;
    }
    log(`[seed] ${t.theme}: ${unique.length} found`);
  }
  job.theme = null;
  return job;
}

module.exports = { runSeed, tagBatch, queriesFor, SEED, TAG_TOOL, TAG_SYSTEM };
