const express = require('express');
const path = require('path');
const { analyzeSpace, extractItems } = require('./mcp-servers/gemini-vision');
const { generateImages } = require('./mcp-servers/gemini-image');
const themeStore = require('./mcp-servers/theme-store');
const { searchProducts, searchKits, findListing, isSearchLink, titleOverlap, lookupAsin, searchAmazonImages, searchWeb } = require('./mcp-servers/serper-search');
const { parsePartialJson } = require('./lib/partial-json');
const { candidates: nameCandidates } = require('./lib/names');
const { characterOf, charactersIn } = require('./lib/characters');
const { matchTheme, rankThemes, MIN_ITEMS, THEMES } = require('./lib/themes');
const inspoLib = require('./lib/inspo');
const { createCatalog, productKey } = require('./lib/catalog');
const { readLink, linksIn } = require('./lib/picks');
const { runSeed, SEED, tagBatch } = require('./lib/seed');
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
      looks: looksModel, // writes the 3 looks
      fitCheck: fitEnabled() ? fitModel : 'off', // checks each pick fits the party
      geminiVision: geminiModelsFor('vision'),
      geminiImage: geminiModelsFor('image'),
    },
    catalog: { store: catalog.kind, review: !!process.env.ADMIN_TOKEN },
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
// Like callAgentTool, but streams: onPartial(input) is called with the
// tool input parsed so far as Claude writes it, then onPartial(input, true)
// once complete. Lets us show a look and start its searches while Claude is
// still writing the rest. Falls back to a plain JSON reply (tests).
async function streamAgentTool({ system, tool, messages, max_tokens = 2048, model = AGENT_MODEL, timeout = CLAUDE_TIMEOUT_MS, onPartial = () => {} }) {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(timeout),
    headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens, system, tools: [tool], tool_choice: { type: 'tool', name: tool.name }, messages, stream: true }),
  });
  const type = response.headers.get('content-type') || '';
  if (!type.includes('event-stream')) {
    const data = await response.json();
    if (!response.ok) throw new Error(data?.error?.message || `Anthropic error ${response.status}`);
    const block = (data.content || []).find((b) => b.type === 'tool_use');
    if (!block) throw new Error('No tool_use in agent response');
    onPartial(block.input, true);
    return block.input;
  }
  if (!response.ok) throw new Error(`Anthropic error ${response.status}`);
  const decoder = new TextDecoder();
  let buf = '';
  let json = '';
  let lastSeen = '';
  for await (const chunk of response.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    let grew = false;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      let ev;
      try { ev = JSON.parse(line.slice(5)); } catch { continue; }
      if (ev.type === 'error') throw new Error(ev.error?.message || 'Anthropic stream error');
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'input_json_delta') { json += ev.delta.partial_json || ''; grew = true; }
    }
    if (grew && json.length - lastSeen.length > 0) {
      lastSeen = json;
      const partial = parsePartialJson(json);
      if (partial) onPartial(partial, false);
    }
  }
  let input;
  try { input = JSON.parse(json || '{}'); } catch { input = parsePartialJson(json) || {}; }
  onPartial(input, true);
  return input;
}

const CLAUDE_TIMEOUT_MS = Number(process.env.CLAUDE_TIMEOUT_MS) || 25000;

async function callAgentTool({ system, tool, messages, max_tokens = 2048, model = AGENT_MODEL, timeout = CLAUDE_TIMEOUT_MS }) {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    signal: AbortSignal.timeout(timeout),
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
  '- Cover the zones of a party: statement (balloon arch, backdrop, throne chair, bows, neon sign), dessert table (themed cupcake stand, cake topper, cake stand, cupcake toppers or wrappers, dessert plates, treat jars), tabletop, accents (garland, sign, florals, candles), guest of honor (sash, crown, high chair banner) and favors. Do not repeat the same kind of item.',
  '- search_query: 3-6 plain shopping words stores match: the theme word + the item, plus the occasion or ONE plain color if it helps (e.g. "cherry cupcake stand", "red gingham napkins", "cherry baby shower banner"). Never niche colors (burgundy, dusty rose, sage, champagne): say red, pink, green, gold. Overly specific queries find nothing.',
  '- The motif appears on at most 3 pieces; the rest are solid or simple patterns in the palette, so the board feels styled, not themed-to-death.',
  '- No food listings, but dessert-table pieces are welcome: they bring the desserts into the look.',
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
            zone: { type: 'string', enum: ['statement', 'dessert', 'tabletop', 'accent', 'honoree', 'favors'], description: 'Where it goes at the party' },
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

// Any real listing at an approved store is fine, characters and logos
// included: policing trademarks is the store's job (Denil's rule).

// `used` holds listings already on this board, so one product never fills
// two tiles (a garland kit often matches "garland" and "backdrop" searches).
const listingKey = (c) => (c.url || '').split('?')[0] || String(c.name).toLowerCase().slice(0, 60);

const titleKey = (c) => String(c.name).toLowerCase().slice(0, 60);
const isUsed = (c, used) => used.has(listingKey(c)) || used.has(titleKey(c));
const claim = (c, used) => { used.add(listingKey(c)); used.add(titleKey(c)); return c; };

// Candidates that could go on the board: a photo, a price, and not
// already on this board.
function eligible(candidates, piece = {}, used = new Set()) {
  return candidates.filter((c) => c.image && c.price > 0 && !isUsed(c, used));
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
  '- its photo or title shows a message, age or occasion that does not match this party (e.g. "Emily is 5" or "Happy 5th Birthday" on a baby shower). For personalized items the sample NAME will be replaced, but its age and occasion must still match;',
  '- its main colors clearly clash with the look (e.g. rainbow or red items on an emerald-and-gold board);',
  '- it shows a licensed character or brand the party did not ask for.',
  'Be practical: close colors are fine; do not reject for small details.',
  'If several fit, prefer one whose photo shows the item styled at a party (in use, with desserts or decor) over a plain product shot.',
].join('\n');
const FIT_LOOSE = '\nLAST TRY: be generous on colors and style — only reject a wrong occasion, age or message, or an unasked-for character.';
const FIT_TIMEOUT_MS = Number(process.env.FIT_TIMEOUT_MS) || 8000;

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
    const out = await callAgentTool({ system: FIT_SYSTEM + (ctx.loose ? FIT_LOOSE : ''), tool: FIT_TOOL, messages: [{ role: 'user', content }], max_tokens: 200, model: fitModel, timeout: FIT_TIMEOUT_MS });
    const i = parseInt(out.index, 10);
    return Number.isInteger(i) && i >= -1 && i < cands.length ? i : null;
  };
  try {
    return await ask(withPhotos);
  } catch (err) {
    if (err.name === 'TimeoutError') { console.error('[fit] timed out; keeping search order'); return null; }
    if (/model/i.test(err.message) && fitModel !== AGENT_MODEL) { // fast model unavailable: use the main one from now on
      console.error('[fit] falling back to', AGENT_MODEL, '-', err.message);
      fitModel = AGENT_MODEL;
    }
    try { return await ask(false); } catch (e2) { console.error('[fit] check failed:', e2.message); return null; }
  }
}

// Plain basics (white plates, gold cups) rarely go wrong, so they skip the
// check; the big photo and anything themed, licensed or personalized don't.
function needsFitCheck(piece = {}, ctx = {}) {
  if (piece.shot === 'setup' || piece.licensed || piece.personalized || ctx.loose) return true;
  const words = String(ctx.theme || '').toLowerCase().split(/\s+/).filter((w) => w.length > 3);
  const q = `${piece.search_query || ''} ${piece.item_name || ''}`.toLowerCase();
  return words.some((w) => q.includes(w.replace(/(ies|es|s)$/, '')));
}

// Pick from one search's results: the fit check's choice, else search order.
async function chooseFrom(results, piece, used, ctx) {
  const cands = eligible(results, piece, used).slice(0, withPhotoLimit(piece));
  if (!cands.length) return { c: null, rejected: false };
  const i = needsFitCheck(piece, ctx) ? await fitCheck(piece, cands, ctx) : null;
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

// The theme word and occasion find what stores actually sell ("cherry baby
// shower cupcake stand"); niche colors often find nothing. On a miss: the
// theme + occasion + item, then just the item; the last tries are judged
// loosely so a near-fit beats an empty slot.
const OCCASION_WORD = (o) => {
  const t = String(o || '').toLowerCase();
  if (/birthday/.test(t)) return /\b(1st|first)\b/.test(t) ? 'first birthday' : 'birthday';
  return t.replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' ');
};

function queryLadder(piece, ctx = {}) {
  const first = String(piece.search_query || piece.item_name || '').trim();
  const name = String(piece.item_name || '').trim();
  const theme = String(ctx.theme || '').replace(/["']/g, '').trim();
  const occasion = OCCASION_WORD(ctx.occasion);
  const has = (q, w) => !w || q.toLowerCase().includes(w.toLowerCase());
  const themed = [has(name, theme) ? '' : theme, has(name, occasion) ? '' : occasion, name].filter(Boolean).join(' ');
  const plain = first.replace(COLOR_WORDS, ' ').replace(/\s+/g, ' ').trim();
  const rungs = [first, theme ? themed : plain, name];
  return [...new Set(rungs.filter(Boolean))];
}

async function findBoardProduct(piece, used, misses, ctx = {}) {
  const tried = [];
  let rejected = 0;
  const ladder = queryLadder(piece, ctx);
  for (const [k, q] of ladder.entries()) {
    tried.push(q);
    const loose = k > 0 && k === ladder.length - 1;
    const r = await chooseFrom(await searchProducts(q, 5), piece, used, loose ? { ...ctx, loose } : ctx);
    if (r.c) return r.c;
    if (r.rejected) rejected++;
  }
  const kit = await chooseFrom(await searchKits(ladder[1] || tried[0], 3), piece, used, { ...ctx, loose: true });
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

// A motif becomes a search word: "comic burst / superhero shield" → "comic burst".
function cleanMotif(m) {
  const first = String(m || '').split(/\s*(?:\/|,|;|\+|&|\band\b|\bor\b|\bwith\b)\s*/i)[0];
  const words = first.replace(/[^a-z0-9' -]/gi, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 2);
  const out = words.join(' ').toLowerCase();
  return out === 'none' ? '' : out;
}

// ---------- catalog first ----------
// A piece is filled from the reviewed catalog when it can be (milliseconds,
// vetted); only a miss goes to live search, and what that finds is saved
// for review so the next person gets it from the catalog.
const ZONE_OF_BUCKET = { wall_backdrop: 'statement', tabletop: 'tabletop', accent_decor: 'accent', activity_favors: 'favors' };
const zoneOf = (piece) => piece.zone || (piece.shot === 'setup' ? 'statement' : ZONE_OF_BUCKET[piece.bucket] || 'accent');

// Palette hex → the plain color words products are tagged with.
const NAMED = { red: [200, 40, 40], pink: [240, 160, 180], orange: [240, 140, 40], yellow: [245, 215, 70], gold: [212, 175, 55], green: [60, 150, 70], 'sage green': [160, 180, 150], teal: [0, 128, 128], blue: [50, 100, 200], navy: [20, 30, 80], purple: [130, 70, 170], lavender: [200, 180, 230], white: [250, 250, 250], cream: [245, 235, 215], beige: [215, 195, 165], brown: [120, 80, 50], black: [20, 20, 20], gray: [150, 150, 150], silver: [192, 192, 192] };
function colorWord(hex) {
  const m = String(hex || '').match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (!m) return null;
  const rgb = m.slice(1).map((h) => parseInt(h, 16));
  let best = null, dist = Infinity;
  for (const [name, c] of Object.entries(NAMED)) {
    const d = c.reduce((n, v, k) => n + (v - rgb.at(k)) ** 2, 0);
    if (d < dist) { dist = d; best = name; }
  }
  return best;
}

const STYLE_OF_ROLE = { classic: ['classic', 'playful'], twist: ['rustic', 'boho', 'elegant'], minimal: ['minimal', 'modern', 'elegant'], all_in: ['playful', 'classic'], bold: ['playful', 'modern'], play: ['playful'] };

async function catalogPick(piece, ctx = {}, usedKeys = new Set(), { basic = false } = {}) {
  try {
    await ready();
    const themes = basic ? [] : [ctx.theme, cleanMotif(ctx.licensed), ctx.stockTheme].filter(Boolean);
    if (!themes.length && !basic) return null; // without a theme the catalog can't tell what fits
    const found = await catalog.find({
      zone: zoneOf(piece), themes, occasion: ctx.occasion, item: piece.item_name,
      colors: (ctx.palette || []).map(colorWord).filter(Boolean), styles: STYLE_OF_ROLE[ctx.role] || [],
      licensed: !!piece.licensed, character: characterOf(ctx.licensed), exclude: usedKeys, limit: 8, basic,
    });
    // pieces look up in parallel: check and claim with no await between
    const p = found.find((x) => !usedKeys.has(x.key));
    if (!p) return null;
    usedKeys.add(p.key);
    return { name: p.title, price: p.price, retailer: p.store, url: p.link, image: p.image, fromCatalog: true, key: p.key };
  } catch (err) {
    console.error('[catalog] lookup failed:', err.message);
    return null;
  }
}

// A live-search find is kept for review: pending, tagged from what we know.
function saveGap(piece, c, ctx = {}) {
  if (!c || c.fromCatalog) return;
  ready().then(() => catalog.upsert([{
    store: c.retailer, title: c.name, price: c.price, link: c.url, image: c.image,
    item_type: piece.item_name, zones: [zoneOf(piece)], themes: [ctx.theme, ...charactersIn(c.name)].filter(Boolean),
    occasions: ctx.occasion ? [ctx.occasion] : ['any'], personalized: !!piece.personalized, licensed: !!piece.licensed || charactersIn(c.name).length > 0,
    status: 'pending', source: 'gap', tagged: false,
  }])).catch((err) => console.error('[catalog] could not save gap find:', err.message));
}

// Catalog first, then live search. A curated theme we've stocked stays in
// the catalog: an empty slot shows the look's colors instead of a guess.
//
// Remix, for a theme we haven't stocked ("farm animals"): plain pieces come
// from vetted basics in the look's colors (red balloons, a gold cake stand);
// only the themed pieces (barn topper, farm banner) are searched live, at
// most LIVE_PER_LOOK a look. Live finds are tagged fresh and wait for review.
const LIVE_PER_LOOK = Number(process.env.LIVE_PER_LOOK) || 3;
async function findForPiece(piece, used, misses, ctx = {}, usedKeys) {
  const hit = await catalogPick(piece, ctx, usedKeys);
  if (hit) { claim(hit, used); return hit; }
  if (process.env.CATALOG_ONLY === '0') return liveFind(piece, used, misses, ctx);
  if (ctx.stockTheme && await isStocked(ctx.stockTheme)) return null;
  // remix
  if (!needsFitCheck(piece, ctx)) {
    const basic = await catalogPick(piece, ctx, usedKeys, { basic: true });
    if (basic) { claim(basic, used); return { ...basic, basic: true }; }
  }
  if (ctx.liveLeft != null) {
    if (ctx.liveLeft <= 0) return null;
    ctx.liveLeft--;
  }
  const c = await liveFind(piece, used, misses, ctx);
  return c ? { ...c, fresh: true } : null;
}
async function liveFind(piece, used, misses, ctx) {
  const c = await findBoardProduct(piece, used, misses, ctx);
  saveGap(piece, c, ctx);
  return c;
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
    theme: cleanMotif(look.signature_motif) || cleanMotif(plan.themePreference) || '',
    stockTheme: (matchTheme(plan.themePreference) || {}).theme || null, // one of our curated themes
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
    product: c ? { title: c.name, retailer: c.retailer, link: c.url, price: c.price, thumbnail: c.image, ...(c.fresh ? { fresh: true } : {}) } : null,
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
  let userMsg = `Party plan:\n${planLines(plan)}\nTheme / vibe: ${pref || '(none given — choose a fitting one)'}`;
  if (direction && direction.name) {
    userMsg += `\n\nThe user chose this look — keep it exactly (same name, palette and motif):\n` +
      `- Name: ${String(direction.name).slice(0, 60)}\n- Description: ${String(direction.description || '').slice(0, 300)}\n` +
      (Array.isArray(direction.seen) && direction.seen.length ? `- Seen in the real party photo it comes from (find very close matches for these first): ${direction.seen.slice(0, 12).map((x) => String(x).slice(0, 60)).join('; ')}\n` : '') +
      `- Palette: ${(direction.palette || []).slice(0, 5).join(', ')}\n- Motif: ${String(direction.signature_motif || 'none').slice(0, 40)}`;
    if (seedPicks.length) {
      userMsg += `\nAlready on the board (do not repeat these kinds of item): ${seedPicks.map((p) => p.item_name).join('; ')}.` +
        `\nPlan ${Math.max(4, 9 - seedPicks.length)}-${Math.max(5, 10 - seedPicks.length)} MORE pieces that complete the board.`;
    }
  }

  // The board shows as soon as there's something to show: right away for a
  // look the user picked (its name and found pieces are known), otherwise
  // once Claude has written the theme. Each piece is searched as soon as
  // Claude has written it.
  let send = null;
  let ended = false;
  const out = (obj) => { if (ended) return; if (!send) send = startNdjson(res); send(obj); };
  const used = new Set();
  const usedKeys = new Set();
  const misses = [];
  let subtotal = 0;
  let tFirst = seedPicks.length ? 0 : null;
  let tTheme = null;
  let theme = null;
  const maxNew = Math.max(0, 10 - seedPicks.length);
  const started = new Set();
  const tasks = [];
  res.on('close', () => { if (!ended) { ended = true; console.log('[moodboard] timings', JSON.stringify({ total_ms: Date.now() - t0, end: 'client left' })); } });

  const sendTheme = (t) => {
    theme = t;
    tTheme = Date.now() - t0;
    out({ type: 'theme', theme, pieces: seedPicks.map(pieceSummary) });
    seedPicks.forEach((pick, index) => { // already found: straight back
      used.add(listingKey({ url: pick.product.link, name: pick.product.title }));
      used.add(String(pick.product.title).toLowerCase().slice(0, 60));
      subtotal += +(pick.product.price * (pick.quantity || 1)).toFixed(2);
      out({ type: 'pick', index, pick });
    });
  };
  if (direction && direction.name) {
    sendTheme({ name: direction.name, description: direction.description || '', palette: direction.palette || [], signature_motif: direction.signature_motif || '' });
  }

  let count = 0;
  const runPiece = async (piece) => {
    const index = seedPicks.length + count++;
    out({ type: 'piece', ...pieceSummary(piece, index) });
    let c = null;
    try { c = await findForPiece(piece, used, misses, fitContext(plan, theme), usedKeys); } catch (err) { console.error('[board] search failed:', err.message); }
    const pick = pickFor(piece, c);
    subtotal += pick.line_total;
    if (pick.product && tFirst == null) tFirst = Date.now() - t0;
    out({ type: 'pick', index, pick });
    if (!c || c.fromCatalog) return;
    try {
      const found = await findListing(c.name, c.retailer);
      const ev = { type: 'image', index };
      if (found.image && found.image !== c.image) ev.url = found.image;
      if (found.link && isSearchLink(c.url)) ev.link = found.link;
      if (ev.url || ev.link) out(ev);
    } catch (err) { console.error('[board] full image failed:', err.message); }
  };

  const onPartial = (board, final) => {
    if (!board) return;
    if (!theme && board.name && (board.pieces !== undefined || final)) {
      sendTheme({ name: board.name, description: board.description || '', palette: board.palette || [], signature_motif: board.signature_motif || '' });
    }
    if (!theme) return;
    const pieces = (board.pieces || []).slice(0, maxNew);
    pieces.forEach((p, j) => {
      const complete = final || j < (board.pieces || []).length - 1;
      if (!complete || started.has(j) || !p || !(p.search_query || p.item_name)) return;
      started.add(j);
      tasks.push(runPiece(p));
    });
  };

  try {
    await streamAgentTool({ system: BOARD_PLANNER_SYSTEM, tool: BOARD_TOOL, messages: [{ role: 'user', content: userMsg }], onPartial, timeout: 40000 });
  } catch (err) {
    console.error('[moodboard] planner failed:', err.message);
    if (!send) return res.status(500).json({ error: 'Mood board failed', detail: err.message, picks: [] });
  }
  if (!send) return res.status(502).json({ error: 'The planner returned no pieces' });
  await Promise.all(tasks);
  const timings = { theme_ms: tTheme, first_product_ms: tFirst, total_ms: Date.now() - t0, found: started.size - misses.length + seedPicks.length, of: started.size + seedPicks.length };
  if (misses.length) console.log('[moodboard] no product for', JSON.stringify(misses));
  console.log('[moodboard] timings', JSON.stringify(timings));
  out({ type: 'done', subtotal: +subtotal.toFixed(2), budget: plan.budget || null, timings });
  ended = true;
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

// Each look has a fixed job, so the three can't come out alike, and each is
// written by its own Claude call, in parallel, so all three arrive at once.
// The looks are written by the fast model; names come from the bank, so
// speed costs little. LOOKS_MODEL can switch it back.
let looksModel = process.env.LOOKS_MODEL || 'claude-haiku-4-5';
const LOOK_STAGGER_MS = Number(process.env.LOOK_STAGGER_MS) || 150;
// Grown-up parties, showers and 1st birthdays.
const LOOK_ROLES = [
  { key: 'classic', brief: 'CLASSIC: the theme the way most people picture it, in its signature colors (season-neutral). Amount: full, every zone filled. Statement piece: a balloon garland or balloon arch kit.' },
  { key: 'twist', brief: 'COLOR TWIST: the same theme in a clearly different palette (its main color must differ from the classic look\'s). For 1st birthdays and grown-up parties take the palette from the season of the party date (or the coming weeks). Amount: balanced. Statement piece: a backdrop, a flower or table set, or for a shower a throne or accent chair. No balloons.' },
  { key: 'minimal', brief: 'MINIMAL: fewer, bigger pieces: one statement piece, a simple table and one or two accents (6 pieces is fine). Colors: two taken from the theme itself (cherries → red and white; superheroes → red and navy), not white by default; white or cream only for an elegant shower, wedding or grown-up party. Statement piece: big satin bows or ribbon, or a neon sign. No balloons.' },
];
// A kid's birthday built on what they're into: every look stays fun.
const KID_ROLES = [
  { key: 'all_in', brief: 'ALL IN: the theme at full volume: the characters or creatures on most pieces, in their signature bright colors. Amount: full. Statement piece: a balloon garland or arch kit, or a big character backdrop.' },
  { key: 'bold', brief: 'BOLD COLORS: the theme\'s bright colors carry it; characters on just 2-3 pieces (plates, cake topper, banner), solid-color basics for the rest. Amount: balanced. Statement piece: a backdrop or a big banner. No balloon arch.' },
  { key: 'play', brief: 'PLAY: the theme as a game: a dino dig, a hero training camp, a space mission, a pup rescue. Activity and favor pieces lead (masks, capes, digging kits, stickers, a photo-prop wall). Amount: balanced. Statement piece: a photo-prop wall, a themed table set or a marquee sign. No balloon arch.' },
];
const KID_THEMES = /dino|superhero|hero|spider|batman|paw patrol|bluey|unicorn|princess|mermaid|space|rocket|truck|car|frozen|pirate|dragon|monster|robot|minecraft|pokemon|sonic|mario|lego|safari|jungle|sports|soccer|football|baseball|basketball/i;
// Which set of jobs: a kid (2-12) whose party is about an interest gets the kid set.
function rolesFor(text, plan = {}) {
  const t = `${text} ${plan.eventType || ''} ${plan.themePreference || ''}`;
  if (!/birthday|bday/i.test(t)) return LOOK_ROLES;
  const age = parseInt(plan.honoreeAge, 10) || parseInt((t.match(/turning\s+(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)?\s+birthday/i) || []).slice(1).find(Boolean), 10) || null;
  if (age === 1 || (age && age > 12)) return LOOK_ROLES;
  const kidish = (age && age >= 2) || /\b(kid|little one|son|daughter|toddler)\b|\(a (kid|little one)\)/i.test(t);
  return kidish && KID_THEMES.test(t) ? KID_ROLES : LOOK_ROLES;
}

const DIRECTIONS_SYSTEM = [
  'You are the creative director for Utsav, an app that helps families throw beautiful parties at home with store-bought supplies.',
  'The user described their celebration. We show them 3 looks side by side; you write ONE of them, with the job given in the message. The other two looks are written separately, so stick to your job: it keeps the three different.',
  '',
  'FIT',
  '- Build from what the user said. If they named a theme or interest (cherries, dinosaurs, Paw Patrol), your look is a take on THAT.',
  '- If they named a feel (rustic, elegant, pastel), keep their feel even if your job says another style; vary colors, amount and statement piece instead.',
  '- Fit the occasion and who it is for (a retirement is not a kid\'s birthday; a 1-year-old is not a 7-year-old). Kids\' birthdays (ages 2-12) follow what the kid is into, not the season.',
  '- Outdoors or backyard: every piece must work outside.',
  '',
  'NAME: the name sets the tone.',
  '- If the message has a NAME BANK, those names were written by the app\'s owners: use the one that best fits YOUR look, exactly as written, and set name_source "bank". Prefer the name at your own position in the list (look 1 the first, look 2 the second…) when it fits, so the three looks differ.',
  '- Only if no bank name fits your look, write a new one (name_source "new"): real wordplay or a phrase people actually say, tied to THIS party (occasion, age, season, name), its pun naming the look (bunny → bunnies, pumpkin → pumpkins). The bar: "Some BUNNY Turned One", "ONE-derful Trip Around the Sun", "Our Little Pumpkin Is on the Way", "A Little Cutie Is on the Way", "Three-Rex", "Wild ONE", "Fifty & Fabulous", "Tee\'d Off From Work".',
  '- Never adjective + color + buzzword ("Cool Blue Adventure", "Rainbow Burst", "Golden Elegance"). Banned: adventure, burst, whimsy, whimsical, elegance, dreamy, vibes, oasis, extravaganza, magic, magical.',
  '- Use the person\'s name or age when known. Never guess a gender or relationship the user did not state.',
  '- description: one plain sentence a parent would text a friend ("Red gingham and cherries with a big balloon arch").',
  '- palette: 3-4 hex colors. signature_motif: one or two plain words a store would use (e.g. "cherries", "superheroes") or "none".',
  '',
  'PIECES: 8 (6 for a minimal look), chosen by zone of the party so the look shows the whole party:',
  '- 1 statement piece from your job, shot "setup", bucket wall_backdrop.',
  '- 2 dessert table: themed cupcake stand, cake topper, cake stand, cupcake toppers or wrappers, dessert plates, treat jars. No food listings, but these pieces bring the desserts into the look.',
  '- 2 tabletop: plates, napkins, cups, tablecloth, centerpiece.',
  '- 1 accent: garland, sign, florals, candles, bows.',
  '- 1 guest of honor or favors: e.g. "mom to be" sash, birthday crown, high chair banner, favor boxes, guest book.',
  '- 1 more from any zone that best shows your look.',
  '- shot "detail" for all but the statement piece. Set zone on every piece (statement, dessert, tabletop, accent, honoree, favors).',
  '',
  'SEARCH QUERIES',
  '- search_query: 3-6 plain shopping words stores match: the theme word + the item, plus the occasion or ONE plain color if it helps ("cherry cupcake stand", "red gingham napkins", "cherry baby shower banner"). Never niche colors (burgundy, dusty rose, sage, champagne): say red, pink, green, gold.',
  '- Licensed characters (Paw Patrol, Bluey…) only if the user asked; then use official licensed party supplies, set licensed true and put the franchise name in search_query (the minimal look may use just the colors).',
  '- Personalized pieces (name or age banner, custom cake topper) are welcome when a name or age was given: personalized true, "personalized" in search_query, never the actual name.',
  '- pack_size: for per-guest items (plates, cups, napkins, favor bags), the typical pack size; omit otherwise. bucket: tabletop, wall_backdrop, accent_decor or activity_favors.',
].join('\n');

const PIECE_SCHEMA = BOARD_TOOL.input_schema.properties.pieces.items;

const LOOK_SCHEMA = {
  type: 'object',
  properties: {
    occasion: { type: 'string', description: 'The occasion in 1-3 words, e.g. "baby shower", "first birthday", "retirement"' },
    name: { type: 'string', description: 'A name from the NAME BANK, or a new one if none fits' },
    name_source: { type: 'string', enum: ['bank', 'new'] },
    description: { type: 'string', description: 'One plain sentence: what it actually is' },
    palette: { type: 'array', items: { type: 'string' } },
    signature_motif: { type: 'string' },
    pieces: { type: 'array', items: PIECE_SCHEMA },
  },
  required: ['name', 'description', 'palette', 'pieces'],
};

const PLAN_SCHEMA = {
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
};

// Look 0 also records the plan details the user stated (fill only what was said).
const lookTool = (withPlan) => ({
  name: 'propose_look',
  description: withPlan ? 'Record the plan details the user stated, then propose your one look.' : 'Propose your one look.',
  input_schema: {
    type: 'object',
    properties: withPlan ? { plan: PLAN_SCHEMA, look: LOOK_SCHEMA } : { look: LOOK_SCHEMA },
    required: withPlan ? ['plan', 'look'] : ['look'],
  },
});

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
  const knownPlan = cleanPlan(known);
  const knownLines = Object.keys(knownPlan).length ? `\n\nAlready known about this party:\n${planLines(known)}` : '';
  const today = new Date().toISOString().slice(0, 10);
  const roles = rolesFor(words, knownPlan);
  const bank = nameCandidates({ text: words, plan: knownPlan });
  const bankLines = bank.length ? `\n\nNAME BANK (best first):\n${bank.map((n, k) => `${k + 1}. ${n}`).join('\n')}` : '';
  const names = new Set(); // no two looks share a name

  // NDJSON starts with the first thing worth showing, so a total failure
  // can still be a normal error response.
  let send = null;
  let ended = false;
  const out = (obj) => { if (ended) return; if (!send) send = startNdjson(res); send(obj); };
  const timings = { model: looksModel, roles: roles.map((r) => r.key), bank: bank.length, first_look_ms: null, first_product_ms: null, total_ms: null,
    found: [0, 0, 0], of: [0, 0, 0], catalog: [0, 0, 0], shown: [false, false, false],
    look_ms: [null, null, null], written_ms: [null, null, null], done_ms: [null, null, null], name_source: [null, null, null] };
  const misses = [];
  const used = new Set(); // no listing appears in two looks
  const usedKeys = new Set(); // catalog items already shown
  let plan = { ...knownPlan };
  let planSent = false;

  const finish = (why) => {
    if (ended) return;
    timings.total_ms = Date.now() - t0;
    if (misses.length) console.log('[directions] no product for', JSON.stringify(misses));
    console.log('[directions] timings', JSON.stringify({ ...timings, end: why }));
  };
  res.on('close', () => { if (!ended) { finish('client left'); ended = true; } });
  const watchdog = setTimeout(() => { // belt and braces: never leave the phone waiting
    if (ended) return;
    out({ type: 'done', timings });
    finish('watchdog');
    ended = true;
    res.end();
  }, Number(process.env.DIRECTIONS_DEADLINE_MS) || 45000);

  const looks = roles.map(() => ({ sent: false, started: new Set(), tasks: [], ctx: null, found: 0, count: 0 }));

  const runPiece = async (i, piece) => {
    const L = looks[i];
    const index = L.count++; // tiles numbered in the order they start, no gaps
    timings.of[i]++;
    out({ type: 'piece', dir: i, ...pieceSummary(piece, index) });
    let c = null;
    try { c = await findForPiece(piece, used, misses, L.ctx, usedKeys); } catch (err) { console.error('[directions] search failed:', err.message); }
    const pick = pickFor(piece, c);
    out({ type: 'pick', dir: i, index, pick });
    if (!c) return;
    L.found++;
    timings.found[i]++;
    if (c.fromCatalog) timings.catalog[i]++;
    if (timings.first_product_ms == null) timings.first_product_ms = Date.now() - t0;
    if (piece.shot !== 'setup' || c.fromCatalog) return; // sharp photo for the big tile only; catalog photos are already checked
    try {
      const found = await findListing(c.name, c.retailer);
      const ev = { type: 'image', dir: i, index };
      if (found.image && found.image !== c.image) ev.url = found.image;
      if (found.link && isSearchLink(c.url)) ev.link = found.link;
      if (ev.url || ev.link) out(ev);
    } catch (err) { console.error('[directions] full image failed:', err.message); }
  };

  const onPartial = (i) => (input, final) => {
    if (!input) return;
    if (i === 0 && !planSent && input.plan && (input.look || final)) {
      planSent = true;
      const stated = cleanPlan(input.plan);
      plan = { ...plan, ...stated };
      out({ type: 'plan', plan: stated });
    }
    const d = input.look;
    const L = looks[i];
    if (!d || !d.name) return;
    if (!L.sent && (d.pieces !== undefined || final)) {
      L.sent = true;
      let name = bestName(d).slice(0, 60);
      if (names.has(name.toLowerCase())) name = bank.find((n) => !names.has(n.toLowerCase())) || name;
      names.add(name.toLowerCase());
      timings.name_source[i] = bank.includes(name) ? 'bank' : 'new';
      const head = { name, description: String(d.description || '').slice(0, 300), palette: (d.palette || []).slice(0, 4), signature_motif: d.signature_motif || 'none' };
      L.ctx = { ...fitContext(plan, head), role: roles[i].key, liveLeft: LIVE_PER_LOOK };
      if (!L.ctx.occasion) L.ctx.occasion = d.occasion || null;
      if (timings.first_look_ms == null) timings.first_look_ms = Date.now() - t0;
      timings.shown[i] = true;
      timings.look_ms[i] = Date.now() - t0;
      out({ type: 'look', id: i, role: roles[i].key, ...head });
    }
    const pieces = (d.pieces || []).slice(0, 8);
    pieces.forEach((p, j) => {
      const complete = final || j < (d.pieces || []).length - 1;
      if (!complete || L.started.has(j) || !p || !(p.search_query || p.item_name)) return;
      L.started.add(j);
      L.tasks.push(runPiece(i, p));
    });
  };

  // A look with too few photos gets a second round of broad, theme-led searches.
  const BACKFILL = ['party decorations', 'cake topper', 'party tableware set', 'party backdrop'];
  const finishLook = async (i) => {
    const L = looks[i];
    await Promise.all(L.tasks);
    if (L.sent && L.found < 4) {
      const lead = [L.ctx.theme, OCCASION_WORD(L.ctx.occasion || plan.eventType)].filter(Boolean).join(' ');
      const extra = BACKFILL.slice(0, 4 - L.found + 1).map((item) => ({ item_name: item, bucket: 'accent_decor', shot: 'detail', search_query: `${lead} ${item}`.trim() }));
      await Promise.all(extra.map((p) => runPiece(i, p)));
    }
    timings.done_ms[i] = Date.now() - t0;
    if (L.sent) out({ type: 'look_done', dir: i, found: L.found });
  };

  await Promise.all(roles.map(async (role, i) => {
    const others = roles.filter((_, k) => k !== i).map((r) => r.key).join(' and ');
    await new Promise((r) => setTimeout(r, i * LOOK_STAGGER_MS)); // a little apart, easier on rate limits
    const write = () => streamAgentTool({
        system: DIRECTIONS_SYSTEM,
        tool: lookTool(i === 0),
        model: looksModel,
        messages: [{ role: 'user', content: `What we're celebrating: ${words}${knownLines}\n\nToday is ${today}.${bankLines}\n\nYour job, look ${i + 1} of 3 — ${role.brief}\nThe other two looks are ${others}; yours must not share their main color or statement piece.${i === 0 ? '' : '\nLeave the plan to the other looks.'}` }],
        max_tokens: 1800,
        timeout: 30000, // the whole look is written well within this; tiles start long before
        onPartial: onPartial(i),
      });
    try {
      await write();
      timings.written_ms[i] = Date.now() - t0;
    } catch (err) {
      console.error(`[directions] look ${i} failed:`, err.message);
      if (/model/i.test(err.message) && looksModel !== AGENT_MODEL) { // fast model unavailable: use the main one from now on
        console.error('[directions] falling back to', AGENT_MODEL);
        looksModel = AGENT_MODEL;
      }
      if (!looks[i].sent && !ended) { // nothing shown yet: one more try
        await new Promise((r) => setTimeout(r, 800));
        try { await write(); } catch (e2) { console.error(`[directions] look ${i} failed again:`, e2.message); }
      }
    }
    await finishLook(i);
  }));
  clearTimeout(watchdog);
  if (ended) return;
  if (!send) { // nothing came back at all
    ended = true;
    finish('no looks');
    return res.status(502).json({ error: 'Could not come up with looks' });
  }
  if (!planSent) out({ type: 'plan', plan: {} });
  out({ type: 'done', timings });
  finish('done');
  ended = true;
  res.end();
});

// ══════════════════════════════════════
//  CATALOG ADMIN — stocking and review (ADMIN_TOKEN)
// ══════════════════════════════════════
const catalog = createCatalog();
let catalogReady = null;

// Kept items per theme, and a photo for its card. Cached a minute.
let stockCache = { at: 0, data: null };
async function themeStock() {
  if (stockCache.data && Date.now() - stockCache.at < 60000) return stockCache.data;
  await ready();
  const stats = await catalog.stats();
  const out = {};
  for (const t of THEMES) {
    const approved = (stats.themes[t.key] || {}).approved || 0;
    out[t.key] = { approved, photo: null };
    if (approved >= MIN_ITEMS) {
      const rows = await catalog.list({ status: 'approved', theme: t.theme, limit: 60 });
      const best = rows.find((p) => p.zones.includes('statement') && p.photo_kind === 'scene') || rows.find((p) => p.zones.includes('statement')) || rows[0];
      out[t.key].photo = best ? best.image : null;
    }
  }
  stockCache = { at: Date.now(), data: out };
  return out;
}
async function isStocked(theme) {
  try {
    const t = matchTheme(theme);
    return !!t && ((await themeStock())[t.key] || {}).approved >= MIN_ITEMS;
  } catch { return false; }
}

const ready = () => (catalogReady = catalogReady || catalog.init()
  .then(() => { retagCharacters(catalog).catch((err) => console.error('[catalog] character retag failed:', err.message)); })
  .catch((err) => { catalogReady = null; throw err; }));

// Items stocked before characters had their own themes: a "Spider-Man
// balloon arch" gains the spider-man theme. Safe to run on every start.
async function retagCharacters(cat) {
  let changed = 0;
  for (let offset = 0; ; offset += 200) {
    const rows = await cat.list({ status: null, limit: 200, offset });
    for (const p of rows) {
      const named = charactersIn(p.title);
      const missing = named.filter((n) => !p.themes.includes(n));
      // a generic stocking search tagged it superhero; one named elsewhere keeps its own name only
      if (!missing.length && !(named.length && !p.licensed)) continue;
      await cat.update(p.id, { themes: [...p.themes, ...missing], licensed: true });
      changed++;
    }
    if (rows.length < 200) break;
  }
  if (changed) console.log(`[catalog] tagged ${changed} items with their character`);
  return changed;
}
const seedJob = { running: false };

// Themes people can pick for this party, best fit first.
app.get('/api/themes', async (req, res) => {
  try {
    const { occasion, who, month, into } = req.query;
    res.json({ themes: rankThemes({ occasion, who, month, into, stock: await themeStock() }) });
  } catch (err) {
    console.error('[themes]', err.message);
    res.json({ themes: [] });
  }
});

// What someone typed: one of our stocked themes, or the closest ones (and we
// note the ask, so the most-wanted themes get stocked next).
app.get('/api/themes/match', async (req, res) => {
  const { q, occasion, who, month } = req.query;
  try {
    const stock = await themeStock();
    const t = matchTheme(q);
    if (t && (stock[t.key] || {}).approved >= MIN_ITEMS) return res.json({ match: { theme: t.theme, label: t.label } });
    if (q) catalog.logRequest({ q: String(q).slice(0, 80), occasion: occasion || null }).catch((err) => console.error('[themes] could not note request:', err.message));
    res.json({ match: null, closest: rankThemes({ occasion, who, month, into: q, stock, limit: 4 }) });
  } catch (err) {
    console.error('[themes] match failed:', err.message);
    res.json({ match: null, closest: [] });
  }
});

function admin(req, res, next) {
  const want = process.env.ADMIN_TOKEN;
  if (!want) return res.status(503).json({ error: 'Set ADMIN_TOKEN on the server to use the review page' });
  if (req.get('x-admin-token') !== want) return res.status(401).json({ error: 'Wrong admin code' });
  ready().then(() => next(), (err) => res.status(500).json({ error: `Catalog unavailable: ${err.message}` }));
}

app.get('/review', (req, res) => res.sendFile(path.join(__dirname, 'public', 'review.html')));

app.get('/api/admin/requests', admin, async (req, res) => res.json({ requests: await catalog.requests() }));

app.get('/api/admin/stats', admin, async (req, res) => {
  res.json({ store: catalog.kind, ...(await catalog.stats()), seed: seedJob, themes_planned: SEED.themes.map((t) => t.theme), theme_keys: Object.fromEntries(THEMES.map((t) => [t.theme, t.key])), min_items: MIN_ITEMS });
});

app.post('/api/admin/seed', admin, (req, res) => {
  if (seedJob.running) return res.status(409).json({ error: 'A seed run is already going', seed: seedJob });
  const themes = Array.isArray(req.body?.themes) ? req.body.themes : null;
  Object.assign(seedJob, { running: true, stop: false, started: new Date().toISOString(), finished: null, error: null, themes: themes || 'all' });
  runSeed({ catalog, searchProducts, searchAmazonImages, callTool: callAgentTool, model: process.env.TAG_MODEL || 'claude-haiku-4-5', themes, job: seedJob })
    .catch((err) => { seedJob.error = err.message; console.error('[seed] failed:', err.message); })
    .finally(() => { seedJob.running = false; seedJob.finished = new Date().toISOString(); });
  res.json({ ok: true, seed: seedJob });
});

app.post('/api/admin/seed/stop', admin, (req, res) => { seedJob.stop = true; res.json({ ok: true }); });

app.get('/api/admin/products', admin, async (req, res) => {
  const { status = 'pending', theme, offset = 0, limit = 60 } = req.query;
  res.json({ products: await catalog.list({ status: status === 'all' ? null : status, theme: theme || null, offset: +offset || 0, limit: Math.min(+limit || 60, 200) }) });
});

const EDITABLE = ['status', 'item_type', 'zones', 'themes', 'colors', 'occasions', 'styles', 'statement', 'personalized', 'licensed', 'shows_text'];
app.post('/api/admin/products/:id', admin, async (req, res) => {
  const changes = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => EDITABLE.includes(k)));
  const p = await catalog.update(req.params.id, changes);
  if (!p) return res.status(404).json({ error: 'No such product' });
  res.json({ product: p });
});

// Your own picks: paste links (one or many, words around them are fine).
// Each is read, tagged by Claude, and kept: a person chose it.
// ── Real parties from blogs ──
const inspoTheme = (t) => { const m = matchTheme(t); return m ? m.theme : String(t || '').trim(); };
const publicPost = (x) => ({ id: x.id, url: x.url, title: x.title, image: x.image, site: x.site, author: x.author || '' });

app.get('/api/inspo', async (req, res) => {
  try {
    await ready();
    const theme = inspoTheme(req.query.theme);
    if (!theme) return res.json({ posts: [] });
    const posts = await catalog.listInspo({ theme, status: 'approved', limit: 8 });
    res.json({ posts: posts.map(publicPost) });
  } catch (err) {
    console.error('[inspo]', err.message);
    res.json({ posts: [] });
  }
});

// The photo → a look to shop. Read once, then kept with the post.
async function photoBytes(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`photo answered ${r.status}`);
  const type = (r.headers.get('content-type') || '').split(';')[0];
  if (!/^image\/(jpeg|png|gif|webp)$/.test(type)) throw new Error(`photo type ${type || 'unknown'}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 4.5e6) throw new Error('photo too large');
  return { type, data: buf.toString('base64') };
}
async function lookFromPhoto(post) {
  let image;
  try { const b = await photoBytes(post.image); image = { type: 'base64', media_type: b.type, data: b.data }; }
  catch { image = { type: 'url', url: post.image }; }
  const call = (model) => callAgentTool({
    system: inspoLib.LOOK_FROM_PHOTO_SYSTEM, tool: inspoLib.LOOK_FROM_PHOTO_TOOL, model, max_tokens: 800, timeout: 20000,
    messages: [{ role: 'user', content: [{ type: 'image', source: image }, { type: 'text', text: `Party photo from "${post.title}" (${post.site}). Describe the look to shop.` }] }],
  });
  const l = await call(looksModel).catch(() => call(AGENT_MODEL));
  return {
    name: String(l.name || 'This look').slice(0, 40),
    description: String(l.description || '').slice(0, 300),
    palette: (Array.isArray(l.palette) ? l.palette : []).filter((c) => /^#[0-9a-f]{6}$/i.test(c)).slice(0, 5),
    signature_motif: String(l.signature_motif || 'none').slice(0, 40),
    seen: (Array.isArray(l.seen) ? l.seen : []).map((x) => String(x).slice(0, 60)).slice(0, 12),
  };
}

app.post('/api/inspo/:id/look', async (req, res) => {
  try {
    await ready();
    const post = await catalog.getInspo(req.params.id);
    if (!post || post.status !== 'approved') return res.status(404).json({ error: 'That party photo is gone' });
    let look = post.look;
    if (!look) {
      const t0 = Date.now();
      look = await lookFromPhoto(post);
      catalog.updateInspo(post.id, { look }).catch(() => {});
      console.log('[inspo] read photo', post.id, `${Date.now() - t0}ms`);
    }
    res.json({ direction: { ...look, source: publicPost(post) } });
  } catch (err) {
    console.error('[inspo] look failed:', err.message);
    res.status(502).json({ error: "Couldn't read that photo. Try another one." });
  }
});

app.get('/api/admin/inspo', admin, async (req, res) => {
  res.json({ posts: await catalog.listInspo({ theme: req.query.theme ? inspoTheme(req.query.theme) : null, status: req.query.status || null, limit: 200 }) });
});
// Paste a blog post: it's your pick, so it goes live.
app.post('/api/admin/inspo', admin, async (req, res) => {
  const { url, theme } = req.body || {};
  if (!theme) return res.status(400).json({ error: 'Pick a theme first' });
  try {
    const post = await inspoLib.readPost(String(url || '').trim());
    if (!inspoLib.isBlog(post.url)) return res.status(400).json({ error: 'That looks like a store or social site, not a blog post' });
    const added = await catalog.addInspo([{ ...post, theme: inspoTheme(theme), status: 'approved', source: 'manual' }]);
    if (!added) await catalog.refreshInspo(post); // pasted again: re-read its title and photo
    res.json({ ok: true, added, post });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});
// Find posts for a theme: top blog results, waiting for review.
app.post('/api/admin/inspo/find', admin, async (req, res) => {
  const t = matchTheme(req.body && req.body.theme) || THEMES.find((x) => x.theme === (req.body && req.body.theme));
  if (!t) return res.status(400).json({ error: 'Pick a theme first' });
  try {
    const posts = await inspoLib.findPosts({ theme: t.theme, word: t.word, occasions: t.occasions, searchWeb });
    const added = await catalog.addInspo(posts.map((p) => ({ ...p, theme: t.theme, status: 'pending', source: 'auto' })));
    res.json({ ok: true, found: posts.length, added });
  } catch (err) {
    console.error('[inspo] find failed:', err.message);
    res.status(502).json({ error: 'Search failed, try again' });
  }
});
app.post('/api/admin/inspo/:id', admin, async (req, res) => {
  const { status } = req.body || {};
  if (status && !['pending', 'approved', 'cut'].includes(status)) return res.status(400).json({ error: 'bad status' });
  const x = await catalog.updateInspo(req.params.id, req.body || {});
  if (!x) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true, post: x });
});

app.post('/api/admin/picks', admin, async (req, res) => {
  const links = linksIn(req.body?.text);
  if (!links.length) return res.status(400).json({ error: 'Paste at least one product link' });
  const theme = SEED.themes.find((t) => t.theme === req.body?.theme) || null;
  const read = [];
  for (let k = 0; k < links.length; k += 4) { // a few at a time
    read.push(...await Promise.all(links.slice(k, k + 4).map((u) => readLink(u, { searchProducts, titleOverlap, lookupAsin }).catch((err) => ({ ok: false, link: u, error: err.message })))));
  }
  const good = read.filter((r) => r.ok && r.product.image);
  const results = read.map((r) => (r.ok && !r.product.image ? { ok: false, link: r.product.link, error: 'No photo found for this listing' } : r));
  const saved = [];
  for (let k = 0; k < good.length; k += 8) {
    const batch = good.slice(k, k + 8).map((r) => r.product);
    let tagged;
    try { tagged = await tagBatch(batch, { callTool: callAgentTool, model: process.env.TAG_MODEL || 'claude-haiku-4-5' }); } catch (err) { console.error('[picks] tagging failed:', err.message); tagged = batch.map((p) => ({ p, tags: null })); }
    // Claude says it isn't party supplies (yoga pants from a misread link): leave it out, say why.
    for (const { p, tags } of tagged) {
      if (tags && tags.keep === false) {
        const r = results.find((x) => x.ok && x.product === p);
        if (r) Object.assign(r, { ok: false, link: p.link, error: `That link opened "${p.title.slice(0, 60)}", which isn't party supplies, so it wasn't added. Try the full product link.` });
      }
    }
    const items = tagged.filter(({ tags }) => !(tags && tags.keep === false)).map(({ p, tags }) => ({
      ...p, ...(tags || {}),
      themes: [...new Set([...((tags && tags.themes) || []), ...(theme ? [theme.theme] : [])])],
      occasions: tags && tags.occasions && tags.occasions.length ? tags.occasions : theme ? theme.occasions : ['any'],
      zones: (tags && tags.zones && tags.zones.length) ? tags.zones : ['accent'],
      seed_theme: theme ? theme.theme : null, source: 'picked', status: 'approved', tagged: !!tags,
    }));
    await catalog.upsert(items);
    for (const it of items) {
      const p = await catalog.setStatusByKey(productKey(it), 'approved'); // already stocked? your pick keeps it
      saved.push(p);
    }
  }
  console.log(`[picks] ${saved.length} of ${links.length} links added`);
  res.json({ added: saved.length, results: results.map((r) => (r.ok ? { ok: true, via: r.via, title: r.product.title, store: r.product.store, price: r.product.price, image: r.product.image, partial: !!r.partial } : { ok: false, link: r.link, error: r.error })), products: saved });
});

app.post('/api/admin/products', admin, async (req, res) => { // bulk: { ids, status }
  const { ids = [], status } = req.body || {};
  if (!['approved', 'cut', 'pending'].includes(status)) return res.status(400).json({ error: 'status must be approved, cut or pending' });
  for (const id of ids.slice(0, 500)) await catalog.update(id, { status });
  res.json({ ok: true, updated: Math.min(ids.length, 500) });
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Utsav running at http://localhost:${PORT}`);
  });
}

app._board = { bestName, LAZY_NAME, fitCheck, chooseFrom, FIT_SYSTEM, boardCandidate, BOARD_PLANNER_SYSTEM, PERSONALIZED, queryLadder, findBoardProduct, cleanPlan, DIRECTIONS_SYSTEM, LOOK_ROLES, KID_ROLES, rolesFor, cleanMotif, needsFitCheck, streamAgentTool, catalogPick, colorWord, findForPiece };
app._retagCharacters = retagCharacters;
app._resetThemeStock = () => { stockCache = { at: 0, data: null }; };
app._catalog = catalog;
app._seedJob = seedJob;
module.exports = app;
