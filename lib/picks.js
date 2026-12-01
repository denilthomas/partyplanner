// Your own picks: paste a product link (Amazon, Etsy, Target, Walmart…)
// and it goes into the catalog as kept. We read the title, photo and price
// from the page; when a store blocks that (Amazon often does), we find the
// same listing through shopping search instead.

const STORES = [
  [/(^|\.)amazon\.|(^|\.)a\.co$|(^|\.)amzn\.(to|com)$/, 'Amazon'],
  [/(^|\.)etsy\.com$/, 'Etsy'],
  [/(^|\.)target\.com$/, 'Target'],
  [/(^|\.)walmart\.com$/, 'Walmart'],
  [/(^|\.)partycity\.com$/, 'Party City'],
  [/(^|\.)orientaltrading\.com$/, 'Oriental Trading'],
  [/(^|\.)michaels\.com$/, 'Michaels'],
  [/(^|\.)hobbylobby\.com$/, 'Hobby Lobby'],
  [/(^|\.)shein\.com$/, 'SHEIN'],
  [/(^|\.)temu\.com$/, 'Temu'],
  [/(^|\.)meri-?meri\./, 'Meri Meri'],
];

function storeOf(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  const hit = STORES.find(([re]) => re.test(host));
  return hit ? hit[1] : host.replace(/^www\./, '');
}

// Links pasted from a phone come with words around them; pull out each URL.
function linksIn(text) {
  return [...new Set((String(text || '').match(/https?:\/\/[^\s<>"')]+/g) || []).map((u) => u.replace(/[.,;]+$/, '')))].slice(0, 50);
}

const asinOf = (url) => (String(url).match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i) || [])[1] || null;

// The words in a store's URL often name the product (amazon.com/Cherry-Cupcake-Stand/dp/…).
function slugWords(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const words = parts.find((p) => /[a-z]-[a-z]/i.test(p) && p.length > 8) || '';
    return decodeURIComponent(words).replace(/[-_]+/g, ' ').trim();
  } catch { return ''; }
}

const decode = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
const meta = (html, name) => {
  const re = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${name}["'][^>]*content=["']([^"']+)["']|<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name|itemprop)=["']${name}["']`, 'i');
  const m = html.match(re);
  return m ? decode(m[1] || m[2]) : '';
};

// Which Amazon product a page is really about (its canonical link), so a
// page that isn't the one we asked for is never read as it.
function pageAsin(html) {
  const m = String(html || '').match(/<link[^>]+rel=["']canonical["'][^>]+href=["'][^"']*\/dp\/([A-Z0-9]{10})/i)
    || String(html || '').match(/name=["']ASIN["'][^>]*value=["']([A-Z0-9]{10})["']/i)
    || String(html || '').match(/data-asin=["']([A-Z0-9]{10})["'][^>]*id=["']?(?:dp|ppd)/i);
  return m ? m[1].toUpperCase() : null;
}

// Title, photo and price from a product page, if the store lets us read it.
function fromHtml(html) {
  if (!html || /captcha|robot check|Request blocked|Access Denied/i.test(html.slice(0, 20000)) && !/productTitle/.test(html)) return null;
  const title = decode((html.match(/id=["']productTitle["'][^>]*>([\s\S]*?)</i) || [])[1])
    || meta(html, 'og:title') || decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]).replace(/\s*[:|-]\s*(Amazon\.com|Etsy|Target|Walmart\.com).*$/i, '');
  const image = (html.match(/data-old-hires=["'](https:[^"']+)["']/i) || [])[1]
    || (html.match(/"hiRes":"(https:[^"]+)"/) || [])[1]
    || meta(html, 'og:image') || meta(html, 'twitter:image');
  const priceText = meta(html, 'product:price:amount') || meta(html, 'og:price:amount') || meta(html, 'price')
    || (html.match(/class=["']a-offscreen["'][^>]*>\s*\$([\d,.]+)/i) || [])[1]
    || (html.match(/"price"\s*:\s*"?([\d.]+)/) || [])[1] || '';
  const price = parseFloat(String(priceText).replace(/[^0-9.]/g, '')) || 0;
  if (!title || title.length < 4 || /^(amazon\.com|etsy|page not found)/i.test(title)) return null;
  return { title: title.slice(0, 300), image, price };
}

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

// One pasted link → a product, or a reason it couldn't be read.
async function readLink(url, { fetchFn = fetch, searchProducts, titleOverlap, lookupAsin } = {}) {
  let finalUrl = url;
  let page = null;
  let html = '';
  try {
    const res = await fetchFn(url, { redirect: 'follow', headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(8000) });
    finalUrl = res.url || url; // short links (a.co, amzn.to) land on the real page
    if (res.ok) { html = await res.text(); page = fromHtml(html); }
  } catch { /* blocked or slow: try search */ }
  const store = storeOf(finalUrl);
  const asin = asinOf(finalUrl) || asinOf(url) || (storeOf(url) === 'Amazon' ? pageAsin(html) : null);
  // A page about a different product (Amazon sometimes serves one to servers) is ignored.
  const onPage = pageAsin(html);
  if (page && asin && onPage && onPage !== asin) page = null;
  // A short link we couldn't follow to a product: don't guess from whatever page came back.
  if (page && store === 'Amazon' && !asin) page = null;
  const link = asin && store === 'Amazon' ? `https://www.amazon.com/dp/${asin}` : finalUrl.split('#')[0];
  if (page && page.image && page.price) return { ok: true, via: 'page', product: { store, link, ...page } };

  // The page didn't give us everything: find the same listing in shopping search.
  let hint = (page && page.title) || slugWords(finalUrl);
  let known = null; // what Google knows about this exact Amazon code
  if (!hint && asin && lookupAsin) {
    known = await lookupAsin(asin).catch(() => null);
    if (known && known.title) hint = known.title;
  }
  if (searchProducts && (hint || asin)) {
    for (const q of [hint && `${hint} ${store}`, asin].filter(Boolean)) {
      const results = (await searchProducts(q, 8)) || [];
      const same = results.find((r) => asin && String(r.url).includes(asin))
        || results.find((r) => r.retailer === store && hint && (!titleOverlap || titleOverlap(hint, r.name) >= 0.5));
      if (same && same.image) {
        return { ok: true, via: 'search', product: { store, link, title: (page && page.title) || same.name, image: (page && page.image) || same.image, price: (page && page.price) || same.price } };
      }
    }
  }
  if (page && page.title) return { ok: true, via: 'page', partial: true, product: { store, link, ...page } };
  if (known && known.title && known.image) return { ok: true, via: 'lookup', partial: !known.price, product: { store, link, title: known.title.slice(0, 300), image: known.image, price: known.price } };
  if (/^https?:\/\/(a\.co|amzn\.to)\//i.test(url)) {
    return { ok: false, link: url, error: "Amazon didn't let us open this short link. Open it on your phone, then copy the full amazon.com link from the address bar and paste that." };
  }
  return { ok: false, link: url, error: `Couldn't read this ${store || 'link'}; try the full product link (not a search or list page)` };
}

module.exports = { readLink, linksIn, storeOf, fromHtml, asinOf, slugWords, pageAsin };
