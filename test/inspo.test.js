// Real parties from blogs: found or pasted, reviewed, shown with credit, and
// turned into a shopping list ("Get this look") from the photo.
process.env.ANTHROPIC_API_KEY = 'sk-test';
process.env.SERPER_API_KEY = 'serper-test';
process.env.FIT_CHECK = 'off';
process.env.ADMIN_TOKEN = 'secret-code';
delete process.env.DATABASE_URL;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { fromHtml, isBlog } = require('../lib/inspo');

const realFetch = global.fetch;
const visionCalls = [];
const page = (title, image, site, author = '') => `<html><head><meta property="og:title" content="${title}"><meta property="og:image" content="${image}"><meta property="og:site_name" content="${site}">${author ? `<meta name="author" content="${author}">` : ''}</head></html>`;
let app, server, base;

before(async () => {
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://google.serper.dev/search')) {
      return new Response(JSON.stringify({ organic: [
        { link: 'https://www.pinterest.com/pin/123', title: 'pin' },
        { link: 'https://sweetblog.com/cherry-shower', title: 'Cherry shower' },
        { link: 'https://sweetblog.com/cherry-two', title: 'Cherry again' },
        { link: 'https://sweetblog.com/cherry-three', title: 'Third from the same blog' },
        { link: 'https://noimage.com/post', title: 'No preview' },
        { link: 'https://www.amazon.com/dp/B0X', title: 'store' },
      ] }), { status: 200 });
    }
    if (u === 'https://sweetblog.com/cherry-shower') return new Response(page('A Very Cherry Baby Shower', '/img/cherry.jpg', 'Sweet Blog', 'Anna Lee'), { status: 200 });
    if (u === 'https://sweetblog.com/cherry-two') return new Response(page('Cherry on Top &amp; Gingham', 'https://sweetblog.com/img/two.jpg', 'Sweet Blog'), { status: 200 });
    if (u === 'https://sweetblog.com/cherry-three') throw new Error('should not read a third post from one blog');
    if (u === 'https://noimage.com/post') return new Response('<title>Nothing</title>', { status: 200 });
    if (u === 'https://myfavorite.blog/cherry-party') return new Response(page('Cherry first birthday', 'https://myfavorite.blog/c.jpg', 'My Favorite'), { status: 200 });
    if (u.startsWith('https://sweetblog.com/img/')) return new Response(Buffer.from([0xff, 0xd8, 0xff]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    if (u.startsWith('https://api.anthropic.com')) {
      const body = JSON.parse(init.body);
      if (body.tools[0].name === 'describe_party') {
        visionCalls.push(body);
        return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 't', name: 'describe_party', input: {
          name: 'Red Gingham Cherry', description: 'Red and pink cherries with gingham and a balloon arch.',
          palette: ['#c0392b', '#f4a6b8', '#ffffff', 'red'], signature_motif: 'red cherries',
          seen: ['red and pink balloon garland', 'red gingham tablecloth', 'cherry cake topper'],
        } }] }), { status: 200 });
      }
    }
    return realFetch(url, init);
  };
  app = require('../server.js');
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
});
after(() => { server.close(); global.fetch = realFetch; });

const call = async (method, path, body, token = 'secret-code') => {
  const r = await realFetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { 'x-admin-token': token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json() };
};

test('a post is read the way a link preview is: its own title, photo, site and author', () => {
  const p = fromHtml(page('A &amp; B party', '/x.jpg', 'Blog', 'Sam'), 'https://blog.com/post');
  assert.deepEqual(p, { url: 'https://blog.com/post', title: 'A & B party', image: 'https://blog.com/x.jpg', site: 'Blog', author: 'Sam' });
  assert.ok(isBlog('https://sweetblog.com/x'));
  assert.ok(!isBlog('https://www.pinterest.com/pin/1') && !isBlog('https://www.amazon.com/dp/1'));
});

test('find photos: blogs only, at most 2 a site, previews read; they wait for review', async () => {
  const r = await call('POST', '/api/admin/inspo/find', { theme: 'cherry' });
  assert.equal(r.status, 200);
  assert.equal(r.json.added, 2, 'two from sweetblog; pinterest, amazon and the post with no photo skipped');
  const pending = (await call('GET', '/api/admin/inspo?status=pending&theme=cherry')).json.posts;
  assert.deepEqual(pending.map((p) => p.title).sort(), ['A Very Cherry Baby Shower', 'Cherry on Top & Gingham']);
  assert.equal(pending[0].image, 'https://sweetblog.com/img/cherry.jpg');
  assert.equal((await call('GET', '/api/inspo?theme=Cherry%20on%20top', null, null)).json.posts.length, 0, 'nothing shows until kept');
  for (const p of pending) await call('POST', `/api/admin/inspo/${p.id}`, { status: 'approved' });
  const shown = (await call('GET', '/api/inspo?theme=Cherry%20on%20top', null, null)).json.posts;
  assert.equal(shown.length, 2, 'users see them under the theme label');
  assert.ok(shown.every((p) => p.url && p.site && p.image), 'always with credit and a link back');
  assert.ok(!('look' in shown[0]) && !('status' in shown[0]));
});

test('a pasted post is your pick: it goes live; stores are refused', async () => {
  const ok = await call('POST', '/api/admin/inspo', { url: 'https://myfavorite.blog/cherry-party', theme: 'cherry' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.post.site, 'My Favorite');
  assert.equal((await call('GET', '/api/inspo?theme=cherry', null, null)).json.posts.length, 3);
  const bad = await call('POST', '/api/admin/inspo', { url: 'https://www.amazon.com/dp/B0X', theme: 'cherry' });
  assert.equal(bad.status, 400);
  assert.equal((await call('POST', '/api/admin/inspo', { url: 'https://myfavorite.blog/cherry-party' })).status, 400, 'needs a theme');
  assert.equal((await call('GET', '/api/admin/inspo')).status, 200);
  assert.equal((await call('GET', '/api/admin/inspo', null, null)).status, 401, 'admin only');
});

test('Get this look: Claude reads the photo once; the look carries what it saw and the credit', async () => {
  const [post] = (await call('GET', '/api/inspo?theme=cherry', null, null)).json.posts;
  const r = await call('POST', `/api/inspo/${post.id}/look`, null, null);
  assert.equal(r.status, 200);
  const d = r.json.direction;
  assert.equal(d.name, 'Red Gingham Cherry');
  assert.deepEqual(d.palette, ['#c0392b', '#f4a6b8', '#ffffff'], 'only real hex colors');
  assert.deepEqual(d.seen, ['red and pink balloon garland', 'red gingham tablecloth', 'cherry cake topper']);
  assert.equal(d.source.url, post.url);
  assert.equal(visionCalls.length, 1);
  assert.equal(visionCalls[0].messages[0].content[0].type, 'image');
  await call('POST', `/api/inspo/${post.id}/look`, null, null);
  assert.equal(visionCalls.length, 1, 'read once, then kept');
});

test('a title with an apostrophe is read whole', () => {
  assert.equal(fromHtml(`<meta property="og:title" content="She's the cherry on top"><meta property="og:image" content="/a.jpg">`, 'https://b.com/p').title, "She's the cherry on top");
});
