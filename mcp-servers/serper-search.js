// Unified Search via Serper.dev (Google Images + Shopping)
// Replaces both pinterest-scraper.js and product-scraper.js
//
// Requires: SERPER_API_KEY environment variable
// API docs: https://serper.dev
//
// Exports:
//   searchInspiration(query, maxResults) — image search for party decor inspiration
//   searchProducts(query, maxResults)    — shopping search filtered to approved retailers
//   searchKits(query, maxResults)        — shopping search biased toward kit/bundle results

const SERPER_API_KEY = process.env.SERPER_API_KEY || '';

const SERPER_TIMEOUT_MS = Number(process.env.SERPER_TIMEOUT_MS) || 10000; // shopping searches can take several seconds under load

const IMAGES_ENDPOINT = 'https://google.serper.dev/images';
const SHOPPING_ENDPOINT = 'https://google.serper.dev/shopping';
const WEB_ENDPOINT = 'https://google.serper.dev/search';

const APPROVED_RETAILERS = [
  'amazon', 'walmart', 'target', 'etsy', 'michaels',
  'hobby lobby', 'ace hardware', 'home depot', 'party city', 'oriental trading',
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const RETAILER_NAMES = {
  amazon: 'Amazon', walmart: 'Walmart', target: 'Target', etsy: 'Etsy', michaels: 'Michaels',
  'hobby lobby': 'Hobby Lobby', 'ace hardware': 'Ace Hardware', 'home depot': 'Home Depot',
  'party city': 'Party City', 'oriental trading': 'Oriental Trading',
};

// "Etsy - PopFestCo", "Amazon.com - Seller" → "Etsy", "Amazon"
function retailerName(source) {
  const lower = String(source || '').toLowerCase();
  const key = APPROVED_RETAILERS.find(r => lower.includes(r));
  return key ? RETAILER_NAMES[key] : (source || 'Google Shopping');
}

// Google Shopping results often come back without the store's link. Without
// one, a tap goes nowhere, so fall back to searching that exact product on
// its own store (or on Google Shopping if the store is unknown).
const STORE_SEARCH = {
  Amazon: 'https://www.amazon.com/s?k=',
  Walmart: 'https://www.walmart.com/search?q=',
  Target: 'https://www.target.com/s?searchTerm=',
  Etsy: 'https://www.etsy.com/search?q=',
  Michaels: 'https://www.michaels.com/search?q=',
  'Hobby Lobby': 'https://www.hobbylobby.com/search/?text=',
  'Home Depot': 'https://www.homedepot.com/s/',
};

function productUrl(item) {
  const link = String(item.link || item.productLink || '').trim();
  if (/^https?:\/\//i.test(link)) return link;
  const q = encodeURIComponent(String(item.title || '').slice(0, 120));
  const base = STORE_SEARCH[retailerName(item.source)];
  return base ? base + q : `https://www.google.com/search?tbm=shop&q=${q}`;
}

function isApprovedRetailer(source) {
  if (!source) return false;
  const lower = source.toLowerCase();
  return APPROVED_RETAILERS.some(r => lower.includes(r));
}

/**
 * Generic POST to a Serper.dev endpoint.
 * Returns parsed JSON or null on failure.
 */
// At most a few searches in flight at once: 3 looks x 8 pieces start
// together, and a burst can trip the search API's rate limit.
const MAX_IN_FLIGHT = Number(process.env.SERPER_CONCURRENCY) || 10;
let inFlight = 0;
const waiting = [];
async function limited(fn) {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise((r) => waiting.push(r));
  inFlight++;
  try { return await fn(); } finally { inFlight--; const next = waiting.shift(); if (next) next(); }
}

async function serperPost(endpoint, body) {
  return limited(() => serperPostNow(endpoint, body));
}

async function serperPostNow(endpoint, body) {
  if (!SERPER_API_KEY) {
    console.error('[serper] SERPER_API_KEY not set');
    return null;
  }

  try {
    // A normal search answers in about a second. The limit only cuts off a
    // stuck call, which would otherwise freeze a whole look. One retry.
    const attempt = () => fetch(endpoint, {
      method: 'POST',
      headers: {
        'X-API-KEY': SERPER_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SERPER_TIMEOUT_MS),
    });
    let res;
    const t0 = Date.now();
    try { res = await attempt(); } catch (err) {
      console.error(`[serper] ${endpoint} ${err.name === 'TimeoutError' ? 'timed out' : 'failed'}, retrying`);
      res = await attempt();
    }

    const ms = Date.now() - t0;
    if (ms > 3000) console.log(`[serper] slow: ${ms}ms for "${String(body.q).slice(0, 60)}"`);
    if (!res.ok) {
      console.error(`[serper] ${endpoint} returned ${res.status}${res.status === 403 || res.status === 429 ? ' (rate limit or out of credits?)' : ''}`);
      return null;
    }

    return await res.json();
  } catch (err) {
    console.error(`[serper] request to ${endpoint} failed:`, err.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// searchInspiration — Google Images via Serper
// ---------------------------------------------------------------------------

/**
 * Search for party inspiration images.
 *
 * @param {string} query      — user-provided search terms
 * @param {number} maxResults — number of results to return (default 12)
 * @returns {Promise<Array<{image_url: string, title: string, description: string, source_url: string}>>}
 */
async function searchInspiration(query, maxResults = 12) {
  const data = await serperPost(IMAGES_ENDPOINT, {
    q: `${query} party decor inspiration`,
    num: maxResults,
  });

  if (!data) return [];

  try {
    const results = (data.images || []).slice(0, maxResults);

    return results.map(item => ({
      image_url: item.imageUrl || item.thumbnailUrl || '',
      title: item.title || '',
      description: item.snippet || item.title || '',
      source_url: item.link || '',
    }));
  } catch (err) {
    console.error('[serper] failed to parse image results:', err.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// searchProducts — Google Shopping via Serper
// ---------------------------------------------------------------------------

/**
 * Search for products, filtered to approved retailers.
 *
 * @param {string} query      — user-provided search terms
 * @param {number} maxResults — number of results to return (default 5)
 * @returns {Promise<Array<{name: string, price: number, url: string, image: string, rating: number|null, retailer: string}>>}
 */
async function searchProducts(query, maxResults = 5) {
  const data = await serperPost(SHOPPING_ENDPOINT, {
    q: query,
    num: maxResults * 4,
  });

  if (!data) return [];

  try {
    const all = data.shopping || [];
    const filtered = all.filter(item => isApprovedRetailer(item.source));

    return filtered.slice(0, maxResults).map(item => ({
      name: item.title || '',
      price: item.price ? parseFloat(String(item.price).replace(/[^0-9.]/g, '')) || 0 : 0,
      url: productUrl(item),
      image: item.imageUrl || item.thumbnail || '',
      rating: item.rating || null,
      retailer: retailerName(item.source),
    }));
  } catch (err) {
    console.error('[serper] failed to parse shopping results:', err.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// searchKits — Google Shopping biased toward bundles / kits
// ---------------------------------------------------------------------------

/**
 * Search for all-in-one kits and party packs, filtered to approved retailers.
 *
 * @param {string} query      — user-provided search terms
 * @param {number} maxResults — number of results to return (default 3)
 * @returns {Promise<Array<{name: string, price: number, url: string, image: string, rating: number|null, retailer: string}>>}
 */
async function searchKits(query, maxResults = 3) {
  // Run two searches in parallel to maximise coverage of kit-style listings
  const [kitData, packData] = await Promise.all([
    serperPost(SHOPPING_ENDPOINT, {
      q: `all in one kit ${query}`,
      num: maxResults * 4,
    }),
    serperPost(SHOPPING_ENDPOINT, {
      q: `party pack ${query}`,
      num: maxResults * 4,
    }),
  ]);

  try {
    const combined = [
      ...((kitData && kitData.shopping) || []),
      ...((packData && packData.shopping) || []),
    ];

    // Deduplicate by link
    const seen = new Set();
    const unique = combined.filter(item => {
      const key = item.link || item.title;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const filtered = unique.filter(item => isApprovedRetailer(item.source));

    return filtered.slice(0, maxResults).map(item => ({
      name: item.title || '',
      price: item.price ? parseFloat(String(item.price).replace(/[^0-9.]/g, '')) || 0 : 0,
      url: productUrl(item),
      image: item.imageUrl || item.thumbnail || '',
      rating: item.rating || null,
      retailer: retailerName(item.source),
    }));
  } catch (err) {
    console.error('[serper] failed to parse kit results:', err.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// findFullImage — the full-size photo for a product we already picked
// ---------------------------------------------------------------------------
//
// Shopping results only carry small thumbnails. An image search for the exact
// product title on its store's site returns the original listing photo.
// Only accepted when the store matches and the titles clearly overlap, so we
// never show a photo of a different product. Returns '' when unsure.

const words = (t) => new Set(String(t || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []);

function titleOverlap(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size);
}

// Product pages (not search or category pages) on each store.
const PRODUCT_PAGE = {
  'amazon.com': /\/(dp|gp\/product)\//i,
  'walmart.com': /\/ip\//i,
  'target.com': /\/p\//i,
  'etsy.com': /\/listing\/\d+/i,
  'michaels.com': /\/product\//i,
  'hobbylobby.com': /\/p\//i,
};
const STORE_SITES = { Amazon: 'amazon.com', Walmart: 'walmart.com', Target: 'target.com', Etsy: 'etsy.com', Michaels: 'michaels.com', 'Hobby Lobby': 'hobbylobby.com' };

function isProductPage(url, site) {
  try {
    const u = new URL(url);
    return u.hostname.endsWith(site) && PRODUCT_PAGE[site].test(u.pathname);
  } catch { return false; }
}

// One image search on the product's own store returns both the full-size
// listing photo and the page it came from — usually the exact product page.
// Only trusted when the store matches and the titles clearly overlap.
// Returns { image, link }; either may be ''.
async function findListing(title, retailer) {
  const site = STORE_SITES[retailer];
  if (!site || !title) return { image: '', link: '' };
  const q = `${String(title).slice(0, 90)} site:${site}`;
  const data = await serperPost(IMAGES_ENDPOINT, { q, num: 5 });
  const hits = ((data && data.images) || []).filter(img =>
    String(img.domain || img.link || '').includes(site.split('.')[0])
    && titleOverlap(img.title, title) >= 0.6);
  const big = hits.find(img => (img.imageWidth || 0) >= 500);
  const page = hits.find(img => isProductPage(img.link, site));
  return { image: big ? big.imageUrl : '', link: page ? page.link : '' };
}

async function findFullImage(title, retailer) {
  return (await findListing(title, retailer)).image;
}

// True for our fallback links (a store search), which an exact page beats.
function isSearchLink(url) {
  return Object.values(STORE_SEARCH).some(b => String(url).startsWith(b)) || String(url).startsWith('https://www.google.com/search');
}

// Amazon products for a search, via Google Images (Amazon no longer shows up
// much in Google Shopping): photo, title and product code; price usually
// isn't given, so it's 0 until the shopper opens the listing.
async function searchAmazonImages(query, max = 10) {
  const data = await serperPost(IMAGES_ENDPOINT, { q: `${query} site:amazon.com`, num: 20 });
  const seen = new Set();
  const out = [];
  for (const r of (data && data.images) || []) {
    const asin = (String(r.link || '').match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i) || [])[1];
    if (!asin || seen.has(asin) || !r.imageUrl) continue;
    seen.add(asin);
    const name = String(r.title || '').replace(/^Amazon\.com\s*:\s*/i, '').replace(/\s*:\s*(Toys & Games|Home & Kitchen|Health & Household|Office Products|Arts, Crafts & Sewing|Grocery.*|Clothing.*)$/i, '').trim();
    if (!name) continue;
    out.push({ name, url: `https://www.amazon.com/dp/${asin.toUpperCase()}`, image: r.imageUrl, price: 0, retailer: 'Amazon', rating: null });
    if (out.length >= max) break;
  }
  return out;
}

// What Google knows about an exact Amazon product code: its listing title
// and a photo, so a pasted link can be read when Amazon won't show us the page.
// Plain web results: [{ link, title, snippet }]
async function searchWeb(q, num = 10) {
  const data = await serperPost(WEB_ENDPOINT, { q, num });
  return ((data && data.organic) || []).map((r) => ({ link: r.link || '', title: r.title || '', snippet: r.snippet || '' }));
}

async function lookupAsin(asin) {
  const [web, img] = await Promise.all([
    serperPost(WEB_ENDPOINT, { q: `amazon.com ${asin}`, num: 10 }),
    serperPost(IMAGES_ENDPOINT, { q: `amazon ${asin}`, num: 10 }),
  ]);
  const onAmazon = (u) => /amazon\./i.test(String(u || '')) && String(u).toUpperCase().includes(asin.toUpperCase());
  const hit = ((web && web.organic) || []).find((r) => onAmazon(r.link));
  const pic = ((img && img.images) || []).find((r) => onAmazon(r.link) || onAmazon(r.imageUrl)) || null;
  if (!hit && !pic) return null;
  const title = String((hit && hit.title) || (pic && pic.title) || '').replace(/^Amazon\.com\s*:\s*/i, '').replace(/\s*:\s*[^:]+$/, (m) => (m.length < 40 ? '' : m)).trim();
  const price = hit && hit.price ? parseFloat(String(hit.price).replace(/[^0-9.]/g, '')) || 0 : 0;
  return { title, image: pic ? pic.imageUrl : '', price };
}

module.exports = { searchWeb, searchAmazonImages, lookupAsin, searchInspiration, searchProducts, searchKits, findFullImage, findListing, isSearchLink, isProductPage, retailerName, titleOverlap, productUrl };
