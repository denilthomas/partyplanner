const express = require('express');
const path = require('path');
const { analyzeSpace, extractItems } = require('./mcp-servers/gemini-vision');
const { generateImages } = require('./mcp-servers/gemini-image');
const themeStore = require('./mcp-servers/theme-store');
const { searchProducts, searchKits, findListing, isSearchLink } = require('./mcp-servers/serper-search');
const { buildCheckoutPlan, createUCPCheckout, completeUCPCheckout } = require('./mcp-servers/ucp-checkout');

const app = express();
const PORT = process.env.PORT || 3000;

const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';

app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── Health: which upstreams are configured (no secrets returned) ──
// Lets a developer — or an agent driving the app — see why a stage would fail.
// Claude model for the chat assistant and the theme/shopper agents.
// Server-owned: the browser can't pick a (pricier) model or a bigger budget.
// claude-sonnet-4-6 retires no sooner than 2027-02-17; override on Render
// with ANTHROPIC_MODEL when it's time to move.
const AGENT_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6';
const CHAT_MAX_TOKENS = 2048;
const { modelsFor: geminiModelsFor } = require('./mcp-servers/gemini-client');

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    services: {
      anthropic: !!ANTHROPIC_KEY,          // chat, theme + shopper agents
      gemini: !!process.env.GEMINI_API_KEY, // image generation + extraction
      serper: !!process.env.SERPER_API_KEY, // product search
    },
    // Which models will be tried, in order (no secrets).
    models: {
      claude: AGENT_MODEL,
      fitCheck: fitEnabled() ? fitModel : 'off', // checks each pick fits the party
      geminiVision: geminiModelsFor('vision'),
      geminiImage: geminiModelsFor('image'),
    },
  });
});

// ── Claude API proxy ──
app.post('/api/chat', async (req, res) => {
  if (!ANTHROPIC_KEY) {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured on server' });
  }

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
      },
      // Only forward what the planner needs; model and budget are server-owned.
      body: JSON.stringify({
        model: AGENT_MODEL,
        max_tokens: Math.min(Number(req.body?.max_tokens) || CHAT_MAX_TOKENS, CHAT_MAX_TOKENS),
        system: req.body?.system,
        tools: req.body?.tools,
        messages: req.body?.messages,
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json(data);
    }

    res.json(data);
  } catch (err) {
    console.error('Anthropic API error:', err);
    res.status(500).json({ error: 'Failed to reach Anthropic API' });
  }
});

// ── Gemini: Analyze space photo for anchor points ──
app.post('/api/analyze-space', async (req, res) => {
  const { image_base64, media_type = 'image/jpeg' } = req.body || {};
  if (!image_base64) {
    return res.status(400).json({ error: 'image_base64 required' });
  }

  try {
    const anchors = await analyzeSpace(image_base64, media_type);
    res.json({ anchors });
  } catch (err) {
    console.error('[analyze-space] failed:', err.message);
    res.status(500).json({ error: 'Space analysis failed', detail: err.message, anchors: [] });
  }
});

// ── Gemini: Extract items from inspiration images ──
app.post('/api/extract-items', async (req, res) => {
  const { images, space_anchors = [] } = req.body || {};
  if (!images || !Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'images array required' });
  }

  try {
    const items = await extractItems(images, space_anchors);
    res.json({ items });
  } catch (err) {
    console.error('[extract-items] failed:', err.message);
    res.status(500).json({ error: 'Item extraction failed', detail: err.message, items: [] });
  }
});

// ── Serper: Search products ──
app.post('/api/search-products', async (req, res) => {
  const { query, max_results = 5 } = req.body || {};
  if (!query) return res.status(400).json({ error: 'query required' });

  try {
    const products = await searchProducts(query, max_results);
    res.json({ query, products });
  } catch (err) {
    console.error('[products] search failed:', err.message);
    res.status(500).json({ error: 'Product search failed', detail: err.message, products: [] });
  }
});

// ── Serper: Search kits/bundles ──
app.post('/api/search-kits', async (req, res) => {
  const { query, max_results = 3 } = req.body || {};
  if (!query) return res.status(400).json({ error: 'query required' });

  try {
    const kits = await searchKits(query, max_results);
    res.json({ query, kits });
  } catch (err) {
    console.error('[kits] search failed:', err.message);
    res.status(500).json({ error: 'Kit search failed', detail: err.message, kits: [] });
  }
});

// ── UCP Checkout: Build checkout plan ──
app.post('/api/checkout/plan', (req, res) => {
  const { items } = req.body || {};
  if (!items || !Array.isArray(items)) {
    return res.status(400).json({ error: 'items array required' });
  }
  const plan = buildCheckoutPlan(items);
  res.json(plan);
});

// ── UCP Checkout: Create session ──
app.post('/api/checkout/create', async (req, res) => {
  const { retailerKey, items, buyerInfo } = req.body || {};
  if (!retailerKey || !items) {
    return res.status(400).json({ error: 'retailerKey and items required' });
  }
  const result = await createUCPCheckout(retailerKey, items, buyerInfo);
  res.json(result);
});

// ── UCP Checkout: Complete session ──
app.post('/api/checkout/complete', async (req, res) => {
  const { retailerKey, sessionId, paymentToken } = req.body || {};
  if (!retailerKey || !sessionId || !paymentToken) {
    return res.status(400).json({ error: 'retailerKey, sessionId, and paymentToken required' });
  }
  const result = await completeUCPCheckout(retailerKey, sessionId, paymentToken);
  res.json(result);
});

// ═══════════════════════════════════════════════════════════════════
//  Generative theme + shopper agents
// ═══════════════════════════════════════════════════════════════════

const FACETS = ['backdrop', 'table', 'accent'];

// Call Anthropic Messages API with a forced single-tool call; return the tool input object.
async function callAgentTool({ system, tool, messages, max_tokens = 2048, model = AGENT_MODEL }) {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens,
      system,
      tools: [tool],
      tool_choice: { type: 'tool', name: tool.name },
      messages,
    }),
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data?.error?.message || `Anthropic error ${response.status}`);
  }
  const block = (data.content || []).find((b) => b.type === 'tool_use');
  if (!block) throw new Error('No tool_use in agent response');
  return block.input;
}

const THEME_AGENT_SYSTEM = [
  'You are an expert party theme designer. Given a party plan and the chosen theme, define ONE cohesive theme.',
  'Return: name, description (1-2 sentences), palette (3-5 hex colors), and a style_anchor — one paragraph fixing the shared palette, motifs, materials, lighting and mood that ALL images must obey (this keeps the three facets looking like one theme).',
  'Then write ONE image prompt per facet — backdrop (wall/entrance), table (table setting), accent (props/vignettes/favors) — 3 prompts total. Each prompt is the style_anchor applied to that facet.',
  'Each prompt MUST be composed so a shopper could recreate the look:',
  '- Feature 3-5 clear, distinct HERO pieces (statement decor: balloon garland, backdrop banner, centerpiece, themed tableware, cake stand). Name them so the image is built around them.',
  '- Photorealistic, bright, evenly lit, clean/uncluttered composition; hero pieces fully visible and separated (not overlapping or cropped).',
  '- AVOID: busy collages, extreme macro/close-ups with ambiguous scale, abstract art, heavy occlusion, dark/low-contrast scenes, text/logos/watermarks, and people.',
  'Also return hero_items (names) per facet as a hint. Do NOT price or finalize products — items are detected from the generated images later.',
].join('\n');

const THEME_TOOL = {
  name: 'propose_theme',
  description: 'Return one cohesive party theme with a shared style anchor and one image prompt per facet.',
  input_schema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      palette: { type: 'array', items: { type: 'string' }, description: '3-5 hex colors' },
      style_anchor: { type: 'string', description: 'Shared palette/motifs/materials/lighting/mood paragraph all images obey' },
      facets: {
        type: 'array',
        description: 'Exactly 3 facets: backdrop, table, accent',
        items: {
          type: 'object',
          properties: {
            facet: { type: 'string', enum: FACETS },
            prompt: { type: 'string', description: 'Image prompt for this facet (style_anchor applied)' },
            hero_items: { type: 'array', items: { type: 'string' }, description: '3-5 hero piece names' },
          },
          required: ['facet', 'prompt'],
        },
      },
    },
    required: ['name', 'palette', 'style_anchor', 'facets'],
  },
};

function themePreferenceOf(plan, theme_preference) {
  if (theme_preference) return theme_preference;
  if (plan && plan.themePreference) return plan.themePreference;
  const t = plan && plan.theme;
  if (!t) return '';
  return typeof t === 'string' ? t : (t.name || '');
}

// ── Theme Creation Agent (cache-first) ──
app.post('/api/create-theme', async (req, res) => {
  // fresh: true → skip the library (used by "Try a different look", which
  // would otherwise get the identical cached theme back).
  const { plan = {}, theme_preference, fresh = false } = req.body || {};
  const eventType = plan.eventType || '';
  const pref = themePreferenceOf(plan, theme_preference);
  const key = themeStore.keyFor(eventType, pref);

  try {
    // Cache lookup first
    const cached = fresh ? null : themeStore.findCachedTheme(eventType, pref);
    if (cached) {
      const facets = FACETS.map((facet) => ({
        facet,
        options: (cached.facets[facet] || []).map((id) => ({
          id,
          url: cached.images[id] && cached.images[id].url,
          hasItems: !!(cached.images[id] && cached.images[id].items),
        })).filter((o) => o.url),
      }));
      return res.json({
        cached: true,
        key,
        theme: { name: cached.name, description: cached.description, palette: cached.palette, style_anchor: cached.style_anchor },
        facets,
      });
    }

    // Miss → generate via the Theme Creation Agent
    if (!ANTHROPIC_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
    const userMsg = `Party plan:\n${JSON.stringify({ eventType, budget: plan.budget, guestCount: plan.guestCount, setting: plan.setting }, null, 2)}\nChosen theme / vibe: ${pref || '(none given — choose a fitting one)'}`;
    const theme = await callAgentTool({
      system: THEME_AGENT_SYSTEM,
      tool: THEME_TOOL,
      messages: [{ role: 'user', content: userMsg }],
    });
    res.json({ cached: false, key, theme, facets: theme.facets });
  } catch (err) {
    console.error('[create-theme] failed:', err.message);
    res.status(500).json({ error: 'Theme creation failed', detail: err.message });
  }
});

// ── Image generation proxy (key stays server-side) ──
app.post('/api/generate-image', async (req, res) => {
  const { prompt, count = 1 } = req.body || {};
  if (!prompt) return res.status(400).json({ error: 'prompt required' });
  try {
    const images = await generateImages(prompt, count);
    res.json({ images });
  } catch (err) {
    console.error('[generate-image] failed:', err.message);
    res.status(500).json({ error: 'Image generation failed', detail: err.message, images: [] });
  }
});

// ── Save / accrete a generated theme into the library ──
app.post('/api/save-theme', async (req, res) => {
  const { key, theme = {}, images, itemsByImageId } = req.body || {};
  if (!key) return res.status(400).json({ error: 'key required' });
  try {
    let result = { id: null, images: [] };
    if (Array.isArray(images) && images.length > 0) {
      result = themeStore.saveGeneratedTheme({ key, theme, images });
    }
    if (itemsByImageId && Object.keys(itemsByImageId).length > 0) {
      themeStore.attachItems(key, itemsByImageId);
    }
    res.json(result);
  } catch (err) {
    console.error('[save-theme] failed:', err.message);
    res.status(500).json({ error: 'Save theme failed', detail: err.message });
  }
});

const SHOPPER_SYSTEM = [
  'You are a personal party shopper. For each requested item you get candidate product listings (indexed) and the party plan (guest count, setting, and a budget FOR REFERENCE ONLY).',
  'For each item, choose the single best candidate by index — balance relevance, price, and rating; prefer all-in-one kits/sets.',
  'Compute a starting quantity from the guest count and the pack size implied by the product (e.g. a plate pack serving 16 with 40 guests → quantity 3; favors × guests; garland kits by span). If unsure, quantity 1.',
  'Do NOT restrict choices to fit the budget — always pick the genuinely best item even if the total runs over; the app shows a budget tracker and the user adjusts quantities themselves.',
  'Give each pick a one-line reason. If an item has no good candidate, set candidate_index to -1 and explain in reason.',
  'Also return a neutral budget_note describing how the subtotal compares to the budget (over/under and by how much).',
].join('\n');

const CART_TOOL = {
  name: 'build_cart',
  description: 'Choose the best candidate product per item and a starting quantity.',
  input_schema: {
    type: 'object',
    properties: {
      picks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            item_name: { type: 'string' },
            candidate_index: { type: 'integer', description: 'Index into that item\'s candidates; -1 if none suitable' },
            quantity: { type: 'integer' },
            pack_size: { type: ['integer', 'null'], description: 'How many the product serves/contains, if known' },
            reason: { type: 'string' },
          },
          required: ['item_name', 'candidate_index', 'quantity', 'reason'],
        },
      },
      budget_note: { type: 'string' },
    },
    required: ['picks'],
  },
};

// ── Shopper Agent: Serper candidates + one batched curation call ──
// Used by /api/shop (pieces spotted in AI images).
async function shopItems(items, plan = {}) {
  // 1) gather candidates per item (parallel)
  const withCandidates = await Promise.all(items.map(async (item) => {
    const q = item.search_query || item.item_name;
    let candidates = await searchProducts(q, 5);
    if (candidates.length === 0) candidates = await searchKits(q, 3);
    return { item, candidates: candidates.slice(0, 5) };
  }));

  // 2) batched curation
  const payload = withCandidates.map(({ item, candidates }, i) => ({
    index: i,
    item_name: item.item_name,
    bucket: item.bucket,
    candidates: candidates.map((c, ci) => ({
      candidate_index: ci,
      title: c.name, price: c.price, retailer: c.retailer, rating: c.rating, has_image: !!c.image,
    })),
  }));
  const userMsg = `Party plan: ${JSON.stringify({ budget: plan.budget, guestCount: plan.guestCount, setting: plan.setting })}\n\nItems and their candidate products:\n${JSON.stringify(payload, null, 2)}`;
  const result = await callAgentTool({
    system: SHOPPER_SYSTEM,
    tool: CART_TOOL,
    messages: [{ role: 'user', content: userMsg }],
    max_tokens: 3072,
  });

  // 3) resolve picks back to real candidate products
  const picks = [];
  let subtotal = 0;
  for (const pick of (result.picks || [])) {
    const entry = withCandidates.find((w) => w.item.item_name === pick.item_name)
      || withCandidates[picks.length];
    if (!entry) continue;
    const ci = pick.candidate_index;
    const cand = (ci != null && ci >= 0) ? entry.candidates[ci] : null;
    const quantity = Math.max(1, pick.quantity || 1);
    const price = cand ? cand.price : (entry.item.estimated_price || 0);
    const line_total = +(price * quantity).toFixed(2);
    if (cand) subtotal += line_total;
    picks.push({
      item_name: entry.item.item_name,
      bucket: entry.item.bucket,
      product: cand ? { title: cand.name, retailer: cand.retailer, link: cand.url, price: cand.price, thumbnail: cand.image } : null,
      pack_size: pick.pack_size || null,
      quantity,
      line_total,
      reason: pick.reason || '',
    });
  }
  return { picks, subtotal: +subtotal.toFixed(2), budget_note: result.budget_note || '' };
}

app.post('/api/shop', async (req, res) => {
  const { items = [], plan = {} } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'items array required' });
  }
  if (!ANTHROPIC_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
  try {
    const { picks, subtotal, budget_note } = await shopItems(items, plan);
    res.json({ picks, subtotal, budget: plan.budget || null, budget_note });
  } catch (err) {
    console.error('[shop] failed:', err.message);
    res.status(500).json({ error: 'Shopping failed', detail: err.message, picks: [] });
  }
});

// ── Mood Board: plan pieces → real products (no AI images) ──
// The board is made of real retailer listings, so every picture is buyable
// and shows its store and price. Claude curates for cohesion; it never
// invents a product.
const BOARD_PLANNER_SYSTEM = [
  'You are the creative director for Utsav, an app that helps families throw beautiful parties at home with store-bought supplies.',
  'Plan ONE cohesive, shoppable mood board for the party below. It will be built only from real product listings found by search, so you choose WHAT to look for, not what it looks like.',
  '',
  'RETURN',
  '- name: a short, warm theme name (2-5 words). description: 1-2 sentences.',
  '- palette: 3-5 hex colors, 1-2 main colors plus neutrals; no neon.',
  '- signature_motif: one motif (e.g. "cherries", "bunnies", "daisies") or "none".',
  '- pieces: 8-10 things to buy.',
  '',
  'PIECES',
  '- 2-3 pieces with shot "setup": products sellers photograph as a styled party scene, such as a balloon garland arch kit, a backdrop banner or backdrop with stand, or a table decoration set. These are the big inspiration shots.',
  '- 5-7 pieces with shot "detail": close-up items such as paper plates, napkins, cups, cake topper, centerpiece or bud vases, favor bags, straws or a small sign.',
  '- Cover the wall or entrance, the table and the small accents; do not repeat the same kind of item.',
  '- search_query: 3-6 plain shopping words a Target/Walmart/Amazon search would match: the main color plus the item (e.g. "sage green balloon garland kit", "pink gingham paper napkins"). Do not stack several colors or niche adjectives; overly specific queries find nothing.',
  '- The motif appears on at most 3 pieces; the rest are solid or simple patterns in the palette, so the board feels styled, not themed-to-death.',
  '- Never include food.',
  '',
  'PERSONALIZED PIECES',
  '- Personalized items (a name or age banner, a "Happy 4th Birthday" sign, a custom cake topper) are often the centerpiece of a kid\'s party.',
  '- When the plan gives a name or an age, include 1-2 personalized pieces, usually the banner or sign and/or the cake topper. Set personalized true and include "personalized" plus the palette colors in their search_query (e.g. "personalized sage green happy birthday banner"). Do not put the actual name in the search_query.',
  '- Without a name or age, include at most 1 personalized piece, and only if it clearly fits.',
  '',
  'LICENSED THEMES',
  '- If the theme names a character or franchise (e.g. Paw Patrol, Bluey, Frozen, Spider-Man), build it with OFFICIAL licensed party supplies, which big stores sell: keep the franchise name in the theme name (e.g. "Paw Patrol Pup Party"), use it as the signature_motif, and use the franchise colors for the palette.',
  '- For licensed themes, 4-6 pieces carry the franchise (plates, napkins, banner or backdrop, foil balloons, favor bags, cake topper); set licensed true on them and put the franchise name in their search_query. The other pieces are solid-color basics in the franchise colors, licensed false. The at-most-3 motif rule does not apply to licensed themes.',
  '- Never add a character or brand the user did not ask for.',
  '- Scale to the plan: under $150 budget = 8 simple pieces; larger budgets can include richer setup pieces.',
  '- pack_size: for items used per guest (plates, cups, napkins, favor bags), the typical pack size (e.g. 16 or 24); omit for one-per-party items.',
  '- quantity: packs to buy for the guest count, assuming typical pack sizes (plates/cups/napkins come in 16-24; favor bags in 12-24). Kits, backdrops, toppers and signs: 1. If unsure, 1.',
  '- bucket: one of tabletop, wall_backdrop, accent_decor, activity_favors.',
].join('\n');

const BOARD_TOOL = {
  name: 'plan_board',
  description: 'Plan a cohesive shoppable mood board: theme, palette and 8-10 pieces to search for.',
  input_schema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      palette: { type: 'array', items: { type: 'string' } },
      signature_motif: { type: 'string' },
      pieces: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            item_name: { type: 'string', description: 'Plain name, e.g. "balloon garland arch kit"' },
            bucket: { type: 'string', enum: ['tabletop', 'wall_backdrop', 'accent_decor', 'activity_favors'] },
            shot: { type: 'string', enum: ['setup', 'detail'] },
            search_query: { type: 'string' },
            quantity: { type: 'integer', minimum: 1 },
            licensed: { type: 'boolean', description: 'true when this piece carries the licensed character/franchise the user asked for' },
            personalized: { type: 'boolean', description: 'true for a piece made with the name/age (banner, sign, cake topper)' },
            pack_size: { type: 'integer', minimum: 1, description: 'Per-guest items only: typical pack size' },
          },
          required: ['item_name', 'bucket', 'shot', 'search_query'],
        },
      },
    },
    required: ['name', 'palette', 'pieces'],
  },
};


// The top search result that has a photo — a tile without an image can't
// be on the board. Search order is already relevance order.
// Personalized listings ("Happy Birthday Sheppard") are welcome: they are
// often the centerpiece. We tag them so the app can treat them differently.
const PERSONALIZED = /\b(custom(i[sz]ed|izable)?|personali[sz]ed|personali[sz]able|your (name|text|photo)|any (name|age)|monogram(med)?|name banner|made to order)\b/i;

// Licensed pieces only from big stores that sell official merchandise;
// marketplace sellers are where knock-offs live.
const LICENSED_STORES = new Set(['Target', 'Walmart', 'Amazon']);

// `used` holds listings already on this board, so one product never fills
// two tiles (a garland kit often matches "garland" and "backdrop" searches).
const listingKey = (c) => (c.url || '').split('?')[0] || String(c.name).toLowerCase().slice(0, 60);

const titleKey = (c) => String(c.name).toLowerCase().slice(0, 60);
const isUsed = (c, used) => used.has(listingKey(c)) || used.has(titleKey(c));
const claim = (c, used) => { used.add(listingKey(c)); used.add(titleKey(c)); return c; };

// Candidates that could go on the board: a photo, a price, the right store
// for licensed pieces, and not already on this board.
function eligible(candidates, piece = {}, used = new Set()) {
  return candidates.filter((c) => c.image && c.price > 0
    && (!piece.licensed || LICENSED_STORES.has(c.retailer))
    && !isUsed(c, used));
}

function boardCandidate(candidates, piece = {}, used = new Set()) {
  const c = eligible(candidates, piece, used)[0] || null;
  return c ? claim(c, used) : null;
}

// ══════════════════════════════════════
//  FIT CHECK — does this listing belong on this board?
// ══════════════════════════════════════
//
// Search ranks by relevance to the words, not to the party. A fast model
// looks at the top few listings for each piece and picks the first that fits
// the occasion and the look; for the big "setup" pieces it also looks at the
// photos (a balloon arch photographed at someone's baby shower, with their
// name on the sign, does not belong on a retirement board).
// Returns an index into `cands`, -1 if none fit, or null if the check could
// not run (callers then fall back to search order).

const FIT_MODEL = process.env.FIT_MODEL || 'claude-haiku-4-5';
const fitEnabled = () => process.env.FIT_CHECK !== 'off';
let fitModel = FIT_MODEL;

const FIT_SYSTEM = [
  'You check store listings for a party mood board. Pick the FIRST listing that fits; return -1 if none do.',
  'A listing does NOT fit when:',
  '- it is made for a different occasion than this party (e.g. baby shower, gender reveal, bridal, Christmas, Halloween, a different age number) — generic listings that name many occasions are fine;',
  '- its photo shows a name, date or message for a different person or occasion (except personalized items, whose sample name will be replaced);',
  '- its main colors clearly clash with the look (e.g. rainbow or red items on an emerald-and-gold board);',
  '- it shows a licensed character or brand the party did not ask for.',
  'Be practical: close colors are fine; do not reject for small details.',
].join('\n');

const FIT_TOOL = {
  name: 'choose_listing',
  description: 'Choose the first listing that fits the board, or -1 if none fit.',
  input_schema: {
    type: 'object',
    properties: { index: { type: 'integer' }, reason: { type: 'string' } },
    required: ['index'],
  },
};

async function fitCheck(piece, cands, ctx = {}) {
  if (!fitEnabled() || !cands.length || !ANTHROPIC_KEY) return null;
  const withPhotos = piece.shot === 'setup';
  const list = cands.map((c, i) => `${i}. ${c.name} — ${c.retailer}, $${c.price}`).join('\n');
  const text = `Party: ${ctx.occasion || 'a party'}${ctx.honoree ? ` for ${ctx.honoree}` : ''}${ctx.age ? `, turning ${ctx.age}` : ''}\n` +
    `Look: ${ctx.look || '(not named)'}${ctx.description ? ` — ${ctx.description}` : ''}\n` +
    `Palette: ${(ctx.palette || []).join(', ') || '(any)'}${ctx.licensed ? `\nThe user asked for: ${ctx.licensed} (characters or brands from it are welcome)` : ''}\n` +
    `Piece: ${piece.item_name}${piece.personalized ? ' (personalized)' : ''}\n\nListings:\n${list}` +
    (withPhotos ? '\n\nThe photos below are listings 0, 1, 2… in order.' : '');
  const ask = async (photos) => {
    const content = photos
      ? [{ type: 'text', text }, ...cands.map((c) => ({ type: 'image', source: { type: 'url', url: c.image } }))]
      : text;
    const out = await callAgentTool({ system: FIT_SYSTEM, tool: FIT_TOOL, messages: [{ role: 'user', content }], max_tokens: 200, model: fitModel });
    const i = parseInt(out.index, 10);
    return Number.isInteger(i) && i >= -1 && i < cands.length ? i : null;
  };
  try {
    return await ask(withPhotos);
  } catch (err) {
    if (/model/i.test(err.message) && fitModel !== AGENT_MODEL) { // fast model unavailable: use the main one from now on
      console.error('[fit] falling back to', AGENT_MODEL, '-', err.message);
      fitModel = AGENT_MODEL;
    }
    try { return await ask(false); } catch (e2) { console.error('[fit] check failed:', e2.message); return null; }
  }
}

// Pick from one search's results: the fit check's choice, else search order.
async function chooseFrom(results, piece, used, ctx) {
  const cands = eligible(results, piece, used).slice(0, withPhotoLimit(piece));
  if (!cands.length) return { c: null, rejected: false };
  const i = await fitCheck(piece, cands, ctx);
  if (i === -1) return { c: null, rejected: true };
  const order = i == null ? cands : [cands[i], ...cands.filter((_, k) => k !== i)];
  const c = order.find((x) => !isUsed(x, used)); // another piece may have claimed it meanwhile
  return { c: c ? claim(c, used) : null, rejected: false };
}
const withPhotoLimit = (piece) => (piece.shot === 'setup' ? 3 : 4);

// Planner queries can be too specific ("sage green and cream golf ball
// confetti table scatter") and find nothing at our stores. On a miss, retry
// with fewer words: without color words, then just the item name.
const COLOR_WORDS = /\b(and|pastel|metallic|matte|light|dark|deep|soft|muted|dusty|sage|cream|ivory|ecru|beige|tan|sand|champagne|gold|golden|silver|rose|blush|pink|red|coral|peach|orange|terracotta|rust|yellow|mustard|butter|green|emerald|forest|olive|mint|teal|turquoise|blue|navy|powder|baby|lavender|lilac|purple|plum|burgundy|maroon|brown|black|white|gray|grey|neutral|neutrals)\b/gi;

function queryLadder(piece) {
  const first = String(piece.search_query || piece.item_name || '').trim();
  const plain = first.replace(COLOR_WORDS, ' ').replace(/\s+/g, ' ').trim();
  const name = String(piece.item_name || '').trim();
  return [...new Set([first, plain, name].filter((q) => q && q.split(' ').length >= 1))];
}

async function findBoardProduct(piece, used, misses, ctx = {}) {
  const tried = [];
  let rejected = 0;
  for (const q of queryLadder(piece)) {
    tried.push(q);
    const r = await chooseFrom(await searchProducts(q, 5), piece, used, ctx);
    if (r.c) return r.c;
    if (r.rejected) rejected++;
  }
  const kit = await chooseFrom(await searchKits(piece.item_name || tried[0], 3), piece, used, ctx);
  if (kit.c) return kit.c;
  if (kit.rejected) rejected++;
  if (misses) misses.push({ item: piece.item_name, tried, rejected_by_fit: rejected });
  return null;
}

// Streams newline-delimited JSON so the phone can paint as results land:
//   {type:'theme', theme, pieces}  → after the planner (~a few seconds)
//   {type:'pick', index, pick}     → one per piece, as each search returns
//   {type:'image', index, url?, link?} → full-size photo and/or exact product page, when found
//   {type:'done', subtotal, budget, timings}
// Errors before the first line are a normal JSON error response.
// ── Shared: describe the plan for a planner prompt ──
function planLines(plan = {}) {
  return `- Occasion: ${plan.eventType || '(not set)'}\n- Guests: ${plan.guestCount || '(not set)'}\n- Budget: ${plan.budget ? '$' + plan.budget : '(not set)'}\n- Setting: ${plan.setting || '(not set)'}` +
    (plan.honoreeName ? `\n- For: ${String(plan.honoreeName).slice(0, 40)}` : '') +
    (plan.honoreeAge ? `\n- Turning: ${parseInt(plan.honoreeAge, 10) || ''}` : '') +
    (plan.partyDate ? `\n- Party date: ${String(plan.partyDate).slice(0, 10)}` : '');
}

function startNdjson(res) {
  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  return (obj) => res.write(JSON.stringify(obj) + '\n');
}

// What the fit check needs to know about the party and the look.
function fitContext(plan = {}, look = {}) {
  return {
    occasion: plan.eventType || null,
    honoree: plan.honoreeName || null,
    age: plan.honoreeAge || null,
    look: look.name || null,
    description: look.description || null,
    palette: look.palette || [],
    licensed: plan.themePreference || null,
  };
}

const pieceSummary = (p, index) => ({ index, item_name: p.item_name, bucket: p.bucket, shot: p.shot || 'detail' });

function pickFor(piece, c) {
  const quantity = Math.max(1, Math.min(20, parseInt(piece.quantity, 10) || 1));
  const pack = parseInt(piece.pack_size, 10);
  return {
    item_name: piece.item_name,
    bucket: piece.bucket,
    shot: piece.shot || 'detail',
    product: c ? { title: c.name, retailer: c.retailer, link: c.url, price: c.price, thumbnail: c.image } : null,
    personalized: !!(piece.personalized || (c && PERSONALIZED.test(c.name))),
    pack_size: pack > 0 ? pack : null, // per-guest items: quantity = guests / pack_size
    quantity,
    line_total: c ? +(c.price * quantity).toFixed(2) : 0,
    reason: '',
  };
}

// Finds a product for each piece in parallel and streams it as it lands.
// `extra` is merged into every event (e.g. { dir: 1 } for directions).
// `lookup(index)` says whether to look for a sharper photo / exact page.
async function streamPieces(pieces, { send, used, misses, ctx = {}, extra = {}, offset = 0, lookup = () => true, onPick = () => {} }) {
  await Promise.all(pieces.map(async (piece, i) => {
    const index = i + offset;
    let c = null;
    try { c = await findBoardProduct(piece, used, misses, ctx); } catch (err) { console.error('[board] search failed:', err.message); }
    const pick = pickFor(piece, c);
    onPick(pick);
    send({ type: 'pick', ...extra, index, pick });
    if (c && lookup(index, piece)) {
      try {
        const found = await findListing(c.name, c.retailer);
        const ev = { type: 'image', ...extra, index };
        if (found.image && found.image !== c.image) ev.url = found.image;
        if (found.link && isSearchLink(c.url)) ev.link = found.link; // exact product page
        if (ev.url || ev.link) send(ev);
      } catch (err) { console.error('[board] full image failed:', err.message); }
    }
  }));
}

// Streams newline-delimited JSON so the phone can paint as results land:
//   {type:'theme', theme, pieces}  → after the planner (~a few seconds)
//   {type:'pick', index, pick}     → one per piece, as each search returns
//   {type:'image', index, url?, link?} → full-size photo and/or exact product page, when found
//   {type:'done', subtotal, budget, timings}
// Errors before the first line are a normal JSON error response.
//
// With `direction` (one of the 3 looks the user picked) and `seed` (the
// pieces already found for it), the board keeps that look and those pieces
// and the planner only adds what completes it.
app.post('/api/moodboard', async (req, res) => {
  const { plan = {}, theme_preference, direction = null, seed = [] } = req.body || {};
  if (!ANTHROPIC_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
  const pref = themePreferenceOf(plan, theme_preference);
  const seedPicks = (Array.isArray(seed) ? seed : []).filter((p) => p && p.product && p.product.title).slice(0, 4);
  const t0 = Date.now();
  let board;
  try {
    let userMsg = `Party plan:\n${planLines(plan)}\nTheme / vibe: ${pref || '(none given — choose a fitting one)'}`;
    if (direction && direction.name) {
      userMsg += `\n\nThe user chose this look — keep it exactly (same name, palette and motif):\n` +
        `- Name: ${String(direction.name).slice(0, 60)}\n- Description: ${String(direction.description || '').slice(0, 300)}\n` +
        `- Palette: ${(direction.palette || []).slice(0, 5).join(', ')}\n- Motif: ${String(direction.signature_motif || 'none').slice(0, 40)}`;
      if (seedPicks.length) {
        userMsg += `\nAlready on the board (do not repeat these kinds of item): ${seedPicks.map((p) => p.item_name).join('; ')}.` +
          `\nPlan ${Math.max(4, 9 - seedPicks.length)}-${Math.max(5, 10 - seedPicks.length)} MORE pieces that complete the board.`;
      }
    }
    board = await callAgentTool({
      system: BOARD_PLANNER_SYSTEM,
      tool: BOARD_TOOL,
      messages: [{ role: 'user', content: userMsg }],
    });
  } catch (err) {
    console.error('[moodboard] planner failed:', err.message);
    return res.status(500).json({ error: 'Mood board failed', detail: err.message, picks: [] });
  }
  const pieces = (board.pieces || []).slice(0, Math.max(0, 10 - seedPicks.length));
  if (!pieces.length && !seedPicks.length) return res.status(502).json({ error: 'The planner returned no pieces' });
  const tPlan = Date.now() - t0;
  const send = startNdjson(res);

  const theme = direction && direction.name
    ? { name: direction.name, description: direction.description || '', palette: direction.palette || [], signature_motif: direction.signature_motif || '' }
    : { name: board.name, description: board.description || '', palette: board.palette || [], signature_motif: board.signature_motif || '' };
  send({ type: 'theme', theme, pieces: [...seedPicks, ...pieces].map(pieceSummary) });

  // Seed pieces were already found: send them straight back.
  const used = new Set();
  let subtotal = 0;
  seedPicks.forEach((pick, index) => {
    used.add(listingKey({ url: pick.product.link, name: pick.product.title }));
    used.add(String(pick.product.title).toLowerCase().slice(0, 60));
    subtotal += +(pick.product.price * (pick.quantity || 1)).toFixed(2);
    send({ type: 'pick', index, pick });
  });

  let tFirst = seedPicks.length ? 0 : null;
  const misses = [];
  await streamPieces(pieces, {
    send, used, misses, offset: seedPicks.length, ctx: fitContext(plan, theme),
    onPick: (pick) => { subtotal += pick.line_total; if (pick.product && tFirst == null) tFirst = Date.now() - t0; },
  });
  const timings = { plan_ms: tPlan, first_product_ms: tFirst, total_ms: Date.now() - t0, found: pieces.length - misses.length + seedPicks.length, of: pieces.length + seedPicks.length };
  if (misses.length) console.log('[moodboard] no product for', JSON.stringify(misses));
  console.log('[moodboard] timings', JSON.stringify(timings));
  send({ type: 'done', subtotal: +subtotal.toFixed(2), budget: plan.budget || null, timings });
  res.end();
});

// ══════════════════════════════════════
//  DIRECTIONS — 3 looks to choose from
// ══════════════════════════════════════
//
// The user says what they're celebrating in their own words ("golf
// retirement for my dad, 40 people"). Claude pulls out the plan details
// they actually said and proposes 3 genuinely different looks, each with
// 3-4 key pieces. The user picks by looking, not by naming a theme.
//
//   {type:'plan', plan}                       → details found in the text
//   {type:'directions', directions:[{id, name, description, palette, signature_motif, pieces}]}
//   {type:'pick', dir, index, pick}           → one per piece
//   {type:'image', dir, index, url?, link?}   → sharper photo for the big piece
//   {type:'done', timings}

const DIRECTIONS_SYSTEM = [
  'You are the creative director for Utsav, an app that helps families throw beautiful parties at home with store-bought supplies.',
  'The user described their celebration in their own words. Do two things.',
  '',
  '1. plan: fill ONLY the details the user actually said (occasion, who it is for, age, guest count, budget, indoor/outdoor, date, any theme or vibe they named). Leave everything else out. Never guess.',
  '',
  '2. directions: exactly 3 looks the user can choose between by looking at them.',
  '- Build them from what the user said. If they named an interest (dinosaurs, Paw Patrol) or a feel (elegant, soft pastel), all 3 looks are distinct takes on THAT — never ignore it.',
  '- Every look must fit the occasion and who it is for (a retirement is not a kid\'s birthday; a 1-year-old is not a 7-year-old).',
  '- SEASON: kids\' birthdays (ages 2-12) follow what the kid is into, not the season. For 1st birthdays and grown-up parties, 2 looks draw their colors and materials from the season of the party date (or the coming weeks if no date) and 1 stays season-neutral. Season shapes colors and materials only — no snowflakes or pumpkins unless asked.',
  '',
  'NAMES — the name sets the tone, so put effort in.',
  '- A good name is real wordplay or a phrase people actually say, tied to THIS party (occasion, age, season, name), and its pun names the look (bunny → bunnies, pumpkin → pumpkins).',
  '- The bar, from real parties: "Some BUNNY Turned One", "ONE-derful Trip Around the Sun", "Our Little Pumpkin Is on the Way" (fall baby shower), "A Little Cutie Is on the Way" (summer, clementines), "Three-Rex", "Wild ONE", "Oh Buoy", "Fifty & Fabulous", "Tee\'d Off From Work".',
  '- Never: adjective + color + buzzword ("Cool Blue Adventure", "Rainbow Burst", "Golden Elegance", "Woodland Whimsy"). Banned filler words: adventure, burst, whimsy, whimsical, elegance, dreamy, vibes, oasis, extravaganza, wonderland (unless a real pun like ONEderland), magic, magical.',
  '- Use the person\'s name or age in the name when known ("Three-Rex, Leo Is Three!" or "Leo\'s Three-Rex Party"). Never guess a gender or relationship the user did not state.',
  '- name_options: write 5 candidates first, then set name to the best one by the bar above.',
  '- description: one plain sentence saying what it actually is, in words a parent would text a friend (e.g. "Dinosaurs in green and orange, with a volcano cake topper").',
  '- palette: 3-4 hex colors. signature_motif: one motif or "none".',
  '- pieces: exactly 4 that best show the look at a glance: 1 with shot "setup" (balloon garland arch kit, backdrop, or table set) and 3 with shot "detail" (plates, napkins, cups, cake topper, centerpiece, favors, sign).',
  '- Do not repeat the same item across the three looks.',
  '',
  'PIECE RULES',
  '- search_query: 3-6 plain shopping words: the main color plus the item (e.g. "emerald green paper plates"). No stacked colors or niche adjectives.',
  '- Never include food.',
  '- Licensed characters (Paw Patrol, Bluey…) only if the user asked for them; then use official licensed party supplies, set licensed true and put the franchise name in search_query.',
  '- A personalized piece (name or age banner, sign, cake topper) is welcome when a name or age was given; set personalized true and include "personalized" in search_query, never the actual name.',
  '- pack_size: for items used per guest (plates, cups, napkins, favor bags), the typical pack size (e.g. 16 or 24); omit for one-per-party items.',
  '- bucket: one of tabletop, wall_backdrop, accent_decor, activity_favors.',
].join('\n');

const PIECE_SCHEMA = BOARD_TOOL.input_schema.properties.pieces.items;

const DIRECTIONS_TOOL = {
  name: 'propose_directions',
  description: 'Record the plan details the user stated and propose 3 distinct looks with 4 key pieces each.',
  input_schema: {
    type: 'object',
    properties: {
      plan: {
        type: 'object',
        properties: {
          eventType: { type: 'string', description: 'e.g. "Birthday", "Retirement", "Baby shower"' },
          honoreeName: { type: 'string' },
          honoreeAge: { type: 'integer' },
          guestCount: { type: 'integer' },
          budget: { type: 'number' },
          setting: { type: 'string', enum: ['indoor', 'outdoor', 'both'] },
          partyDate: { type: 'string', description: 'YYYY-MM-DD' },
          themePreference: { type: 'string', description: 'A theme or vibe the user named, verbatim' },
        },
      },
      directions: {
        type: 'array',
        minItems: 3,
        maxItems: 3,
        items: {
          type: 'object',
          properties: {
            name_options: { type: 'array', items: { type: 'string' }, description: '5 candidate names, before choosing' },
            name: { type: 'string', description: 'The best of name_options' },
            description: { type: 'string', description: 'One plain sentence: what it actually is' },
            palette: { type: 'array', items: { type: 'string' } },
            signature_motif: { type: 'string' },
            pieces: { type: 'array', items: PIECE_SCHEMA },
          },
          required: ['name_options', 'name', 'description', 'palette', 'pieces'],
        },
      },
    },
    required: ['plan', 'directions'],
  },
};

// Lazy names slip through sometimes; prefer a candidate without filler words.
const LAZY_NAME = /\b(adventure|burst|whimsy|whimsical|elegance|dreamy|vibes?|oasis|extravaganza|magic|magical)\b/i;
function bestName(d) {
  const options = [d.name, ...(d.name_options || [])].filter((n) => typeof n === 'string' && n.trim());
  return (options.find((n) => !LAZY_NAME.test(n)) || options[0] || 'A fresh look').trim();
}

// Keep only plan fields that look right, so a bad extraction can't break the app.
function cleanPlan(raw = {}) {
  const out = {};
  const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
  const int = (v, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
  const put = (k, v) => { if (v != null) out[k] = v; };
  put('eventType', str(raw.eventType, 40));
  put('honoreeName', str(raw.honoreeName, 40));
  put('honoreeAge', int(raw.honoreeAge, 0, 120));
  put('guestCount', int(raw.guestCount, 1, 1000));
  put('budget', int(raw.budget, 10, 100000));
  if (['indoor', 'outdoor', 'both'].includes(raw.setting)) out.setting = raw.setting;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(raw.partyDate || ''))) out.partyDate = raw.partyDate;
  put('themePreference', str(raw.themePreference, 80));
  return out;
}

app.post('/api/directions', async (req, res) => {
  const { text = '', plan: known = {} } = req.body || {};
  if (!ANTHROPIC_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
  const words = String(text).trim().slice(0, 500);
  if (!words) return res.status(400).json({ error: 'Tell us what you are celebrating' });
  const t0 = Date.now();
  let out;
  try {
    const knownLines = Object.keys(cleanPlan(known)).length ? `\n\nAlready known about this party:\n${planLines(known)}` : '';
    out = await callAgentTool({
      system: DIRECTIONS_SYSTEM,
      tool: DIRECTIONS_TOOL,
      messages: [{ role: 'user', content: `What we're celebrating: ${words}${knownLines}\n\nToday is ${new Date().toISOString().slice(0, 10)}.` }],
      max_tokens: 3000,
    });
  } catch (err) {
    console.error('[directions] planner failed:', err.message);
    return res.status(500).json({ error: 'Could not come up with looks', detail: err.message });
  }
  const directions = (out.directions || []).slice(0, 3).map((d) => ({
    name: bestName(d).slice(0, 60),
    description: String(d.description || '').slice(0, 300),
    palette: (d.palette || []).slice(0, 4),
    signature_motif: d.signature_motif || 'none',
    pieces: (d.pieces || []).slice(0, 4),
  })).filter((d) => d.pieces.length);
  if (!directions.length) return res.status(502).json({ error: 'No looks came back' });
  const tPlan = Date.now() - t0;
  const send = startNdjson(res);

  send({ type: 'plan', plan: cleanPlan(out.plan) });
  send({
    type: 'directions',
    directions: directions.map((d, id) => ({ id, name: d.name, description: d.description, palette: d.palette, signature_motif: d.signature_motif, pieces: d.pieces.map(pieceSummary) })),
  });

  const used = new Set(); // no listing appears in two looks
  const misses = [];
  let tFirst = null;
  const plan = { ...cleanPlan(known), ...cleanPlan(out.plan) };
  await Promise.all(directions.map((d, dir) => streamPieces(d.pieces, {
    send, used, misses, extra: { dir }, ctx: fitContext(plan, d),
    lookup: (index, piece) => piece.shot === 'setup', // sharp photo for the big tile only
    onPick: (pick) => { if (pick.product && tFirst == null) tFirst = Date.now() - t0; },
  })));
  const total = directions.reduce((n, d) => n + d.pieces.length, 0);
  const timings = { plan_ms: tPlan, first_product_ms: tFirst, total_ms: Date.now() - t0, found: total - misses.length, of: total };
  if (misses.length) console.log('[directions] no product for', JSON.stringify(misses));
  console.log('[directions] timings', JSON.stringify(timings));
  send({ type: 'done', timings });
  res.end();
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Utsav running at http://localhost:${PORT}`);
  });
}

app._board = { bestName, LAZY_NAME, fitCheck, chooseFrom, FIT_SYSTEM, boardCandidate, BOARD_PLANNER_SYSTEM, PERSONALIZED, queryLadder, findBoardProduct, cleanPlan, DIRECTIONS_SYSTEM };
module.exports = app;
