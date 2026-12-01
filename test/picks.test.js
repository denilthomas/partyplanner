// Your own picks: paste links, we read the listing (or find it by search
// when the store blocks us), tag it, and keep it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readLink, linksIn, storeOf, fromHtml, asinOf, slugWords } = require('../lib/picks');

test('links are pulled out of whatever was pasted', () => {
  const text = 'Check this https://www.amazon.com/Cherry-Cupcake-Stand/dp/B0ABCDEFGH/ref=sr_1_3?keywords=x, and https://a.co/d/9xYz12. Also https://www.etsy.com/listing/123/cherry-banner';
  assert.deepEqual(linksIn(text), ['https://www.amazon.com/Cherry-Cupcake-Stand/dp/B0ABCDEFGH/ref=sr_1_3?keywords=x', 'https://a.co/d/9xYz12', 'https://www.etsy.com/listing/123/cherry-banner']);
  assert.equal(storeOf('https://a.co/d/9xYz12'), 'Amazon');
  assert.equal(storeOf('https://www.etsy.com/listing/1'), 'Etsy');
  assert.equal(asinOf('https://www.amazon.com/Cherry-Cupcake-Stand/dp/B0ABCDEFGH/ref=x'), 'B0ABCDEFGH');
  assert.equal(slugWords('https://www.amazon.com/Cherry-Cupcake-Stand/dp/B0ABCDEFGH'), 'Cherry Cupcake Stand');
});

test('a readable page gives title, sharp photo and price', async () => {
  const html = '<html><head><meta property="og:title" content="Cherry Banner &amp; Garland"><meta property="og:image" content="https://i.etsystatic.com/big.jpg"><meta property="product:price:amount" content="18.50"></head></html>';
  assert.deepEqual(fromHtml(html), { title: 'Cherry Banner & Garland', image: 'https://i.etsystatic.com/big.jpg', price: 18.5 });
  const amazon = '<span id="productTitle"> Red Cherry Cupcake Toppers 24 pcs </span><img data-old-hires="https://m.media-amazon.com/hi.jpg"><span class="a-offscreen">$7.99</span>';
  assert.deepEqual(fromHtml(amazon), { title: 'Red Cherry Cupcake Toppers 24 pcs', image: 'https://m.media-amazon.com/hi.jpg', price: 7.99 });
  assert.equal(fromHtml('<title>Robot Check</title> captcha'), null);
  const r = await readLink('https://www.etsy.com/listing/1/x', { fetchFn: async () => new Response(html, { status: 200 }) });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'page');
  assert.equal(r.product.store, 'Etsy');
});

test('Amazon blocks the page: the same listing is found by search, link cleaned to /dp/ASIN', async () => {
  const blocked = async () => Object.assign(new Response('<title>Robot Check</title>captcha', { status: 503 }), {});
  const searches = [];
  const searchProducts = async (q) => {
    searches.push(q);
    return [
      { name: 'Other thing', url: 'https://www.amazon.com/dp/B000000000', retailer: 'Amazon', image: 'https://x/other.jpg', price: 3 },
      { name: 'Cherry Cupcake Stand 3 Tier', url: 'https://www.amazon.com/Cherry-Cupcake-Stand/dp/B0ABCDEFGH', retailer: 'Amazon', image: 'https://x/stand.jpg', price: 24.99 },
    ];
  };
  const r = await readLink('https://www.amazon.com/Cherry-Cupcake-Stand/dp/B0ABCDEFGH/ref=sr_1_3?keywords=cherry', { fetchFn: blocked, searchProducts });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'search');
  assert.deepEqual(r.product, { store: 'Amazon', link: 'https://www.amazon.com/dp/B0ABCDEFGH', title: 'Cherry Cupcake Stand 3 Tier', image: 'https://x/stand.jpg', price: 24.99 });
  assert.equal(searches[0], 'Cherry Cupcake Stand Amazon');
});

test('nothing readable, nothing found: a clear reason', async () => {
  const r = await readLink('https://www.amazon.com/s?k=cherry', { fetchFn: async () => { throw new Error('blocked'); }, searchProducts: async () => [] });
  assert.equal(r.ok, false);
  assert.match(r.error, /full product link/);
});

test('a page about a different product than the link asked for is never read as it', async () => {
  const other = '<link rel="canonical" href="https://www.amazon.com/x/dp/B0OTHER000"><span id="productTitle">Yoga leggings</span><img data-old-hires="https://x/y.jpg"><span class="a-offscreen">$32.00</span>';
  const r = await readLink('https://www.amazon.com/Cherry-Napkins/dp/B0CHERRY01', { fetchFn: async () => new Response(other, { status: 200 }), searchProducts: async () => [{ name: 'Cherry Napkins 50ct', url: 'https://www.amazon.com/dp/B0CHERRY01', retailer: 'Amazon', image: 'https://x/n.jpg', price: 6 }] });
  assert.equal(r.via, 'search');
  assert.equal(r.product.title, 'Cherry Napkins 50ct');
});

test('a short Amazon link we can\'t follow: no guess, and how to fix it', async () => {
  const r = await readLink('https://a.co/d/0fWvJMmW', { fetchFn: async () => { throw new Error('blocked'); }, searchProducts: async () => [] });
  assert.equal(r.ok, false);
  assert.match(r.error, /copy the full amazon\.com link/);
});

test('a bare /dp/ link Amazon won\'t show us: looked up by its product code, then matched in shopping', async () => {
  const blocked = async () => new Response('<title>Robot Check</title>captcha', { status: 503 });
  const lookupAsin = async (asin) => (asin === 'B0GFYT8LY5' ? { title: 'Cherry Cupcake Toppers 24 Pcs Red Gingham', image: 'https://m.media-amazon.com/c.jpg', price: 0 } : null);
  const searchProducts = async (q) => (/Cherry Cupcake Toppers/.test(q) ? [{ name: 'Cherry Cupcake Toppers 24 Pcs Red Gingham', url: 'https://www.amazon.com/dp/B0GFYT8LY5', retailer: 'Amazon', image: 'https://x/c.jpg', price: 7.99 }] : []);
  const long = 'https://www.amazon.com/dp/B0GFYT8LY5?lv=shuf&rsd=VN70&social_share=cm_sw_r&ref_=x&plpRedirect=mhFallback';
  const r = await readLink(long, { fetchFn: blocked, searchProducts, lookupAsin });
  assert.equal(r.ok, true);
  assert.equal(r.product.link, 'https://www.amazon.com/dp/B0GFYT8LY5');
  assert.equal(r.product.price, 7.99);
  // shopping can't find it: Google's photo and title of that exact code still work
  const r2 = await readLink(long, { fetchFn: blocked, searchProducts: async () => [], lookupAsin });
  assert.deepEqual([r2.ok, r2.via, r2.product.title, r2.partial], [true, 'lookup', 'Cherry Cupcake Toppers 24 Pcs Red Gingham', true]);
});
