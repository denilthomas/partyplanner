// Real parties from blogs: each post is shown the way a link preview is
// (its own share photo, title and site, credited and linked back), never
// copied. "Get this look" reads the photo and builds a shopping list from it.

const UA = 'Mozilla/5.0 (compatible; UtsavBot/1.0; +https://utsav-8qx5.onrender.com)';

// Not blogs: stores, social sites, stock photos.
const NOT_BLOGS = /(^|\.)(pinterest|amazon|etsy|walmart|target|ebay|youtube|instagram|facebook|tiktok|reddit|x|twitter|partycity|orientaltrading|shutterstock|istockphoto|gettyimages|adobe|canva|google|wikipedia|quora|temu|shein|aliexpress)\.[a-z.]+$/i;

const decode = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#8217;/g, '’').replace(/&#8211;/g, '–').replace(/&nbsp;/g, ' ').trim();

function meta(html, names) {
  for (const n of names) {
    // content="She's the cherry on top" — read to the matching quote, not the first apostrophe
    const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${n}["'][^>]*content=(?:"([^"]*)"|'([^']*)')`, 'i');
    const re2 = new RegExp(`<meta[^>]+content=(?:"([^"]*)"|'([^']*)')[^>]*(?:property|name)=["']${n}["']`, 'i');
    const m = html.match(re1) || html.match(re2);
    if (m && (m[1] || m[2])) return decode(m[1] || m[2]);
  }
  return '';
}

const siteOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
const isBlog = (url) => { const h = siteOf(url); return !!h && !NOT_BLOGS.test(h); };

// The post's own preview: { url, title, image, site, author }
function fromHtml(html, url) {
  const title = meta(html, ['og:title', 'twitter:title']) || decode((html.match(/<title[^>]*>([^<]+)<\/title>/i) || [])[1]);
  let image = meta(html, ['og:image:secure_url', 'og:image', 'twitter:image', 'twitter:image:src']);
  try { if (image) image = new URL(image, url).href; } catch { image = ''; }
  const canonical = meta(html, ['og:url']) || url;
  const author = [meta(html, ['author', 'article:author', 'twitter:creator'])].map((a) => (/^https?:/.test(a) ? '' : a.replace(/^@/, '')))[0];
  return { url: /^https?:/.test(canonical) ? canonical : url, title: title.slice(0, 160), image, site: meta(html, ['og:site_name']) || siteOf(url), author: author.slice(0, 60) };
}

async function readPost(url, { fetchFn = fetch } = {}) {
  if (!/^https?:\/\//i.test(String(url || ''))) throw new Error('Paste a full link, starting with https://');
  const res = await fetchFn(url, { redirect: 'follow', headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`The page answered ${res.status}`);
  const post = fromHtml(await res.text(), res.url || url);
  if (!post.image) throw new Error('That page has no preview photo');
  return post;
}

// Find posts for a theme: top web results that are real blogs, read for their preview.
async function findPosts({ theme, word, occasions = [], searchWeb, fetchFn = fetch, max = 10 }) {
  const occ = occasions.find((o) => o !== 'any') || 'party';
  const queries = [`${word || theme} ${occ} ideas blog`, `${word || theme} ${occ} decorations real party`];
  const seen = new Set();
  const links = [];
  for (const q of queries) {
    for (const r of await searchWeb(q, 10)) {
      const host = siteOf(r.link);
      if (!isBlog(r.link) || seen.has(r.link) || links.filter((l) => siteOf(l) === host).length >= 2) continue;
      seen.add(r.link);
      links.push(r.link);
    }
  }
  const out = [];
  for (let k = 0; k < links.length && out.length < max; k += 4) {
    const read = await Promise.all(links.slice(k, k + 4).map((u) => readPost(u, { fetchFn }).catch(() => null)));
    out.push(...read.filter(Boolean));
  }
  return out.slice(0, max);
}

// Claude looks at the party photo and describes it as a look to shop.
const LOOK_FROM_PHOTO_SYSTEM = `You look at a photo of a real, styled party and describe it so we can shop for something very close.
Name it in 2-4 words. Describe it in one sentence a parent would understand.
Palette: 3-5 hex colors you actually see. Signature motif: the one theme element (2-3 words, e.g. "red cherries", "barn and cows").
List the pieces you can see that someone could buy (balloon garland, backdrop, cake stand, cake topper, plates, napkins, banner, centerpieces, neon sign, chair, favors), each in plain shopping words with color and material, e.g. "red and pink balloon garland", "gold three-tier cake stand".
Only what is visible. No brand or character unless clearly printed on the item.`;
const LOOK_FROM_PHOTO_TOOL = {
  name: 'describe_party',
  description: 'The look in this party photo',
  input_schema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      palette: { type: 'array', items: { type: 'string' } },
      signature_motif: { type: 'string' },
      seen: { type: 'array', items: { type: 'string' }, description: 'Buyable pieces visible in the photo' },
    },
    required: ['name', 'description', 'palette', 'signature_motif', 'seen'],
  },
};

module.exports = { fromHtml, readPost, findPosts, isBlog, siteOf, LOOK_FROM_PHOTO_SYSTEM, LOOK_FROM_PHOTO_TOOL };
