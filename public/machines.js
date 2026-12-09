/*
 * machines.js — the app's state machines, made explicit.
 *
 * Pure, DOM-free, dependency-free. Loaded by the browser as a plain <script>
 * (exposes window.PartyMachines) and by Node tests via require().
 *
 * Why: the app's flow used to live in scattered `classList.add('hidden')`
 * calls, closures and loosely shaped objects. Every bug fixed in this
 * refactor came from two pieces of code disagreeing about "where we are".
 * Each machine below is the single source of truth for one such question:
 *
 *   journey   — which full-screen step the user is on (one stage → one surface)
 *   plan      — is the Party Plan ready to design, and what's the theme label
 *   cart      — one canonical cart-line shape + the derived numbers
 *   agent     — the chat agent's turn loop (one request in flight, bounded)
 *   designer  — theme designer request/regen bookkeeping (stale-safe)
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PartyMachines = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ══════════════════════════════════════
  //  Tiny FSM
  // ══════════════════════════════════════

  /**
   * @param {{ id: string, initial: string, states: Object<string, { on?: Object<string, string|function> }> }} def
   *   A transition target may be a function (payload) => stateName, for guarded branches.
   */
  function createMachine(def, initial) {
    let current = initial && def.states[initial] ? initial : def.initial;
    const listeners = new Set();
    const history = [];

    function events() { return Object.keys((def.states[current] || {}).on || {}); }
    function can(event) { return events().includes(event); }

    function send(event, payload) {
      const node = def.states[current];
      let target = node.on && node.on[event];
      if (typeof target === 'function') target = target(payload || {});
      if (!target) return false; // illegal in this state: ignored, caller can check the return
      if (!def.states[target]) throw new Error(`[${def.id}] unknown target "${target}" for ${current} --${event}-->`);
      const from = current;
      current = target;
      history.push({ from, event, to: target, at: Date.now() });
      if (history.length > 50) history.shift();
      listeners.forEach((fn) => fn(current, { from, event, payload }));
      return true;
    }

    // Jump straight to a stage, outside the transition table. Only for
    // restoring a saved party; logged like a transition so history stays honest.
    function reset(to, reason) {
      if (!def.states[to]) throw new Error(`[${def.id}] unknown state "${to}"`);
      const from = current;
      current = to;
      const event = reason || 'RESET';
      history.push({ from, event, to, at: Date.now() });
      if (history.length > 50) history.shift();
      listeners.forEach((fn) => fn(current, { from, event }));
    }

    return {
      id: def.id,
      def,
      get state() { return current; },
      events,
      can,
      send,
      reset,
      history,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    };
  }

  // ══════════════════════════════════════
  //  Journey: home → directing → directions → boarding → board → cart
  // ══════════════════════════════════════
  //
  //  home        "What are we celebrating?" — one line or an occasion chip
  //  asking      2-4 quick tap questions (who, what they're into / the feel,
  //              name & age, where & how many) — each one skippable
  //  directing   waiting for 3 looks (plan details are read from the words)
  //  directions  pick a look by looking at it (3 mini boards)
  //  boarding    the chosen look grows into a full board
  //  board       real products, each with store and price
  //  cart        guests and budget asked here, where they change the total
  //
  //  Guards read from the payload: hasDirections (3 looks in memory),
  //  hasBoard (a board in memory).

  const JOURNEY = {
    id: 'journey',
    initial: 'home',
    states: {
      home:       { on: { ASK: 'asking', DESCRIBE: 'directing', OPEN_CART: 'cart' } },
      asking:     { on: { DESCRIBE: 'directing', BACK: (p) => (p.hasDirections ? 'directions' : 'home') } },
      directing:  { on: { DIRECTIONS_READY: 'directions', FAILED: 'directions', BACK: 'home' } },
      directions: { on: { BACK: 'home', DESCRIBE: 'directing', ASK: 'asking', PICK: 'boarding', OPEN_CART: 'cart' } },
      boarding:   { on: { BOARD_READY: 'board', FAILED: 'board', BACK: (p) => (p.hasDirections ? 'directions' : 'home') } },
      board:      { on: { BACK: (p) => (p.hasDirections ? 'directions' : 'home'), DESIGN_BOARD: 'boarding', ADD_TO_CART: 'cart', OPEN_CART: 'cart', DESCRIBE: 'directing' } },
      cart:       { on: { BACK: (p) => (p.hasBoard ? 'board' : 'home'), CHECKOUT: 'home', HOME: 'home', DESCRIBE: 'directing' } },
    },
  };

  // Which DOM surface each stage shows. Exactly one is visible at a time.
  const STAGE_SURFACE = {
    home: 'landing-overlay',
    asking: 'ask-screen',
    directing: 'directions-screen',
    directions: 'directions-screen',
    boarding: 'board-screen',
    board: 'board-screen',
    cart: 'cart-screen',
  };

  // Human/agent-readable description of each stage.
  const STAGE_DESCRIPTION = {
    home: 'telling us what they are celebrating',
    asking: 'answering a few quick questions (who it is for, what they are into or the feel, where and how many)',
    directing: 'waiting while 3 looks are put together',
    directions: 'choosing between 3 looks (each a small board of real products)',
    boarding: 'waiting while the chosen look grows into a full board of real products',
    board: 'browsing a mood board of real products (each with its store and price)',
    cart: 'reviewing their cart (guests, quantities, budget, checkout)',
  };

  // Transient stages can't survive a reload (their inputs live in memory).
  // Resume to the nearest stage whose inputs are persisted.
  function resumeStage(saved, persisted) {
    const p = persisted || {};
    const hasCart = !!(p.partyBucket && p.partyBucket.length);
    const hasBoard = !!(p.board && p.board.picks && p.board.picks.length);
    const hasDirections = !!(p.directions && p.directions.looks && p.directions.looks.length);
    switch (saved) {
      case 'cart': return hasCart ? 'cart' : (hasBoard ? 'board' : (hasDirections ? 'directions' : 'home'));
      case 'board':
      case 'boarding': return hasBoard ? 'board' : (hasDirections ? 'directions' : 'home');
      case 'directions':
      case 'directing':
      case 'asking': return hasDirections ? 'directions' : 'home';
      default: return 'home';
    }
  }

  function createJourney(initial) { return createMachine(JOURNEY, initial); }

  // ══════════════════════════════════════
  //  Quick questions — what we need to know before showing looks
  // ══════════════════════════════════════
  //
  //  answers: { occasion, who, into, feel, name, age, where, size }
  //  Which questions come next depends on the answers so far. Every question
  //  can be skipped (its answer becomes 'skip'). Wording never assumes the
  //  person's gender or relationship.

  // Presets for occasion chips (the user's own words stay as the occasion).
  const OCCASION_DEFAULTS = {
    '1st birthday': { who: 'one', age: 1 }, // typed or from an older party
  };

  const QUESTIONS = {
    who: {
      title: "Who's it for?",
      options: [
        { label: 'Turning 1 🎂', value: 'one' },
        { label: 'Little one (2–4)', value: 'little' },
        { label: 'Kid (5–12)', value: 'kid' },
        { label: 'Teen', value: 'teen' },
        { label: 'Grown-up', value: 'adult' },
      ],
    },
    into: {
      title: 'What are they into right now?',
      options: ['Dinosaurs', 'Unicorns', 'Space', 'Trucks & cars', 'Animals', 'Princesses', 'Superheroes', 'Mermaids', 'Paw Patrol', 'Bluey', 'Frozen', 'Sports']
        .map((l) => ({ label: l, value: l })).concat([{ label: 'Not sure, surprise me', value: 'surprise' }]),
      free: 'Something else…',
    },
    // A theme we carry (chips filled in by the app from what's stocked), typed, or Help me pick.
    theme: { title: 'Do you have a theme in mind?', themes: true, free: 'Type a theme, e.g. cherry, Bluey, boho' },
    when: {
      title: 'When is the party?',
      months: true, // the next 12 months, filled in by monthOptions()
    },
    intoAdult: {
      title: 'What are they into?',
      options: ['Golf', 'Sports', 'Travel', 'Music', 'Gardening', 'Wine & food', 'Movies']
        .map((l) => ({ label: l, value: l })).concat([{ label: 'Not sure', value: 'surprise' }]),
      free: 'Something else…',
    },
    pick: { title: 'Themes that fit', themes: true, cards: true },
    star: { title: "Who's the star?", form: ['name', 'age'] },
    where: {
      title: 'Where, and about how many?',
      form: ['where', 'size'],
      whereOptions: [
        { label: 'Home, indoors', value: 'indoor' },
        { label: 'Backyard / outdoors', value: 'outdoor' },
        { label: 'A venue', value: 'venue' },
      ],
      sizeOptions: [
        { label: 'Under 15', value: 10 },
        { label: '15–30', value: 25 },
        { label: '30–50', value: 40 },
        { label: '50+', value: 60 },
      ],
    },
  };

  // Some interests are a family; ask which one, so the looks can use the
  // real character (official supplies) or stay character-free.
  const WHICH = {
    Superheroes: {
      title: 'Any superhero in particular?',
      options: ['Spider-Man', 'Batman', 'Avengers', 'Iron Man', 'Captain America', 'Wonder Woman', 'Hulk', 'Transformers', 'Superman', 'Black Panther']
        .map((l) => ({ label: l, value: l }))
        .concat([{ label: 'A mix of heroes', value: 'mix' }, { label: 'Our own hero, no characters', value: 'own' }]),
      free: 'Someone else…',
    },
  };
  const grownUp = (a) => a.who === 'adult' || (!a.who && !/kid|child/i.test(a.occasion || ''));
  const questionFor = (key, a = {}) => {
    if (key === 'which') return WHICH[a.into];
    if (key === 'into') return grownUp(a) ? QUESTIONS.intoAdult : QUESTIONS.into;
    if (key === 'when') return { ...QUESTIONS.when, options: monthOptions() };
    if (key === 'pick') return { ...QUESTIONS.pick, title: `Themes that fit ${partyPhrase(a)}` };
    return QUESTIONS[key];
  };

  // "Leo's 1st birthday", "a kid's birthday", "a bridal shower in March".
  function partyPhrase(a = {}) {
    const name = real(a.name) ? String(a.name).trim() : '';
    const month = real(a.when) ? MONTH_NAMES[a.when - 1] : '';
    let what;
    if (isBirthday(a)) {
      const first = a.who === 'one' || Number(a.age) === 1;
      const base = first ? '1st birthday' : 'birthday';
      if (name) what = `${name}'s ${base}`;
      else if (first) what = 'a 1st birthday';
      else what = { little: "a little one's birthday", kid: "a kid's birthday", teen: "a teen's birthday", adult: 'a grown-up birthday' }[a.who] || 'a birthday';
    } else {
      const occ = String(real(a.occasion) ? a.occasion : 'party').toLowerCase();
      what = name ? `${name}'s ${occ}` : `${/^[aeiou]/.test(occ) ? 'an' : 'a'} ${occ}`;
    }
    return month ? `${what} in ${month}` : what;
  }
  const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const chosenTheme = (a) => (real(a.theme) && a.theme !== 'help' ? a.theme : null);

  const isBirthday = (a) => /birthday/i.test(a.occasion || '');
  const answered = (a, k) => a[k] != null && a[k] !== '';

  // The questions still to ask, in order.
  //   who (birthdays) → theme: one we carry, typed, or "Help me pick" →
  //   when → what they're into (birthdays past 1) → which hero → theme cards
  //   → name & age → where & how many
  function questionsFor(a) {
    const q = [];
    const bday = isBirthday(a);
    if (bday && !answered(a, 'who')) { q.push('who', 'theme'); return q.concat(rest(a, bday)); }
    if (!answered(a, 'theme')) q.push('theme');
    else if (a.theme === 'help') {
      if (!answered(a, 'when')) q.push('when');
      if (bday && a.who !== 'one' && a.age !== 1 && !answered(a, 'into')) q.push('into');
      if (WHICH[a.into] && !answered(a, 'which')) q.push('which');
      q.push('pick');
    }
    return q.concat(rest(a, bday));
  }
  function rest(a, bday) {
    const q = [];
    const named = bday || /retire|graduat|anniversar/i.test(a.occasion || '');
    if (named && !answered(a, 'name') && !answered(a, 'star')) q.push('star');
    if (!answered(a, 'where') && !answered(a, 'size')) q.push('where');
    return q;
  }

  // The next 12 months, starting this one: [{ label: 'Dec', value: 12 }, …]
  function monthOptions(today = new Date()) {
    const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const out = [];
    for (let k = 0; k < 12; k++) { const m = (today.getMonth() + k) % 12; out.push({ label: names[m], value: m + 1 }); }
    return out.concat([{ label: 'Not sure yet', value: 'surprise' }]);
  }

  // The 15th of the next time that month comes round, as YYYY-MM-DD.
  function dateOfMonth(month, today = new Date()) {
    const m = parseInt(month, 10);
    if (!(m >= 1 && m <= 12)) return null;
    const y = today.getFullYear() + (m - 1 < today.getMonth() ? 1 : 0);
    return `${y}-${String(m).padStart(2, '0')}-15`;
  }

  // Apply one answer; 'skip' records that the question was seen.
  function answer(a, key, value) {
    const next = { ...a };
    if (key === 'star') { Object.assign(next, { star: 'done' }, value || {}); return next; }
    if (key === 'where') { Object.assign(next, value || { where: 'skip', size: 'skip' }); if (!answered(next, 'where')) next.where = 'skip'; return next; }
    if (key === 'pick') { next.theme = value == null ? 'skip' : value; return next; }
    next[key] = value == null ? 'skip' : value;
    if (key === 'who' && value === 'one') next.age = 1;
    return next;
  }

  function startAnswers(occasion) {
    const label = String(occasion || '').trim();
    return { occasion: label, ...(OCCASION_DEFAULTS[label] || {}) };
  }

  const WHO_WORDS = { one: 'turning 1', little: 'a little one', kid: 'a kid', teen: 'a teen', adult: 'a grown-up' };
  const real = (v) => v != null && v !== '' && v !== 'skip' && v !== 'surprise';

  // A plain description for the planner, built only from what was said.
  function whichWords(a) {
    if (a.which === 'mix') return ' (a mix of heroes)';
    if (a.which === 'own') return ' (our own hero look, no licensed characters)';
    return real(a.which) ? `, especially ${a.which}` : '';
  }

  function describeAnswers(a) {
    const parts = [];
    let head = a.occasion || 'A party';
    if (real(a.name)) head += ` for ${a.name}`;
    if (real(a.age)) head += `, turning ${a.age}`;
    else if (real(a.who)) head += ` (${WHO_WORDS[a.who]})`;
    parts.push(head);
    if (chosenTheme(a)) parts.push(`Theme: ${chosenTheme(a)}`);
    if (real(a.into)) parts.push(`Into: ${a.into}${whichWords(a)}`);
    if (real(a.when) && MONTH_NAMES[a.when - 1]) parts.push(`In ${MONTH_NAMES[a.when - 1]}`);
    if (real(a.feel)) parts.push(`Feel: ${a.feel}`);
    if (real(a.where)) parts.push({ indoor: 'At home, indoors', outdoor: 'Backyard / outdoors', venue: 'At a venue' }[a.where] || a.where);
    if (real(a.size)) parts.push(`About ${a.size} people`);
    return parts.join('. ') + '.';
  }

  // Plan fields we can fill straight from the answers.
  function planFromAnswers(a) {
    const p = {};
    if (real(a.occasion)) p.eventType = /birthday/i.test(a.occasion) ? 'Birthday' : a.occasion;
    if (real(a.name)) p.honoreeName = a.name;
    if (real(a.age)) p.honoreeAge = parseInt(a.age, 10) || null;
    if (real(a.size)) p.guestCount = parseInt(a.size, 10) || null;
    if (a.where === 'indoor' || a.where === 'outdoor') p.setting = a.where;
    if (chosenTheme(a)) p.themePreference = chosenTheme(a);
    else if (real(a.into)) p.themePreference = real(a.which) && !['mix', 'own'].includes(a.which) ? a.which : a.into;
    else if (real(a.feel)) p.themePreference = a.feel;
    if (real(a.when) && dateOfMonth(a.when)) p.partyDate = dateOfMonth(a.when);
    return p;
  }

  // "Because you said" chips: [{ key, label }] — tap one to change it.
  function answerChips(a) {
    const out = [];
    if (real(a.occasion)) out.push({ key: 'occasion', label: a.occasion });
    if (real(a.age)) out.push({ key: 'star', label: `${real(a.name) ? a.name + ', ' : ''}turning ${a.age}` });
    else if (real(a.name)) out.push({ key: 'star', label: a.name });
    if (real(a.who) && !real(a.age)) out.push({ key: 'who', label: WHO_WORDS[a.who] });
    if (chosenTheme(a)) out.push({ key: 'theme', label: chosenTheme(a) });
    else if (real(a.into)) out.push({ key: 'into', label: real(a.which) && !['mix', 'own'].includes(a.which) ? a.which : a.into });
    if (real(a.when) && MONTH_NAMES[a.when - 1]) out.push({ key: 'theme', label: MONTH_NAMES[a.when - 1] });
    if (real(a.feel)) out.push({ key: 'feel', label: a.feel });
    if (real(a.where)) out.push({ key: 'where', label: { indoor: 'indoors', outdoor: 'outdoors', venue: 'at a venue' }[a.where] || a.where });
    if (real(a.size)) out.push({ key: 'where', label: `~${a.size} people` });
    return out;
  }

  // ══════════════════════════════════════
  //  My Parties — each celebration saved on its own
  // ══════════════════════════════════════
  //
  //  The app works on one party at a time (the "working copy": partyPlan,
  //  directions, board, partyBucket, stage, savedLooks). Every save also files
  //  a snapshot of it in `parties`, so switching parties is: file the current
  //  one, copy the other in.

  const PARTY_FIELDS = ['partyPlan', 'answers', 'directions', 'board', 'partyBucket', 'stage', 'savedLooks'];

  function emptyParty() {
    return { partyPlan: emptyPlan(), answers: {}, directions: null, board: null, partyBucket: [], stage: 'home', savedLooks: [] };
  }

  function partyHasContent(p) {
    return !!(p && ((p.directions && p.directions.looks && p.directions.looks.length)
      || (p.board && p.board.picks && p.board.picks.length)
      || (p.partyBucket && p.partyBucket.length)
      || (p.savedLooks && p.savedLooks.length)));
  }

  // Where a party picks up again: the stage it was left in, but never Home —
  // walking back to Home to start another party doesn't mean this one is done.
  function partyStage(d) {
    if (d.stage && d.stage !== 'home') return d.stage;
    if (d.partyBucket && d.partyBucket.length) return 'cart';
    if (d.board && d.board.picks && d.board.picks.length) return 'board';
    if (d.directions && d.directions.looks && d.directions.looks.length) return 'directions';
    return 'home';
  }

  function snapshotParty(d, now) {
    const snap = { id: d.currentPartyId, updatedAt: now || Date.now() };
    PARTY_FIELDS.forEach((k) => { snap[k] = d[k] == null ? emptyParty()[k] : JSON.parse(JSON.stringify(d[k])); });
    snap.stage = partyStage(d);
    return snap;
  }

  // Newest first; replaces the party with the same id.
  function upsertParty(list, snap) {
    return [snap, ...(list || []).filter((p) => p.id !== snap.id)].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  function ordinal(n) {
    const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  // "Maya's 5th" · "Dad's Retirement" · "Baby shower" · what they typed · the look's name
  function partyTitle(p) {
    const plan = (p && p.partyPlan) || {};
    const name = plan.honoreeName && String(plan.honoreeName).trim();
    const age = parseInt(plan.honoreeAge, 10);
    if (name && age > 0 && (!plan.eventType || /birthday/i.test(plan.eventType))) return `${name}'s ${ordinal(age)}`;
    if (name) return `${name}'s ${plan.eventType || 'party'}`;
    if (plan.eventType) return plan.eventType;
    const text = p && p.directions && p.directions.text;
    if (text) return text.length > 40 ? text.slice(0, 39) + '…' : text;
    if (p && p.board && p.board.theme && p.board.theme.name) return p.board.theme.name;
    return 'Untitled party';
  }

  // One line on where it stands, e.g. "6 items in cart · $79.00"
  function partyStatus(p) {
    const n = (p.partyBucket || []).length;
    if (n) return `${n} item${n === 1 ? '' : 's'} in cart · $${subtotal(p.partyBucket).toFixed(2)}`;
    const k = p.board && p.board.picks ? p.board.picks.filter((x) => x.product).length : 0;
    if (k) return `${(p.board.theme && p.board.theme.name) || 'Board'} · ${k} products`;
    const saved = (p.savedLooks || []).length;
    if (p.directions && p.directions.looks && p.directions.looks.length) return `Picking a look${saved ? ` · ${saved} saved` : ''}`;
    return saved ? `${saved} saved look${saved === 1 ? '' : 's'}` : 'Just started';
  }

  // ══════════════════════════════════════
  //  Plan
  // ══════════════════════════════════════

  function emptyPlan() {
    return { eventType: null, budget: null, guestCount: null, setting: null, themePreference: null, theme: null,
      honoreeName: null, honoreeAge: null, partyDate: null };
  }

  // What the user calls their theme: the designed one if any, else what they asked for.
  function themeLabel(plan) {
    if (!plan) return null;
    const t = plan.theme;
    if (t) return typeof t === 'string' ? t : (t.name || plan.themePreference || null);
    return plan.themePreference || null;
  }

  // The text we send to the theme designer.
  function themeRequest(plan) {
    if (!plan) return '';
    return plan.themePreference || (plan.theme && (plan.theme.name || plan.theme)) || '';
  }

  function planReadiness(plan) {
    const missing = [];
    if (!plan || !plan.eventType) missing.push('party type');
    if (!themeLabel(plan)) missing.push('theme');
    return { ready: missing.length === 0, missing };
  }

  /**
   * Merge fields into the plan. A designed theme is derived from (eventType,
   * themePreference); changing either invalidates it so nothing shows a stale name.
   * @returns {{ plan, changed: string[], invalidatedTheme: boolean }}
   */
  function applyPlanUpdate(plan, fields) {
    const next = { ...emptyPlan(), ...(plan || {}) };
    const changed = [];
    for (const k of ['eventType', 'budget', 'guestCount', 'setting', 'themePreference', 'honoreeName', 'honoreeAge', 'partyDate']) {
      if (fields[k] != null && fields[k] !== next[k]) { next[k] = fields[k]; changed.push(k); }
    }
    const invalidatedTheme = !!next.theme && (changed.includes('eventType') || changed.includes('themePreference'));
    if (invalidatedTheme) next.theme = null;
    return { plan: next, changed, invalidatedTheme };
  }

  // ══════════════════════════════════════
  //  Cart: one canonical line shape
  // ══════════════════════════════════════
  //
  //  { id, item_name, bucket, quantity, pack_size, reason,
  //    product: { title, retailer, link, price, thumbnail } }

  let idSeq = 0;
  function newId() { return Date.now().toString(36) + (idSeq++).toString(36) + Math.random().toString(36).slice(2, 6); }

  // Accepts the canonical shape, a Shopper pick, or the legacy checkout shape
  // ({ name, price, store, url, image }) and returns a canonical line.
  function normalizeLine(l) {
    if (!l) return null;
    const p = l.product || {};
    const legacy = !l.product;
    return {
      id: l.id || newId(),
      item_name: l.item_name || l.name || p.title || 'Item',
      bucket: l.bucket || 'accent_decor',
      quantity: Math.max(1, Number(l.quantity) || 1),
      pack_size: l.pack_size || null,
      reason: l.reason || '',
      product: {
        title: (legacy ? l.name : p.title) || l.item_name || '',
        retailer: (legacy ? (l.store || l.retailer) : p.retailer) || '',
        link: (legacy ? l.url : p.link) || '',
        price: Number(legacy ? l.price : p.price) || 0,
        thumbnail: (legacy ? l.image : p.thumbnail) || '',
      },
    };
  }

  // Per-guest items (plates, cups, napkins, favor bags) carry a pack size;
  // once we know the guest count, buy enough packs. Others keep their quantity.
  function scaleForGuests(lines, guests) {
    const g = parseInt(guests, 10);
    if (!(g > 0)) return lines;
    return lines.map((l) => (l.pack_size > 0 ? { ...l, quantity: Math.max(1, Math.ceil(g / l.pack_size)) } : l));
  }

  function normalizeCart(lines) { return (Array.isArray(lines) ? lines : []).map(normalizeLine).filter(Boolean); }

  function lineTotal(l) { return (l.product.price || 0) * (l.quantity || 1); }
  function subtotal(lines) { return +(lines || []).reduce((s, l) => s + lineTotal(l), 0).toFixed(2); }

  // Shape expected by /api/checkout/* (server unchanged).
  function toCheckoutItems(lines) {
    return (lines || []).map((l) => ({
      id: l.id, name: l.product.title || l.item_name, price: l.product.price || 0,
      store: l.product.retailer || 'Google Shopping', bucket: l.bucket, quantity: l.quantity || 1,
      url: l.product.link || '', image: l.product.thumbnail || '',
    }));
  }

  function findLineByName(lines, name) {
    const q = String(name || '').toLowerCase();
    if (!q) return -1;
    return (lines || []).findIndex((l) =>
      (l.item_name || '').toLowerCase().includes(q) || (l.product.title || '').toLowerCase().includes(q));
  }

  function budgetStatus(lines, budget) {
    const s = subtotal(lines);
    if (!budget) return { subtotal: s, budget: null, state: 'no_budget', delta: 0 };
    return { subtotal: s, budget, state: s > budget ? 'over' : 'within', delta: +Math.abs(budget - s).toFixed(2) };
  }

  // ══════════════════════════════════════
  //  Agent loop: idle ⇄ thinking (bounded, one request in flight)
  // ══════════════════════════════════════

  const MAX_AGENT_TURNS = 5;

  const AGENT = {
    id: 'agent',
    initial: 'idle',
    states: {
      idle:     { on: { SEND: 'thinking' } },
      thinking: { on: { DONE: 'idle', ERROR: 'idle' } },
    },
  };
  function createAgent() { return createMachine(AGENT); }

  // Append a message keeping roles strictly alternating (the Messages API
  // contract). Same-role neighbours are merged into one content array.
  function toBlocks(content) {
    if (Array.isArray(content)) return content;
    return [{ type: 'text', text: String(content) }];
  }
  function pushMessage(messages, role, content) {
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      if (typeof last.content === 'string' && typeof content === 'string') last.content = last.content + '\n' + content;
      else {
        // tool_result blocks must come first in a user turn
        const merged = [...toBlocks(last.content), ...toBlocks(content)];
        merged.sort((a, b) => (b.type === 'tool_result') - (a.type === 'tool_result'));
        last.content = merged;
      }
    } else {
      messages.push({ role, content });
    }
    return messages;
  }

  // Rebuild API context from the persisted, text-only transcript.
  function messagesFromTranscript(history) {
    const msgs = [];
    for (const m of history || []) {
      if (!m || !m.text || (m.role !== 'user' && m.role !== 'assistant')) continue;
      if (msgs.length === 0 && m.role !== 'user') continue; // must start with user
      pushMessage(msgs, m.role, m.text);
    }
    return msgs;
  }

  // ══════════════════════════════════════
  //  Theme designer bookkeeping
  // ══════════════════════════════════════

  const MAX_REGENERATIONS = 3;
  const FACETS = ['backdrop', 'table', 'accent'];

  function normalizeKey(s) { return String(s || '').toLowerCase().trim().replace(/\s+/g, ' '); }

  function createDesigner() {
    const regenUsed = {};
    const d = {
      status: 'idle',          // idle | loading | ready | error
      req: 0,                  // bumped on every new request; async results carry it
      pref: '',
      theme: null, key: null, cached: false, saved: false,
      facets: {},              // facet → { status: loading|ready|failed, images: [], prompt }
      chosen: {},              // facet → url

      begin(pref) {
        d.req += 1;
        d.status = 'loading';
        d.pref = pref || '';
        d.theme = null; d.key = null; d.cached = false; d.saved = false;
        d.facets = {}; d.chosen = {};
        return d.req;
      },
      isCurrent(token) { return token === d.req; },
      cancel() { d.req += 1; if (d.status === 'loading') d.status = 'idle'; },
      regensLeft(pref) { return Math.max(0, MAX_REGENERATIONS - (regenUsed[normalizeKey(pref ?? d.pref)] || 0)); },
      useRegen(pref) { const k = normalizeKey(pref ?? d.pref); regenUsed[k] = (regenUsed[k] || 0) + 1; return d.regensLeft(pref); },
      canAccept() { return d.status === 'ready' && FACETS.every((f) => !d.facets[f] || d.chosen[f]) && Object.keys(d.chosen).length > 0; },
    };
    return d;
  }

  return {
    createMachine,
    QUESTIONS, WHICH, questionFor, questionsFor, monthOptions, dateOfMonth, chosenTheme, partyPhrase, answer, startAnswers, describeAnswers, planFromAnswers, answerChips,
    PARTY_FIELDS, emptyParty, partyHasContent, snapshotParty, upsertParty, partyTitle, partyStatus,
    JOURNEY, STAGE_SURFACE, STAGE_DESCRIPTION, resumeStage, createJourney,
    emptyPlan, themeLabel, themeRequest, planReadiness, applyPlanUpdate,
    normalizeLine, normalizeCart, scaleForGuests, lineTotal, subtotal, toCheckoutItems, findLineByName, budgetStatus,
    MAX_AGENT_TURNS, AGENT, createAgent, pushMessage, messagesFromTranscript,
    MAX_REGENERATIONS, FACETS, createDesigner,
  };
});
