// Parse JSON that is still being written (Claude streams a tool's input a
// few characters at a time). Returns everything complete so far, closing
// any open objects/arrays; a value cut off mid-way is left out. Returns
// undefined if nothing usable has arrived yet.
//
//   parsePartialJson('{"a":1,"b":[{"x":"hi"},{"x":"wo')  →  { a: 1, b: [{ x: 'hi' }, {}] }

function parsePartialJson(text) {
  const s = String(text || '');
  const stack = []; // { close: '}' | ']', expect: 'key' | 'value' }
  let inString = false;
  let escaped = false;
  let stringIsValue = false;
  let literal = false; // inside a number / true / false / null
  let cut = null; // { pos, closers }: a point where the text so far is valid once closed

  const closers = () => stack.map((f) => f.close).reverse().join('');
  const mark = (pos) => { cut = { pos, closers: closers() }; };
  const top = () => stack[stack.length - 1];

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') { inString = false; if (stringIsValue) mark(i + 1); }
      continue;
    }
    if (literal && /[,}\]\s]/.test(c)) { literal = false; mark(i); }
    if (c === '"') {
      inString = true;
      const t = top();
      stringIsValue = !t || t.close === ']' || t.expect === 'value';
    } else if (c === '{' || c === '[') {
      stack.push({ close: c === '{' ? '}' : ']', expect: 'key' });
      if (c === '[') stack[stack.length - 1].expect = 'value';
      mark(i + 1);
    } else if (c === '}' || c === ']') {
      stack.pop();
      mark(i + 1);
    } else if (c === ':') {
      if (top()) top().expect = 'value';
    } else if (c === ',') {
      if (top() && top().close === '}') top().expect = 'key';
    } else if (!/\s/.test(c)) {
      literal = true;
    }
  }
  if (literal && !inString) { // a number at the very end may be incomplete; true/false/null are safe once whole
    const tail = s.slice(cut ? cut.pos : 0).match(/(true|false|null)\s*$/);
    if (tail) mark(s.length);
  }
  if (!cut) return undefined;
  try { return JSON.parse(s.slice(0, cut.pos) + cut.closers); } catch { return undefined; }
}

module.exports = { parsePartialJson };
