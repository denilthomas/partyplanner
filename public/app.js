(function () {
  'use strict';

  // ══════════════════════════════════════
  //  DATA LAYER
  // ══════════════════════════════════════

  // All state machines live in machines.js (pure, unit-tested). See that file
  // for the journey / plan / cart / agent / designer definitions.
  const M = window.PartyMachines;
  const emptyPlan = M.emptyPlan;

  // Persisted shape (localStorage 'partyplanner'):
  //   partyPlan       — see M.emptyPlan()
  //   partyBucket     — canonical cart lines, see M.normalizeLine()
  //   chatHistory     — [{ role, text }] transcript
  //   extractedItems  — pieces found in photos the user uploaded in chat
  //   directions      — { text, looks: [{ name, description, palette, signature_motif, picks }] }
  //   board           — { theme, picks, removed, direction } — the chosen look, grown to a full board
  //   savedLooks      — looks the user hearted (kept when new looks come in)
  //   parties         — every party, filed (see M.snapshotParty); currentPartyId is the one open
  //   stage           — last journey stage (resumed via M.resumeStage)
  function loadData() {
    const defaults = {
      partyPlan: emptyPlan(),
      partyBucket: [],
      chatHistory: [],
      extractedItems: [],
      inspirationUrls: [],
      stage: 'home',
      savedLooks: [],
      answers: {},
      parties: [],
      currentPartyId: null,
    };
    try {
      const raw = localStorage.getItem('partyplanner');
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      return {
        ...defaults, ...parsed,
        partyPlan: { ...emptyPlan(), ...(parsed.partyPlan || {}) },
        partyBucket: M.normalizeCart(parsed.partyBucket), // migrates legacy line shapes
      };
    } catch { return defaults; }
  }

  // Every save also files the open party in My Parties (once it has something in it).
  function saveData(d) {
    if (d.parties && M.partyHasContent(d)) {
      if (!d.currentPartyId) d.currentPartyId = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      d.parties = M.upsertParty(d.parties, M.snapshotParty(d));
    }
    try { localStorage.setItem('partyplanner', JSON.stringify(d)); } catch (e) { console.warn('[partyplanner] save failed', e); }
  }

  let data = loadData();

  // ══════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════

  const state = {
    apiMessages: M.messagesFromTranscript(data.chatHistory), // agent memory survives reload
    manifest: { themes: [] },
    inspirationUrls: [],
    extractedItems: data.extractedItems || [],
    sheetState: 'collapsed',  // collapsed | half | full
    sheetMode: 'browse',      // browse | checkout | results
    chatOpen: false,
  };

  const journey = M.createJourney(M.resumeStage(data.stage, data));
  const agent = M.createAgent();

  // ══════════════════════════════════════
  //  DOM REFS
  // ══════════════════════════════════════

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  const landingOverlay = $('#landing-overlay');
  const bottomSheet = $('#bottom-sheet');
  const sheetHandle = $('#sheet-handle');
  const sheetThemeName = $('#sheet-theme-name');
  const sheetItemCount = $('#sheet-item-count');
  const sheetBuckets = $('#sheet-buckets');
  const sheetBody = $('#sheet-body');
  const sheetItemsList = $('#sheet-items-list');
  const planCard = $('#plan-card');
  const sheetProducts = $('#sheet-products');
  const sheetCheckout = $('#sheet-checkout');
  const sheetFooter = $('#sheet-footer');
  const bucketTotalPrice = $('#bucket-total-price');
  const bucketCheckoutBtn = $('#bucket-checkout-btn');
  const bucketCountBadge = $('#bucket-count-badge');
  const chatDrawer = $('#chat-drawer');
  const chatDrawerBackdrop = $('#chat-drawer-backdrop');
  const chatMessages = $('#chat-messages');
  const chatInput = $('#chat-input');
  const chatSendBtn = $('#chat-send-btn');
  const chatOpenBtn = $('#chat-open-btn');
  const chatDrawerClose = $('#chat-drawer-close');
  const chatUploadBtn = $('#chat-upload-btn');
  const chatUploadInput = $('#chat-upload-input');
  const chatImagePreview = $('#chat-image-preview');
  const zoomModal = $('#zoom-modal');
  const zoomModalClose = $('#zoom-modal-close');
  const zoomModalImageWrap = $('#zoom-modal-image-wrap');
  const zoomModalLabel = $('#zoom-modal-label');
  const contextMenu = $('#context-menu');
  const settingsBtn = $('#settings-btn');
  const settingsForm = $('#settings-form');
  const bucketBadgeBtn = $('#bucket-badge-btn');

  // ══════════════════════════════════════
  //  BUCKET METADATA
  // ══════════════════════════════════════

  const BUCKET_META = {
    tabletop:        { label: 'Tabletop',          icon: '\u{1F37D}', color: '#5b6b5e' },
    wall_backdrop:   { label: 'Wall & Backdrop',    icon: '\u{1F3A8}', color: '#8a5a44' },
    accent_decor:    { label: 'Accent Decor',       icon: '\u{1F56F}', color: '#6b6457' },
    activity_favors: { label: 'Activity & Favors',  icon: '\u{1F381}', color: '#8a7240' },
    food_display:    { label: 'Food Display',       icon: '\u{1F382}', color: '#4f6170' },
  };

  const BUCKET_ORDER = ['tabletop', 'wall_backdrop', 'accent_decor', 'activity_favors', 'food_display'];

  // ══════════════════════════════════════
  //  UTILITIES
  // ══════════════════════════════════════

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str || '';
    return div.innerHTML;
  }

  function formatCurrency(amount) {
    return '$' + Number(amount || 0).toFixed(2);
  }

  function compressImage(file, maxWidth, quality) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          let w = img.width, h = img.height;
          if (w > (maxWidth || 1024)) {
            h = Math.round(h * (maxWidth || 1024) / w);
            w = maxWidth || 1024;
          }
          canvas.width = w;
          canvas.height = h;
          canvas.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', quality || 0.85));
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function dataUrlToBase64(dataUrl) {
    const match = dataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/);
    if (!match) return null;
    return { mediaType: match[1], base64: match[2] };
  }

  function buildBboxThumbnailStyle(imageUrl, bbox) {
    if (!imageUrl || !bbox || bbox.length < 4) return '';
    const [ymin, xmin, ymax, xmax] = bbox;
    const bw = Math.max(xmax - xmin, 1);
    const bh = Math.max(ymax - ymin, 1);
    const bgSizeX = (1000 / bw) * 100;
    const bgSizeY = (1000 / bh) * 100;
    const bgPosX = (xmin / (1000 - bw)) * 100 || 0;
    const bgPosY = (ymin / (1000 - bh)) * 100 || 0;
    return `background-image: url('${imageUrl}'); background-size: ${bgSizeX.toFixed(1)}% ${bgSizeY.toFixed(1)}%; background-position: ${bgPosX.toFixed(1)}% ${bgPosY.toFixed(1)}%;`;
  }

  // ══════════════════════════════════════
  //  API CALLS
  // ══════════════════════════════════════

  const PLANNER_SYSTEM_BASE = [
    'You assist Utsav, a party planner. The user tells us what they are celebrating; the app shows 3 looks (small boards of real products) to pick from, then grows the chosen look into a full board and a cart.',
    '',
    'YOUR JOB:',
    '- Record details the user states with update_party_plan (occasion, who it is for, age, guests, budget, setting, date, a theme they name). One message may fill several at once.',
    '- When you know what they are celebrating (or they say "show me" / "go"), call show_looks with a one-line description in their words.',
    '- Keep replies to 1-2 warm sentences. Never interrogate; guests and budget are asked in the cart, where they matter.',
    '- If the user asks to add or remove specific cart items, call update_party_bucket.',
  ].join('\n');

  function buildSystemPrompt() {
    const plan = data.partyPlan || emptyPlan();
    const planLines = [
      '',
      'CURRENT PARTY PLAN (already known — do not re-ask):',
      `  Party type: ${plan.eventType || '(not set)'}`,
      `  Budget: ${plan.budget != null ? '$' + plan.budget : '(not set)'}`,
      `  Number of people: ${plan.guestCount != null ? plan.guestCount : '(not set)'}`,
      `  Setting: ${plan.setting || '(not set)'}`,
      `  Theme: ${M.themeLabel(plan) || '(not set)'}`,
      `  For: ${plan.honoreeName || '(not set)'}${plan.honoreeAge ? ', turning ' + plan.honoreeAge : ''}`,
      `  Look chosen: ${(data.board && data.board.theme && data.board.theme.name) || '(none yet)'}`,
    ];
    return PLANNER_SYSTEM_BASE + '\n' + planLines.join('\n') + '\n\n' + describeAppState();
  }

  // One snapshot of "where we are", shared by the agent prompt, tool results
  // and the window.partyplanner debug handle.
  function snapshot() {
    const lines = data.partyBucket;
    return {
      stage: journey.state,
      allowedEvents: journey.events(),
      looks: data.directions ? data.directions.looks.map((l) => l.name) : [],
      cart: { lines: lines.length, ...M.budgetStatus(lines, data.partyPlan.budget) },
      agent: agent.state,
      sheet: { position: state.sheetState, mode: state.sheetMode },
    };
  }

  function describeAppState() {
    const s = snapshot();
    const can = [];
    if (journey.can('DESCRIBE')) can.push('show_looks (3 looks to pick from)');
    if (s.cart.lines) can.push('update_party_bucket (add/remove cart lines)');
    const budget = s.cart.state === 'no_budget' ? 'no budget set'
      : `${s.cart.state === 'over' ? 'over' : 'under'} the $${s.cart.budget} budget by $${s.cart.delta.toFixed(2)}`;
    return [
      'CURRENT APP STATE:',
      `  Stage: ${s.stage} — the user is ${M.STAGE_DESCRIPTION[s.stage]}.`,
      `  Cart: ${s.cart.lines} lines, ${formatCurrency(s.cart.subtotal)} (${budget}).`,
      `  You can: ${can.join('; ') || 'answer questions'}.`,
    ].join('\n');
  }

  const PLANNER_TOOLS = [
    {
      name: 'update_party_plan',
      description: 'Fill or adjust one or more Party Plan cards from what the user said. Call whenever they mention party type, budget, number of people, setting, or a theme/vibe.',
      input_schema: {
        type: 'object',
        properties: {
          eventType: { type: 'string', description: 'Party type, e.g. "Birthday", "Wedding"' },
          budget: { type: 'number', description: 'Budget in USD (a single number; use the midpoint if a range)' },
          guestCount: { type: 'number', description: 'Approximate number of people' },
          setting: { type: 'string', enum: ['indoor', 'outdoor', 'both'], description: 'Where the party is held' },
          themePreference: { type: 'string', description: 'Free-text theme or vibe, e.g. "Paw Patrol", "boho muted"' },
          honoreeName: { type: 'string', description: 'Name of the person the party is for, if mentioned' },
          honoreeAge: { type: 'number', description: 'Age they are turning, if mentioned' },
          partyDate: { type: 'string', description: 'Party date as YYYY-MM-DD, if mentioned' },
        },
      },
    },
    {
      name: 'show_looks',
      description: 'Show the user 3 looks to pick from (each a small board of real products) for what they are celebrating.',
      input_schema: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'What they are celebrating, in their words, e.g. "golf retirement for my dad, 40 people"' },
        },
        required: ['description'],
      },
    },
    {
      name: 'update_party_bucket',
      description: 'Add or remove items from the party bucket.',
      input_schema: {
        type: 'object',
        properties: {
          actions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['add', 'remove'] },
                item_name: { type: 'string' },
                price: { type: 'number' },
                store: { type: 'string' },
              },
              required: ['action', 'item_name'],
            },
          },
        },
        required: ['actions'],
      },
    },
  ];

  async function callClaude(messages) {
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          max_tokens: 2048,
          system: buildSystemPrompt(),
          tools: PLANNER_TOOLS,
          messages,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        return { error: err.error?.message || err.error || 'API error' };
      }
      return await res.json();
    } catch (err) {
      return { error: err.message || 'Network error' };
    }
  }

  // POST JSON and normalize failures into { error } so callers can branch on
  // an explicit outcome instead of guessing from an empty array.
  async function postJson(url, body, signal) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || d.error) return { ...d, error: d.detail || d.error?.message || d.error || `HTTP ${res.status}` };
      return d;
    } catch (err) {
      if (err.name === 'AbortError') return { aborted: true, error: 'aborted' };
      return { error: err.message || 'Network error' };
    }
  }

  // → { items, error? }
  async function callExtractItems(images, spaceAnchors) {
    const d = await postJson('/api/extract-items', { images, space_anchors: spaceAnchors });
    if (d.error) console.error('Extract items failed:', d.error);
    return { items: d.items || [], error: d.error || null };
  }

  async function callSearchProducts(query, maxResults) {
    try {
      const res = await fetch('/api/search-products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, max_results: maxResults || 5 }),
      });
      const d = await res.json();
      return d.products || [];
    } catch (err) {
      console.error('Product search failed:', err);
      return [];
    }
  }

  async function callSearchKits(query, maxResults) {
    try {
      const res = await fetch('/api/search-kits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, max_results: maxResults || 3 }),
      });
      const d = await res.json();
      return d.kits || [];
    } catch (err) {
      console.error('Kit search failed:', err);
      return [];
    }
  }

  // ══════════════════════════════════════
  //  BOTTOM SHEET (3-state)
  // ══════════════════════════════════════

  function setSheetState(newState) {
    state.sheetState = newState;
    bottomSheet.classList.remove('sheet-collapsed', 'sheet-half', 'sheet-full');
    bottomSheet.classList.add('sheet-' + newState);
  }

  // Sheet content mode: browse (plan/items/products) | checkout (form) | results.
  // The checkout form is never destroyed — results render in their own node.
  let checkoutResultsEl = null;
  function setSheetMode(mode) {
    state.sheetMode = mode;
    if (!checkoutResultsEl) {
      checkoutResultsEl = document.createElement('div');
      checkoutResultsEl.id = 'checkout-results';
      checkoutResultsEl.className = 'checkout-results hidden';
      sheetCheckout.appendChild(checkoutResultsEl);
    }
    const browsing = mode === 'browse';
    sheetItemsList.style.display = browsing ? '' : 'none';
    sheetProducts.style.display = browsing ? '' : 'none';
    planCard.style.display = browsing ? '' : 'none'; // checkout leads with the order
    sheetBody.scrollTop = 0;
    sheetCheckout.classList.toggle('hidden', browsing);
    sheetCheckout.querySelectorAll(':scope > :not(#checkout-results)').forEach((el) => { el.style.display = mode === 'checkout' ? '' : 'none'; });
    checkoutResultsEl.classList.toggle('hidden', mode !== 'results');
    if (browsing) checkoutResultsEl.innerHTML = '';
  }

  let sheetTouchStartY = 0;
  let sheetStartHeight = 0;

  sheetHandle.addEventListener('touchstart', (e) => {
    sheetTouchStartY = e.touches[0].clientY;
    const rect = bottomSheet.getBoundingClientRect();
    sheetStartHeight = rect.height;
    bottomSheet.style.transition = 'none';
  }, { passive: true });

  sheetHandle.addEventListener('touchmove', (e) => {
    const dy = sheetTouchStartY - e.touches[0].clientY;
    const newHeight = Math.max(60, Math.min(window.innerHeight * 0.92, sheetStartHeight + dy));
    bottomSheet.style.height = newHeight + 'px';
    bottomSheet.classList.remove('sheet-collapsed', 'sheet-half', 'sheet-full');
  }, { passive: true });

  sheetHandle.addEventListener('touchend', () => {
    bottomSheet.style.transition = '';
    bottomSheet.style.height = '';
    const rect = bottomSheet.getBoundingClientRect();
    const vh = window.innerHeight;
    const ratio = rect.height / vh;
    if (ratio < 0.15) setSheetState('collapsed');
    else if (ratio < 0.6) setSheetState('half');
    else setSheetState('full');
  });

  sheetHandle.addEventListener('click', () => {
    if (state.sheetState === 'collapsed') setSheetState('half');
    else if (state.sheetState === 'half') setSheetState('full');
    else setSheetState('collapsed');
  });

  // Bucket badge: on Home it toggles the sheet; on a full-screen step (sheet is
  // offstage) it jumps to the cart if there is one.
  bucketBadgeBtn.addEventListener('click', () => {
    if (journey.state !== 'home') {
      if (data.partyBucket.length && journey.can('OPEN_CART')) journey.send('OPEN_CART');
      return;
    }
    if (state.sheetState === 'collapsed') setSheetState('half');
    else setSheetState('collapsed');
  });

  // bbox pixel crop { x, y, w, h } → ImageKit transform URL (legacy curated path)
  function buildImageKitCropUrl(url, crop) {
    if (!url || !crop) return url || '';
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}tr=x-${crop.x},y-${crop.y},w-${crop.w},h-${crop.h}`;
  }

  // ══════════════════════════════════════
  //  PARTY PLAN (sheet summary card)
  // ══════════════════════════════════════

  const PLAN_FIELDS = [
    { key: 'eventType', label: 'Party type' },
    { key: 'budget', label: 'Budget' },
    { key: 'guestCount', label: 'Guests' },
    { key: 'setting', label: 'Setting' },
    { key: 'theme', label: 'Theme' },
  ];

  function planValueText(key) {
    const plan = data.partyPlan || {};
    if (key === 'theme') return M.themeLabel(plan);
    const v = plan[key];
    if (v == null || v === '') return null;
    if (key === 'budget') return '$' + v;
    if (key === 'setting') return v.charAt(0).toUpperCase() + v.slice(1);
    return String(v);
  }

  function renderPlanCard() {
    const plan = data.partyPlan || {};
    const anySet = PLAN_FIELDS.some(f => planValueText(f.key) != null);
    if (!anySet) { planCard.classList.add('hidden'); return; }
    planCard.classList.remove('hidden');
    const rows = PLAN_FIELDS.map(f => {
      const val = planValueText(f.key);
      const filled = val != null;
      return `<div class="plan-row ${filled ? 'filled' : ''}">
        <span class="plan-row-check">${filled ? '✓' : ''}</span>
        <span class="plan-row-label">${f.label}</span>
        <span class="plan-row-value ${filled ? '' : 'empty'}">${filled ? escapeHtml(val) : 'not set yet'}</span>
      </div>`;
    }).join('');
    planCard.innerHTML = `<div class="plan-card-title">Your party plan</div><div class="plan-card-rows">${rows}</div>`;
  }

  // Merge free-text-derived fields into the plan (used by the chat-assist agent).
  function applyPlanUpdate(fields, opts) {
    const result = M.applyPlanUpdate(data.partyPlan, fields);
    data.partyPlan = result.plan;
    saveData(data);
    renderPlanCard();
    renderHomeCards(opts && opts.flash ? result.changed.map(k => FIELD_OF_CHANGE[k]).filter(Boolean) : null);
    if (result.changed.includes('guestCount') && data.partyBucket.length) {
      data.partyBucket = M.scaleForGuests(data.partyBucket, data.partyPlan.guestCount);
      commitCart();
    } else if (journey.state === 'cart') renderBudgetTracker();
    return result;
  }

  // ══════════════════════════════════════
  //  HOME — cards-first party builder
  // ══════════════════════════════════════

  const EVENT_TYPES = ['Birthday', 'Wedding', 'Retirement', 'Graduation', 'Holiday', 'Baby Shower', 'Anniversary', 'Dinner Party'];
  const BUDGET_RANGES = [
    { label: '< $100', value: 75 },
    { label: '$100–300', value: 200 },
    { label: '$300–600', value: 450 },
    { label: '$600+', value: 800 },
  ];
  const SETTINGS = ['indoor', 'outdoor', 'both'];
  const THEME_SUGGESTIONS = {
    Birthday: ['Paw Patrol', 'Dinosaur', 'Rainbow', 'Boho', 'Space'],
    Wedding: ['Rose Gold', 'Boho Garden', 'Classic White', 'Rustic'],
    Retirement: ['Golf', 'Tropical', 'Elegant Gold', 'Travel'],
    Graduation: ['School Colors', 'Gold & Black', 'Adventure Awaits'],
    Holiday: ['Winter Wonderland', 'Festive Red & Gold', 'Cozy Rustic'],
    'Baby Shower': ['Little Star', 'Woodland', 'Pastel Cloud', 'Safari'],
    Anniversary: ['Rose Gold', 'Romantic Red', 'Golden Years'],
    'Dinner Party': ['Elegant Neutral', 'Italian Trattoria', 'Garden Table'],
  };

  const planCardsEl = $('#plan-cards');

  function chip(label, active, onClick) {
    const b = document.createElement('button');
    b.className = 'pp-chip' + (active ? ' active' : '');
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  // ── Plan rows: asked in the cart, where they change quantities and the total ──
  // The chooser is a tiny machine of its own: closed | open(field).
  const HOME_FIELDS = [
    { key: 'guestCount', label: 'Guests' },
    { key: 'budget', label: 'Budget', optional: true },
  ];
  const FIELD_OF_CHANGE = { eventType: 'eventType', budget: 'budget', guestCount: 'guestCount', setting: 'setting', themePreference: 'theme',
    honoreeName: 'details', honoreeAge: 'details', partyDate: 'details' };
  const fieldPicker = $('#field-picker');
  const fieldPickerBackdrop = $('#field-picker-backdrop');
  let pickerField = null;

  function fieldValue(key) {
    const plan = data.partyPlan || emptyPlan();
    if (key === 'theme') return M.themeLabel(plan);
    if (key === 'details') {
      const parts = [];
      if (plan.honoreeName) parts.push(plan.honoreeName);
      if (plan.honoreeAge) parts.push(`turning ${plan.honoreeAge}`);
      if (plan.partyDate) {
        const d = new Date(plan.partyDate + 'T12:00:00');
        if (!isNaN(d)) parts.push(d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));
      }
      return parts.length ? parts.join(' · ') : null;
    }
    const v = plan[key];
    if (v == null || v === '') return null;
    if (key === 'budget') return '$' + v;
    if (key === 'guestCount') return `${v} ${v === 1 ? 'guest' : 'guests'}`;
    if (key === 'setting') return v[0].toUpperCase() + v.slice(1);
    return String(v);
  }

  // flash: plan fields the assistant just changed, so the user sees what it did
  function renderHomeCards(flash) {
    if (!planCardsEl) return;
    planCardsEl.innerHTML = '';
    HOME_FIELDS.forEach(f => {
      const v = fieldValue(f.key);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'pp-row';
      row.dataset.field = f.key;
      row.innerHTML = `<span class="pp-row-label">${escapeHtml(f.label)}</span>` +
        `<span class="pp-row-value${v ? '' : ' empty'}">${escapeHtml(v || (f.optional ? 'Optional' : 'Choose'))}</span>` +
        '<span class="pp-row-chev" aria-hidden="true">›</span>';
      if (flash && flash.includes(f.key)) row.classList.add('pp-row-flash');
      row.addEventListener('click', () => openFieldPicker(f.key));
      planCardsEl.appendChild(row);
    });
    if (pickerField) renderFieldPicker(); // keep an open chooser in sync with agent updates
  }

  function openFieldPicker(key) {
    pickerField = key;
    renderFieldPicker();
    fieldPicker.classList.remove('hidden');
    fieldPickerBackdrop.classList.remove('hidden');
  }

  function closeFieldPicker() {
    if (!fieldPicker) return;
    pickerField = null;
    fieldPicker.classList.add('hidden');
    fieldPickerBackdrop.classList.add('hidden');
  }

  // Single-choice picks apply and close; typed values apply on Enter/blur.
  function pick(fields) { applyPlanUpdate(fields); closeFieldPicker(); }

  function renderFieldPicker() {
    const plan = data.partyPlan || emptyPlan();
    const field = HOME_FIELDS.find(f => f.key === pickerField);
    $('#field-picker-title').textContent = field ? field.label : '';
    const body = $('#field-picker-body');
    body.innerHTML = '';
    const chips = document.createElement('div');
    chips.className = 'pp-chips';
    body.appendChild(chips);

    if (pickerField === 'eventType') {
      EVENT_TYPES.forEach(t => chips.appendChild(chip(t, plan.eventType === t, () => pick({ eventType: t }))));
    } else if (pickerField === 'budget') {
      BUDGET_RANGES.forEach(r => chips.appendChild(chip(r.label, plan.budget === r.value, () => pick({ budget: r.value }))));
      const input = document.createElement('input');
      input.type = 'number'; input.className = 'pp-num-input'; input.placeholder = 'Custom $'; input.min = '0';
      input.inputMode = 'numeric';
      if (plan.budget != null && !BUDGET_RANGES.some(r => r.value === plan.budget)) input.value = plan.budget;
      input.addEventListener('change', () => { const v = parseInt(input.value, 10); if (!isNaN(v) && v > 0) pick({ budget: v }); });
      chips.appendChild(input);
    } else if (pickerField === 'guestCount') {
      const stepper = document.createElement('div');
      stepper.className = 'pp-stepper';
      const dec = document.createElement('button'); dec.className = 'pp-step'; dec.textContent = '−'; dec.setAttribute('aria-label', 'Fewer');
      const num = document.createElement('input'); num.type = 'number'; num.className = 'pp-num-input'; num.min = '1'; num.inputMode = 'numeric';
      num.value = plan.guestCount != null ? plan.guestCount : ''; num.placeholder = '0';
      const inc = document.createElement('button'); inc.className = 'pp-step'; inc.textContent = '+'; inc.setAttribute('aria-label', 'More');
      dec.addEventListener('click', () => applyPlanUpdate({ guestCount: Math.max(1, (data.partyPlan.guestCount || 0) - 5) }));
      inc.addEventListener('click', () => applyPlanUpdate({ guestCount: (data.partyPlan.guestCount || 0) + 5 }));
      num.addEventListener('change', () => { const v = parseInt(num.value, 10); if (!isNaN(v) && v > 0) applyPlanUpdate({ guestCount: v }); });
      stepper.appendChild(dec); stepper.appendChild(num); stepper.appendChild(inc);
      chips.replaceWith(stepper);
    } else if (pickerField === 'setting') {
      SETTINGS.forEach(st => chips.appendChild(chip(st[0].toUpperCase() + st.slice(1), plan.setting === st, () => pick({ setting: st }))));
    } else if (pickerField === 'theme') {
      const suggestions = THEME_SUGGESTIONS[plan.eventType] || [];
      if (!suggestions.length) {
        const hint = document.createElement('p');
        hint.className = 'field-picker-hint';
        hint.textContent = 'Pick a party type for suggestions, or describe your own vibe.';
        body.insertBefore(hint, chips);
      }
      suggestions.forEach(t => chips.appendChild(chip(t, plan.themePreference === t, () => pick({ themePreference: t }))));
      const input = document.createElement('input');
      input.type = 'text'; input.className = 'pp-text-input'; input.placeholder = 'or describe your own vibe…';
      if (plan.themePreference && !suggestions.includes(plan.themePreference)) input.value = plan.themePreference;
      input.addEventListener('change', () => { const v = input.value.trim(); if (v) pick({ themePreference: v }); });
      chips.appendChild(input);
    } else if (pickerField === 'details') {
      // Optional: who it's for and when. Used for personalized pieces.
      const form = document.createElement('div');
      form.className = 'pp-details';
      const field = (labelText, attrs, key, parse) => {
        const label = document.createElement('label');
        label.className = 'pp-detail';
        label.innerHTML = `<span>${escapeHtml(labelText)}</span>`;
        const input = document.createElement('input');
        Object.assign(input, attrs);
        input.dataset.key = key;
        input.className = attrs.type === 'text' ? 'pp-text-input' : 'pp-num-input';
        input.value = plan[key] != null ? plan[key] : '';
        input.addEventListener('change', () => applyPlanUpdate({ [key]: parse(input.value) }));
        label.appendChild(input);
        form.appendChild(label);
      };
      field('Name', { type: 'text', placeholder: 'e.g. Aarav', maxLength: 40, autocapitalize: 'words' }, 'honoreeName', (v) => v.trim());
      field('Age', { type: 'number', placeholder: 'e.g. 4', min: '0', max: '120', inputMode: 'numeric' }, 'honoreeAge',
        (v) => { const n = parseInt(v, 10); return isNaN(n) ? '' : n; });
      field('Party date', { type: 'date' }, 'partyDate', (v) => v);
      chips.replaceWith(form);
    }
  }

  if (fieldPicker) {
    $('#field-picker-done').addEventListener('click', closeFieldPicker);
    fieldPickerBackdrop.addEventListener('click', closeFieldPicker);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pickerField) closeFieldPicker(); });
  }

  // Home: one line ("What are we celebrating?") or one tap on an occasion.
  const homeChatInput = $('#home-chat-input');
  const homeChatSend = $('#home-chat-send');
  const OCCASIONS = ['Birthday', 'Baby shower', 'Retirement', 'Graduation', 'Anniversary', 'Diwali party', 'Bridal shower'];
  // A full description ("golf retirement for my dad, 40 people") goes straight
  // to looks; a word or two ("birthday") gets the quick questions first.
  function sendHomeChat() {
    const text = (homeChatInput.value || '').trim();
    if (!text) { homeChatInput.focus(); return; }
    if (text.split(/\s+/).length >= 4) startDirections(text);
    else startAsking(text);
  }
  if (homeChatSend) homeChatSend.addEventListener('click', sendHomeChat);
  if (homeChatInput) homeChatInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendHomeChat(); } });
  const occasionsEl = $('#home-occasions');
  if (occasionsEl) OCCASIONS.forEach((o) => occasionsEl.appendChild(chip(o, false, () => startAsking(o))));

  // ══════════════════════════════════════
  //  JOURNEY — one stage → exactly one surface
  // ══════════════════════════════════════
  //
  //  home ─DESCRIBE→ directing ─DIRECTIONS_READY→ directions ─PICK→ boarding ─BOARD_READY→ board ─ADD_TO_CART→ cart
  //  (full table + guards in machines.js → JOURNEY)

  const SURFACES = ['landing-overlay', 'ask-screen', 'directions-screen', 'board-screen', 'cart-screen'];
  const DEBUG = /[?&]debug\b/.test(location.search);

  function renderStage(stage) {
    const surface = M.STAGE_SURFACE[stage];
    SURFACES.forEach((id) => { const el = $('#' + id); if (el) el.classList.toggle('hidden', id !== surface); });
    // The bottom sheet belongs to Home. On full-screen steps it sat on top of
    // the footer CTAs and swallowed taps, so it goes offstage there.
    bottomSheet.classList.toggle('sheet-offstage', stage !== 'home');
    document.body.dataset.stage = stage; // hook for CSS, tests and debugging
    if (stage !== 'cart') closeFieldPicker();
    if (stage === 'home') { confirmRemove = null; renderMyParties(); }
    placeChatButton();
  }

  // On full-screen steps the floating chat button rides just above that
  // screen's footer so it never covers the CTAs or the budget tracker.
  function placeChatButton() {
    const surface = $('#' + M.STAGE_SURFACE[journey.state]);
    const footer = surface && surface.querySelector('.fs-footer');
    const h = footer ? footer.getBoundingClientRect().height : 0;
    document.documentElement.style.setProperty('--fab-bottom', h + 'px');
  }
  window.addEventListener('resize', placeChatButton);

  journey.subscribe((stage, t) => {
    data.stage = stage;
    saveData(data);
    renderStage(stage);
    if (DEBUG) console.debug(`[journey] ${t.from} --${t.event}--> ${stage}`, snapshot());
  });

  function showStageError(screenId, message, retry) {
    clearStageError(screenId);
    const body = $('#' + screenId + ' .fs-body');
    if (!body) return;
    const el = document.createElement('div');
    el.className = 'stage-error';
    el.setAttribute('role', 'alert');
    el.innerHTML = `<span>${escapeHtml(message)}</span>`;
    if (retry) {
      const b = document.createElement('button');
      b.className = 'btn btn-secondary btn-sm';
      b.textContent = 'Try again';
      b.addEventListener('click', retry);
      el.appendChild(b);
    }
    body.prepend(el);
  }
  function clearStageError(screenId) { $$('#' + screenId + ' .stage-error').forEach((e) => e.remove()); }

  // ══════════════════════════════════════
  //  SHOP → CART decision hub
  // ══════════════════════════════════════

  function cartSubtotal() {
    return M.subtotal(data.partyBucket);
  }

  function renderCart() {
    const list = $('#cart-list');
    list.innerHTML = '';
    $('#cart-sub').textContent = `${data.partyBucket.length} items`;

    data.partyBucket.forEach(line => {
      const card = document.createElement('div');
      card.className = 'cart-card';
      const retailer = line.product.retailer || 'retailer';
      const cta = line.product.link
        ? `<a class="cart-cta" href="${escapeHtml(line.product.link)}" target="_blank" rel="noopener">View on ${escapeHtml(retailer)} →</a>`
        : '';
      card.innerHTML = `
        <div class="cart-img">${line.product.thumbnail ? `<img src="${escapeHtml(line.product.thumbnail)}" alt="" loading="lazy">` : '<div class="cart-img-empty"></div>'}</div>
        <div class="cart-main">
          <div class="cart-name">${escapeHtml(line.item_name)}</div>
          <div class="cart-title">${escapeHtml(line.product.title || '')}</div>
          <div class="cart-price-row"><span class="cart-unit">${line.product.price ? formatCurrency(line.product.price) : 'See price'}</span>
            <span class="cart-line-total">${formatCurrency(M.lineTotal(line))}</span></div>
          <div class="cart-controls">
            <div class="pp-stepper cart-stepper">
              <button class="pp-step" data-act="dec">−</button>
              <span class="cart-qty">${line.quantity}</span>
              <button class="pp-step" data-act="inc">+</button>
            </div>
            ${cta}
            <button class="cart-remove" data-act="remove" aria-label="Remove">✕</button>
          </div>
          ${line.reason ? `<div class="cart-reason">${escapeHtml(line.reason)}</div>` : ''}
        </div>`;
      card.querySelector('[data-act=dec]').addEventListener('click', () => changeCartQty(line.id, -1));
      card.querySelector('[data-act=inc]').addEventListener('click', () => changeCartQty(line.id, 1));
      card.querySelector('[data-act=remove]').addEventListener('click', () => removeCartLine(line.id));
      list.appendChild(card);
    });

    $('#cart-checkout').disabled = data.partyBucket.length === 0;
    renderBudgetTracker();
  }

  // Single write path for cart mutations: persist, then refresh every view of it.
  function commitCart() {
    saveData(data);
    updateBucketUI();
    renderCart();
  }

  function changeCartQty(id, delta) {
    const line = data.partyBucket.find(l => l.id === id);
    if (!line) return;
    line.quantity = Math.max(1, (line.quantity || 1) + delta);
    commitCart();
  }

  function removeCartLine(id) {
    data.partyBucket = data.partyBucket.filter(l => l.id !== id);
    commitCart();
  }

  function renderBudgetTracker() {
    const b = M.budgetStatus(data.partyBucket, data.partyPlan.budget);
    const fill = $('#budget-fill');
    const label = $('#budget-label');
    if (b.state === 'no_budget') {
      fill.style.width = '0%';
      label.textContent = `Subtotal: ${formatCurrency(b.subtotal)}`;
      $('#budget-tracker').classList.remove('over');
      return;
    }
    fill.style.width = Math.min(100, (b.subtotal / b.budget) * 100) + '%';
    $('#budget-tracker').classList.toggle('over', b.state === 'over');
    label.textContent = b.state === 'over'
      ? `${formatCurrency(b.subtotal)} — ${formatCurrency(b.delta)} over your ${formatCurrency(b.budget)} budget`
      : `You've used ${formatCurrency(b.subtotal)} of ${formatCurrency(b.budget)}`;
  }

  // ══════════════════════════════════════
  //  STREAMING — newline-delimited JSON from the server
  // ══════════════════════════════════════

  // Calls onEvent per line; return false from it to stop reading.
  // Resolves { error } on failure (HTTP error, network, or stream error).
  async function streamNdjson(url, body, onEvent) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const type = res.headers.get('content-type') || '';
      if (!res.ok || !type.includes('ndjson')) {
        const d = await res.json().catch(() => ({}));
        return { error: d.detail || d.error || `HTTP ${res.status}` };
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (value) buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) { try { if (onEvent(JSON.parse(line)) === false) { reader.cancel(); return {}; } } catch {} }
        }
        if (done) break;
      }
      return {};
    } catch (err) {
      return { error: err.message || 'Network error' };
    }
  }

  // A sharper photo / exact product page arrived for a pick that's on screen.
  function applyImageEvent(pick, ev, tileSel, stillCurrent, persist) {
    if (ev.link && /^https?:\/\//i.test(ev.link)) {
      pick.product = { ...pick.product, link: ev.link };
      const a = document.querySelector(`${tileSel} .board-img`);
      if (a) { a.href = ev.link; a.target = '_blank'; a.rel = 'noopener'; }
      persist();
    }
    if (!ev.url) return;
    const hi = new Image();
    hi.onload = () => {
      if (!stillCurrent()) return;
      pick.product = { ...pick.product, thumbnail: ev.url, thumb_small: pick.product.thumbnail };
      const img = document.querySelector(`${tileSel} img`);
      if (img) img.src = ev.url;
      persist();
    };
    hi.src = ev.url; // if it never loads, the small photo stays
  }

  // ══════════════════════════════════════
  //  QUICK QUESTIONS — one per screen, each skippable
  // ══════════════════════════════════════
  //
  //  asking: which questions come next is decided by M.questionsFor(answers)
  //  (birthday → who's it for → what they're into OR the feel → name & age →
  //  where & how many). A tap on a single-choice answer moves on; Skip is
  //  always there. When nothing is left to ask, the answers become the
  //  description the looks are built from.

  const askBody = $('#ask-body');
  const askNext = $('#ask-next');
  const askSkip = $('#ask-skip');
  let askHistory = []; // previous answers, for Back
  let askEditing = false; // came from a "Because you said" chip
  let askDraft = {};
  let askRemember = {}; // answers undone by Back, shown as the current choice

  function startAsking(occasion) {
    if (!journey.can('ASK')) return false;
    startNewParty();
    data.answers = M.startAnswers(occasion);
    askHistory = [];
    askRemember = {};
    askEditing = false;
    journey.send('ASK');
    if (homeChatInput) homeChatInput.value = '';
    saveData(data);
    renderAsk();
    return true;
  }

  function applyAnswer(key, value) {
    askHistory.push(data.answers);
    data.answers = M.answer(data.answers, key, value);
    saveData(data);
    renderAsk();
  }

  function finishAsking() {
    const a = data.answers;
    data.partyPlan = { ...emptyPlan(), ...M.planFromAnswers(a) };
    saveData(data);
    startDirections(M.describeAnswers(a), { keepPlan: true });
  }

  function renderAsk() {
    const a = data.answers || {};
    const left = M.questionsFor(a);
    if (!left.length) return finishAsking();
    const key = left[0];
    const q = M.questionFor(key, a);
    const step = askHistory.length + 1;
    $('#ask-occasion').textContent = a.occasion || 'Your party';
    const total = step + left.length - 1;
    $('#ask-progress').textContent = askEditing ? 'Change your answer' : `${step} of ${total}`;
    $('#ask-title').textContent = key === 'star' && a.age === 1 ? "What's the little one's name?" : q.title;
    askBody.innerHTML = '';
    askBody.dataset.q = key;
    askNext.classList.add('hidden');
    askDraft = {};

    if (q.themes) {
      renderThemeQuestion(key, q, a);
    } else if (q.options) {
      const grid = document.createElement('div');
      grid.className = 'ask-options';
      const current = a[key] != null ? a[key] : askRemember[key];
      q.options.forEach((o) => grid.appendChild(chip(o.label, current === o.value, () => applyAnswer(key, o.value))));
      askBody.appendChild(grid);
      if (q.free) {
        const row = document.createElement('div');
        row.className = 'ask-free';
        row.innerHTML = `<input class="pp-text-input" type="text" maxlength="60" placeholder="${escapeHtml(q.free)}"><button type="button" class="btn btn-primary btn-sm">Go</button>`;
        const input = row.querySelector('input');
        const go = () => { const v = input.value.trim(); if (v) applyAnswer(key, v); };
        row.querySelector('button').addEventListener('click', go);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
        askBody.appendChild(row);
      }
    } else if (key === 'star') {
      const form = document.createElement('div');
      form.className = 'pp-details';
      const ageField = a.age === 1 ? '' : `<label class="pp-detail"><span>Age they're turning (optional)</span><input data-k="age" type="number" min="0" max="120" inputmode="numeric" class="pp-num-input" placeholder="e.g. 4"></label>`;
      form.innerHTML = `<label class="pp-detail"><span>Name (optional)</span><input data-k="name" type="text" maxlength="40" autocapitalize="words" class="pp-text-input" placeholder="e.g. Maya"></label>${ageField}`;
      form.querySelectorAll('input').forEach((i) => i.addEventListener('input', () => { askDraft[i.dataset.k] = i.value.trim(); }));
      askBody.appendChild(form);
      askNext.classList.remove('hidden');
    } else if (key === 'where') {
      const rows = [['where', 'Where', q.whereOptions], ['size', 'About how many people', q.sizeOptions]];
      rows.forEach(([k, label, opts]) => {
        const h = document.createElement('div');
        h.className = 'ask-label';
        h.textContent = label;
        const grid = document.createElement('div');
        grid.className = 'ask-options';
        grid.dataset.k = k;
        opts.forEach((o) => grid.appendChild(chip(o.label, false, (e) => {
          askDraft[k] = o.value;
          grid.querySelectorAll('.pp-chip').forEach((c) => c.classList.toggle('active', c === e.currentTarget));
        })));
        askBody.append(h, grid);
      });
      askNext.classList.remove('hidden');
    }
  }

  // ── Theme: one we carry, typed, or Help me pick ──
  // Only themes with enough kept items are offered, so every look is built
  // from vetted products. A typed theme we don't carry gets the closest ones.
  let themeReq = 0;
  function themeQuery(a, extra = {}) {
    const into = a.which && !['mix', 'own', 'skip'].includes(a.which) ? a.which : a.into;
    const params = { occasion: a.age === 1 ? 'first birthday' : (a.occasion || ''), who: a.who || '', month: Number(a.when) || '', into: into && into !== 'skip' ? into : '', ...extra };
    return Object.entries(params).filter(([, v]) => v !== '' && v != null).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  }

  function themeCard(t, onPick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'theme-card';
    b.innerHTML = `<span class="theme-photo">${t.photo ? `<img src="${escapeHtml(t.photo)}" alt="" loading="lazy" onerror="this.remove()">` : ''}</span><span class="theme-label">${escapeHtml(t.label)}</span>`;
    b.addEventListener('click', onPick);
    return b;
  }

  function renderThemeQuestion(key, q, a) {
    const mine = ++themeReq;
    const list = document.createElement('div');
    list.className = q.cards ? 'theme-cards' : 'ask-options';
    list.innerHTML = '<div class="theme-loading">Loading themes…</div>';
    askBody.appendChild(list);
    let free = null;
    if (q.free) {
      free = document.createElement('div');
      free.className = 'ask-free';
      free.innerHTML = `<input class="pp-text-input" type="text" maxlength="60" placeholder="${escapeHtml(q.free)}"><button type="button" class="btn btn-primary btn-sm">Go</button>`;
      const input = free.querySelector('input');
      const go = () => { const v = input.value.trim(); if (v) typedTheme(v, a); };
      free.querySelector('button').addEventListener('click', go);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      askBody.appendChild(free);
    }
    if (key === 'theme') {
      const help = document.createElement('button');
      help.type = 'button';
      help.className = 'btn btn-secondary help-pick';
      help.textContent = 'Help me pick ✨';
      help.addEventListener('click', () => applyAnswer('theme', 'help'));
      askBody.appendChild(help);
    }
    fetch(`/api/themes?${themeQuery(a)}`).then((r) => r.json()).catch(() => ({ themes: [] })).then(({ themes = [] }) => {
      if (mine !== themeReq) return;
      list.innerHTML = '';
      if (!themes.length) {
        list.innerHTML = key === 'pick' ? '<p class="theme-empty">No themes ready for this one yet. Skip and we\'ll suggest looks.</p>' : '';
        return;
      }
      if (!q.cards) {
        const h = document.createElement('div');
        h.className = 'ask-label';
        h.textContent = 'Ready to shop';
        list.before(h);
      }
      themes.forEach((t) => list.appendChild(q.cards
        ? themeCard(t, () => applyAnswer('pick', t.label))
        : chip(t.label, a.theme === t.label, () => applyAnswer('theme', t.label))));
    });
  }

  // Typed: our theme if we carry it (the server notes the ones we don't).
  async function typedTheme(text, a) {
    const mine = ++themeReq;
    let r = { match: null, closest: [] };
    try { r = await (await fetch(`/api/themes/match?${themeQuery(a, { q: text })}`)).json(); } catch { /* offline: take it as typed */ }
    if (mine !== themeReq) return;
    // ours → our name for it; anything else → remixed from vetted basics plus a few fresh finds
    return applyAnswer('theme', r.match ? r.match.label : text);
  }

  if (askNext) askNext.addEventListener('click', () => {
    const key = askBody.dataset.q;
    if (key === 'star') {
      const age = parseInt(askDraft.age, 10);
      applyAnswer('star', { name: askDraft.name || 'skip', ...(age >= 0 ? { age } : {}) });
    } else if (key === 'where') {
      applyAnswer('where', { where: askDraft.where || 'skip', size: askDraft.size || 'skip' });
    }
  });
  if (askSkip) askSkip.addEventListener('click', () => applyAnswer(askBody.dataset.q, null));
  const askBackBtn = $('#ask-back');
  if (askBackBtn) askBackBtn.addEventListener('click', () => {
    if (askHistory.length && !askEditing) {
      askRemember = { ...askRemember, ...data.answers };
      data.answers = askHistory.pop();
      saveData(data);
      renderAsk();
    } else {
      journey.send('BACK', { hasDirections: !!(data.directions && data.directions.looks && data.directions.looks.length) });
    }
  });

  // "Because you said": what the looks are built from; tap one to change it.
  const FORGET = { occasion: [], star: ['name', 'age', 'star'], who: ['who', 'theme', 'when', 'into', 'which', 'feel', 'age'], theme: ['theme', 'when', 'into', 'which'], into: ['theme', 'into', 'which'], feel: ['feel'], where: ['where', 'size'] };
  function renderBecause() {
    const el = $('#because');
    if (!el) return;
    const chips = M.answerChips(data.answers || {});
    el.classList.toggle('hidden', chips.length === 0);
    el.innerHTML = chips.length ? '<span class="because-label">Because you said</span>' : '';
    chips.forEach((c) => {
      if (c.key === 'occasion') {
        const s = document.createElement('span');
        s.className = 'because-chip fixed';
        s.textContent = c.label;
        el.appendChild(s);
        return;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'because-chip';
      b.dataset.key = c.key;
      b.textContent = c.label + ' ✎';
      b.addEventListener('click', () => editAnswer(c.key));
      el.appendChild(b);
    });
  }

  function editAnswer(key) {
    if (!journey.can('ASK')) return;
    const a = { ...data.answers };
    (FORGET[key] || [key]).forEach((k) => delete a[k]);
    data.answers = a;
    askHistory = [];
    askEditing = true;
    dirReq++;
    journey.send('ASK');
    renderAsk();
  }

  // ══════════════════════════════════════
  //  DIRECTIONS — 3 looks to pick from
  // ══════════════════════════════════════
  //
  //  directing → directions. The user describes the celebration in their own
  //  words; the server reads plan details from it and proposes 3 looks, each
  //  a mini board (1 big + 3 small real products). Tapping one grows it into
  //  the full board, keeping the pieces already found.

  let dirReq = 0;
  const directionsList = $('#directions-list');

  function lookTile(p, cls) {
    if (p.pending) return `<div class="look-tile ${cls} board-skel"></div>`;
    if (p.swatch) return `<div class="look-tile look-swatch ${cls}" style="background:${escapeHtml(p.swatch)}"></div>`;
    if (!p.product) return '';
    return `<div class="look-tile ${cls}"><img src="${escapeHtml(p.product.thumbnail || '')}" alt="${escapeHtml(p.item_name)}" loading="lazy" onerror="this.style.visibility='hidden'"></div>`;
  }

  const COLLAGE = 6; // 1 big + 5 small
  const SKELETON_CARD = `
      <div class="look-card look-loading">
        <div class="look-name board-skel" style="height:22px;width:55%"></div>
        <div class="look-tiles">${Array.from({ length: COLLAGE }, (_, k) => `<div class="look-tile${k ? '' : ' look-hero'} b${k + 1} board-skel"></div>`).join('')}</div>
      </div>`;

  function renderDirectionsLoading() {
    $('#directions-title').textContent = 'Finding 3 looks…';
    $('#directions-sub').textContent = 'Real products from real stores';
    directionsList.innerHTML = SKELETON_CARD.repeat(3);
  }

  // The collage slots for a look: found photos first (the big one is the
  // statement piece), then placeholders while searches run, then the look's
  // colors if a slot never filled.
  function collageSlots(look) {
    const picks = (look.picks || []).filter(Boolean);
    const found = picks.filter((p) => p.product);
    const hero = found.find((p) => p.shot === 'setup') || found[0] || null;
    const slots = [hero, ...found.filter((p) => p !== hero)].filter(Boolean).slice(0, COLLAGE);
    const loading = !look.done && picks.some((p) => p.pending) || !look.done && picks.length < 6;
    const palette = (look.palette || []).length ? look.palette : ['#eee'];
    for (let k = 0; slots.length < COLLAGE; k++) {
      slots.push(loading ? { pending: true } : { swatch: palette[k % palette.length] });
    }
    return slots;
  }

  const isSavedLook = (look) => (data.savedLooks || []).some((s) => s.name === look.name);

  // Heart = keep this look, even after asking for 3 different ones.
  function toggleSavedLook(look) {
    data.savedLooks = isSavedLook(look)
      ? data.savedLooks.filter((s) => s.name !== look.name)
      : [...(data.savedLooks || []), JSON.parse(JSON.stringify(look))];
    saveData(data);
    renderDirections();
  }

  // What makes each look different, in plain words (set by the look's job).
  const ROLE_LABEL = {
    classic: 'Balloons · the full theme', twist: 'New colors · no balloons', minimal: 'Simple · fewer, bigger pieces',
    all_in: 'Full theme · characters everywhere', bold: 'Bright colors · a few characters', play: 'Games & activities',
  };
  // "8 items · about $120" once prices are in; tells people the photos are things to buy.
  function lookSummary(look) {
    const found = (look.picks || []).filter((p) => p && p.product);
    if (!found.length) return look.done ? '' : 'Finding real items you can buy…';
    const total = found.reduce((s, p) => s + (Number(p.product.price) || 0), 0);
    return `${found.length} items you can buy${total ? ` · about ${formatCurrency(Math.round(total))}` : ''}`;
  }

  function lookCard(look, attrs) {
    const [hero, ...rest] = collageSlots(look);
    const role = ROLE_LABEL[look.role] || '';
    const summary = lookSummary(look);
    const heroLabel = hero && hero.product ? `${hero.item_name || ''}${hero.product.price ? ` · ${formatCurrency(hero.product.price)}` : ''}` : '';
    const saved = isSavedLook(look);
    const card = document.createElement('div');
    card.className = 'look-card';
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    Object.assign(card.dataset, attrs);
    card.innerHTML = `
      <div class="look-head"><span class="look-name">${escapeHtml(look.name)}</span>
        <button type="button" class="heart${saved ? ' on' : ''}" aria-pressed="${saved}" aria-label="${saved ? 'Saved' : 'Save this look'}">${saved ? '♥' : '♡'}</button></div>
      ${role ? `<div class="look-role">${escapeHtml(role)}</div>` : ''}
      <div class="look-desc">${escapeHtml(look.description || '')}</div>
      <div class="look-tiles">
        ${hero ? lookTile(hero, 'look-hero b1') : ''}
        <div class="look-row">${rest.map((p, k) => lookTile(p, `b${k + 2}`)).join('')}</div>
        ${heroLabel ? `<div class="look-hero-label">${escapeHtml(heroLabel)}</div>` : ''}
      </div>
      <div class="look-foot"><span class="look-sum">${escapeHtml(summary)}</span><span class="look-cta">See the list →</span></div>`;
    card.querySelector('.heart').addEventListener('click', (e) => { e.stopPropagation(); toggleSavedLook(look); });
    card.addEventListener('click', () => pickLook(look));
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter') pickLook(look); });
    return card;
  }

  // ── Real parties from blogs ──
  // Shown like a link preview: the post's own photo, credited, linked back.
  // The main button keeps people here ("Get this look"); the post is a tap away.
  const credit = (p) => `${p.author ? `by ${escapeHtml(p.author)} · ` : ''}${escapeHtml(p.site || '')}`;

  function renderInspo(d) {
    const theme = data.partyPlan.themePreference || '';
    $('#directions-title').textContent = 'Real parties';
    $('#directions-sub').textContent = `${theme ? `${theme} · ` : ''}from party bloggers`;
    renderBecause();
    directionsList.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'inspo-grid';
    d.inspo.forEach((p) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'inspo-card';
      b.innerHTML = `<span class="inspo-photo"><img src="${escapeHtml(p.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.closest('.inspo-card').remove()"></span>
        <span class="inspo-title">${escapeHtml(p.title)}</span><span class="inspo-credit">${credit(p)}</span>`;
      b.addEventListener('click', () => openInspo(p));
      grid.appendChild(b);
    });
    directionsList.appendChild(grid);
    const alt = document.createElement('button');
    alt.type = 'button';
    alt.className = 'btn btn-secondary looks-again';
    alt.textContent = 'Or see 3 looks made from products';
    alt.addEventListener('click', () => startDirections(d.text, { keepPlan: true, inspo: false }));
    directionsList.appendChild(alt);
  }

  function openInspo(p) {
    const sheet = document.createElement('div');
    sheet.className = 'inspo-sheet';
    sheet.innerHTML = `<div class="inspo-sheet-card" role="dialog" aria-label="${escapeHtml(p.title)}">
        <button type="button" class="inspo-close" aria-label="Close">✕</button>
        <img src="${escapeHtml(p.image)}" alt="" referrerpolicy="no-referrer">
        <div class="inspo-sheet-body">
          <div class="inspo-title">${escapeHtml(p.title)}</div>
          <div class="inspo-credit">${credit(p)}</div>
          <button type="button" class="btn btn-primary inspo-get">Get this look</button>
          <div class="inspo-note">We'll find real items, as close as we can.</div>
          <a class="inspo-read" href="${escapeHtml(p.url)}" target="_blank" rel="noopener">Read the full post on ${escapeHtml(p.site || 'their site')} ↗</a>
        </div></div>`;
    const close = () => sheet.remove();
    sheet.addEventListener('click', (e) => { if (e.target === sheet) close(); });
    sheet.querySelector('.inspo-close').addEventListener('click', close);
    const get = sheet.querySelector('.inspo-get');
    get.addEventListener('click', async () => {
      get.disabled = true;
      get.textContent = 'Reading the photo…';
      try {
        const r = await fetch(`/api/inspo/${p.id}/look`, { method: 'POST' });
        const j = await r.json();
        if (!r.ok || !j.direction) throw new Error(j.error || 'Something went wrong');
        close();
        startBoard({ direction: j.direction });
      } catch (err) {
        get.disabled = false;
        get.textContent = 'Get this look';
        sheet.querySelector('.inspo-note').textContent = err.message;
      }
    });
    document.body.appendChild(sheet);
  }

  function renderDirections() {
    const d = data.directions;
    if (!d || !d.looks) return;
    clearStageError('directions-screen');
    $('#looks-intro').classList.toggle('hidden', !!(d.inspo && d.inspo.length));
    if (d.inspo && d.inspo.length) return renderInspo(d);
    $('#directions-title').textContent = 'Your party, 3 ways';
    const hasAnswers = M.answerChips(data.answers || {}).length > 0;
    $('#directions-sub').textContent = !hasAnswers && d.text ? `For: ${d.text}` : 'Each one is a different style';
    renderBecause();
    directionsList.innerHTML = '';
    const fresh = d.looks.map((look, i) => ({ look, i })).filter(({ look }) => !look || !isSavedLook(look));
    const saved = data.savedLooks || [];
    if (saved.length) {
      const h = document.createElement('div');
      h.className = 'looks-section';
      h.textContent = `Saved (${saved.length})`;
      directionsList.appendChild(h);
      saved.forEach((look, s) => directionsList.appendChild(lookCard(look, { saved: s })));
      if (fresh.length) {
        const h2 = document.createElement('div');
        h2.className = 'looks-section';
        h2.textContent = 'New ideas';
        directionsList.appendChild(h2);
      }
    }
    fresh.forEach(({ look, i }) => {
      if (look) return directionsList.appendChild(lookCard(look, { look: i }));
      directionsList.insertAdjacentHTML('beforeend', SKELETON_CARD); // still being written
    });
    if (d.missing) {
      const note = document.createElement('div');
      note.className = 'looks-missing';
      note.textContent = `${d.missing === 1 ? '1 look' : `${d.missing} looks`} didn't load.`;
      directionsList.appendChild(note);
    }
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'btn btn-secondary looks-again';
    again.textContent = d.missing ? 'Try again' : 'Show me 3 different looks';
    again.addEventListener('click', () => startDirections(d.text, { keepPlan: true }));
    directionsList.appendChild(again);
  }

  // Returns false if the journey can't start right now.
  function startDirections(text, opts = {}) {
    const words = String(text || '').trim();
    if (!words || !journey.can('DESCRIBE')) return false;
    // A new celebration is a new party; the last one stays in My Parties
    // (filed first, at the stage it was left in).
    if (!opts.keepPlan) startNewParty();
    journey.send('DESCRIBE');
    if (homeChatInput) homeChatInput.value = ''; // it's in the party now; home is ready for the next one
    const token = ++dirReq;
    boardReq++; // a board still loading is now stale
    clearStageError('directions-screen');
    renderDirectionsLoading();
    let looks = null;

    const fail = (msg) => {
      if (journey.state === 'directing') journey.send('FAILED');
      directionsList.innerHTML = '';
      $('#directions-title').textContent = 'Your party, 3 ways';
      $('#directions-sub').textContent = '';
      showStageError('directions-screen', msg, () => startDirections(words, opts));
    };

    const showLooks = () => {
      data.directions = { text: words, looks };
      if (journey.state === 'directing') journey.send('DIRECTIONS_READY');
      if (journey.state === 'directions') renderDirections();
    };

    // A theme with real party photos from blogs shows those first: real
    // inspiration, credited, each with "Get this look". Otherwise (or when
    // asked) the 3 product looks.
    const theme = data.partyPlan && data.partyPlan.themePreference;
    if (theme && opts.inspo !== false) {
      fetch(`/api/inspo?theme=${encodeURIComponent(theme)}`).then((r) => r.json()).catch(() => ({ posts: [] })).then(({ posts = [] }) => {
        if (token !== dirReq) return;
        if (posts.length >= 2) {
          data.directions = { text: words, looks: [], inspo: posts };
          if (journey.state === 'directing') journey.send('DIRECTIONS_READY');
          if (journey.state === 'directions') renderDirections();
          return;
        }
        streamLooks();
      });
    } else streamLooks();
    return true;

    function streamLooks() {
    streamNdjson('/api/directions', { text: words, plan: data.partyPlan }, (ev) => {
      if (token !== dirReq) return false; // superseded or left
      if (ev.type === 'plan') {
        applyPlanUpdate(ev.plan || {});
      } else if (ev.type === 'directions') { // all three at once
        looks = (ev.directions || []).map((d) => ({
          name: d.name, description: d.description, palette: d.palette || [], signature_motif: d.signature_motif || 'none',
          picks: (d.pieces || []).map((p) => ({ item_name: p.item_name, bucket: p.bucket, shot: p.shot, pending: true })),
        }));
        showLooks();
      } else if (ev.type === 'look') { // one look, as soon as it's written; the others are on their way
        if (!looks) looks = [null, null, null];
        looks[ev.id] = { name: ev.name, description: ev.description, palette: ev.palette || [], signature_motif: ev.signature_motif || 'none', role: ev.role || null, picks: [] };
        showLooks();
      } else if (ev.type === 'piece' && looks && looks[ev.dir]) {
        looks[ev.dir].picks[ev.index] = { item_name: ev.item_name, bucket: ev.bucket, shot: ev.shot, pending: true };
      } else if (ev.type === 'look_done' && looks && looks[ev.dir]) {
        looks[ev.dir].done = true;
        if (journey.state === 'directions') renderDirections();
      } else if (ev.type === 'pick' && looks && looks[ev.dir] && looks[ev.dir].picks[ev.index]) {
        looks[ev.dir].picks[ev.index] = ev.pick;
        if (journey.state === 'directions') renderDirections();
      } else if (ev.type === 'image' && looks && looks[ev.dir] && looks[ev.dir].picks[ev.index] && looks[ev.dir].picks[ev.index].product) {
        applyImageEvent(looks[ev.dir].picks[ev.index], ev, `.look-card[data-look="${ev.dir}"]`,
          () => token === dirReq, () => saveData(data));
      }
      return true;
    }).then(({ error }) => {
      if (token !== dirReq) return;
      if (!looks) return fail(error ? `Couldn't come up with looks (${error}).` : 'No looks came back — try describing it differently.');
      looks.forEach((l) => {
        if (!l) return;
        l.done = true;
        l.picks = l.picks.filter(Boolean).map((p) => (p.pending ? { ...p, pending: false, product: null } : p));
      });
      // A look with hardly any photos can't be judged; leave it out.
      const kept = looks.filter((l) => l && l.picks.filter((p) => p.product).length >= 2);
      const missing = looks.length < 3 ? 0 : looks.length - kept.length; // say so, never just disappear
      looks = kept;
      if (!looks.length) return fail('No matching products found — try describing it differently.');
      data.directions = { text: words, looks, missing };
      saveData(data);
      if (journey.state === 'directions') renderDirections();
    });
    }
  }

  function pickLook(look) {
    if (!look || !journey.can('PICK')) return;
    dirReq++; // stop updating the looks screen
    const seed = look.picks.filter((p) => p.product && !p.pending);
    startBoard({ direction: { name: look.name, description: look.description, palette: look.palette, signature_motif: look.signature_motif }, seed });
  }

  const directionsBackBtn = $('#directions-back');
  if (directionsBackBtn) directionsBackBtn.addEventListener('click', () => { dirReq++; journey.send('BACK'); });

  // ══════════════════════════════════════
  //  MY PARTIES — each celebration saved on its own
  // ══════════════════════════════════════
  //
  //  The open party is the working copy (partyPlan, directions, board, cart…);
  //  saveData files it in data.parties. Opening another party files this one
  //  and copies that one in, then jumps the journey to where it was left.

  const partiesSection = $('#my-parties');
  const partiesList = $('#parties-list');
  let confirmRemove = null; // party id waiting for a second tap

  function refreshPartyViews() {
    renderHomeCards();
    renderPlanCard();
    updateBucketUI();
    renderCart();
    if (data.directions) renderDirections();
    if (data.board) renderBoard();
    renderMyParties();
  }

  function startNewParty() {
    saveData(data); // file the current party first
    Object.assign(data, M.emptyParty());
    data.currentPartyId = null;
    boardReq++;
    refreshPartyViews();
  }

  function openParty(id) {
    const p = (data.parties || []).find((x) => x.id === id);
    if (!p) return;
    dirReq++; boardReq++; // anything still loading belongs to the old party
    saveData(data);
    M.PARTY_FIELDS.forEach((k) => { data[k] = JSON.parse(JSON.stringify(p[k] == null ? M.emptyParty()[k] : p[k])); });
    data.partyPlan = { ...emptyPlan(), ...data.partyPlan };
    data.partyBucket = M.normalizeCart(data.partyBucket);
    data.currentPartyId = id;
    refreshPartyViews();
    journey.reset(M.resumeStage(p.stage, data), 'OPEN_PARTY');
  }

  function removeParty(id) {
    data.parties = (data.parties || []).filter((x) => x.id !== id);
    if (data.currentPartyId === id) {
      Object.assign(data, M.emptyParty());
      data.currentPartyId = null;
    }
    confirmRemove = null;
    saveData(data);
    refreshPartyViews();
  }

  function renderMyParties() {
    if (!partiesList) return;
    const parties = data.parties || [];
    partiesSection.classList.toggle('hidden', parties.length === 0);
    partiesList.innerHTML = '';
    parties.forEach((p) => {
      const row = document.createElement('div');
      row.className = 'party-row';
      row.dataset.party = p.id;
      const asking = confirmRemove === p.id;
      row.innerHTML = `
        <button type="button" class="party-open">
          <span class="party-title">${escapeHtml(M.partyTitle(p))}</span>
          <span class="party-status">${escapeHtml(M.partyStatus(p))}</span>
          <span class="party-go">Continue →</span>
        </button>
        <button type="button" class="party-remove${asking ? ' asking' : ''}" aria-label="Remove party">${asking ? 'Remove?' : '✕'}</button>`;
      row.querySelector('.party-open').addEventListener('click', () => openParty(p.id));
      row.querySelector('.party-remove').addEventListener('click', () => {
        if (confirmRemove === p.id) removeParty(p.id);
        else { confirmRemove = p.id; renderMyParties(); }
      });
      partiesList.appendChild(row);
    });
  }

  // ══════════════════════════════════════
  //  MOOD BOARD — the chosen look as a full board of real products
  // ══════════════════════════════════════

  // Boards built before the theme fix wrote their name over the user's theme.
  if (data.partyPlan && data.partyPlan.theme && data.partyPlan.theme.source === 'board') {
    data.partyPlan.theme = null;
    saveData(data);
  }

  let boardReq = 0;
  const boardAddBtn = $('#board-add');
  const boardRefreshBtn = $('#board-refresh');

  function boardPicks() {
    const b = data.board;
    if (!b) return [];
    const removed = new Set(b.removed || []);
    return (b.picks || []).filter((p, i) => p.product && !removed.has(i));
  }

  function renderBoardLoading() {
    $('#board-title').textContent = 'Building your board…';
    $('#board-sub').textContent = 'Finding real products that go together';
    $('#board-intro').textContent = 'This takes about 15–30 seconds.';
    $('#board-setup').innerHTML = '<div class="board-tile board-skel board-skel-hero"></div>';
    $('#board-details').innerHTML = Array.from({ length: 6 }, (_, i) =>
      `<div class="board-tile board-skel" style="height:${[180, 230, 200, 240, 190, 220][i]}px"></div>`).join('');
    boardAddBtn.disabled = true;
    boardRefreshBtn.disabled = true;
  }

  function boardTile(p, index, hero) {
    const prod = p.product;
    const tile = document.createElement('div');
    tile.className = 'board-tile' + (hero ? ' board-hero' : '');
    tile.dataset.index = index;
    tile.innerHTML = `
      <a class="board-img"${/^https?:\/\//i.test(prod.link || '') ? ` href="${escapeHtml(prod.link)}" target="_blank" rel="noopener"` : ''}>
        <img src="${escapeHtml(prod.thumbnail || '')}" alt="${escapeHtml(prod.title || p.item_name)}" loading="lazy">
        <span class="board-store">${escapeHtml(prod.retailer || 'Store')} · ${prod.price ? formatCurrency(prod.price) : 'See price'}${prod.fresh ? ' · <span class="fresh-tag">Fresh find</span>' : ''}</span>
      </a>
      <div class="board-caption">${escapeHtml(prod.title || p.item_name)}</div>
      <button class="board-remove" aria-label="Remove from board">✕</button>
      <button type="button" class="heart board-heart${p.saved ? ' on' : ''}" aria-pressed="${!!p.saved}" aria-label="${p.saved ? 'Kept on new boards' : 'Keep this on new boards'}">${p.saved ? '♥' : '♡'}</button>`;
    const img = tile.querySelector('img');
    img.addEventListener('error', () => {
      if (prod.thumb_small && img.src !== prod.thumb_small) { img.src = prod.thumb_small; return; }
      img.replaceWith(Object.assign(document.createElement('div'), { className: 'board-noimg', textContent: p.item_name }));
    });
    tile.querySelector('.board-heart').addEventListener('click', () => {
      p.saved = !p.saved;
      saveData(data);
      renderBoard();
    });
    tile.querySelector('.board-remove').addEventListener('click', () => {
      data.board.removed = [...(data.board.removed || []), index];
      saveData(data);
      renderBoard();
    });
    return tile;
  }

  function boardPendingTile(p, hero) {
    const tile = document.createElement('div');
    tile.className = 'board-tile board-pending' + (hero ? ' board-hero' : '');
    tile.innerHTML = `<div class="board-skel ${hero ? 'board-skel-hero' : ''}" style="${hero ? '' : 'height:190px'}"></div>
      <div class="board-caption">${escapeHtml(p.item_name)}</div>`;
    return tile;
  }

  function renderBoard() {
    const b = data.board;
    if (!b) return;
    clearStageError('board-screen');
    const picks = b.picks || [];
    const removed = new Set(b.removed || []);
    const visible = picks.map((p, i) => ({ p, i })).filter(({ p, i }) => p && (p.pending || p.product) && !removed.has(i));
    const ready = visible.filter(({ p }) => p.product);
    const loading = visible.length - ready.length;
    const stores = [...new Set(ready.map(({ p }) => (p.product.retailer || '').replace(/\.com$/i, '')).filter(Boolean))];
    $('#board-title').textContent = (b.theme && b.theme.name) || 'Your mood board';
    $('#board-sub').textContent = loading
      ? `Finding ${loading} more…`
      : `${ready.length} real product${ready.length === 1 ? '' : 's'}${stores.length ? ' · ' + stores.slice(0, 3).join(', ') : ''}`;
    $('#board-intro').textContent = (b.theme && b.theme.description) || '';
    const src = b.direction && b.direction.source;
    if (src && src.url) $('#board-intro').insertAdjacentHTML('beforeend', ` <span class="inspo-from">Inspired by <a href="${escapeHtml(src.url)}" target="_blank" rel="noopener">${escapeHtml(src.title || src.site)}</a> · ${escapeHtml(src.site || '')}</span>`);

    const setup = $('#board-setup');
    const details = $('#board-details');
    setup.innerHTML = '';
    details.innerHTML = '';
    visible.forEach(({ p, i }) => {
      const tile = p.pending ? boardPendingTile(p, p.shot === 'setup') : boardTile(p, i, p.shot === 'setup');
      (p.shot === 'setup' ? setup : details).appendChild(tile);
    });

    // Same quantities the cart will use (per-guest items scale to the guest count).
    const total = M.subtotal(M.scaleForGuests(M.normalizeCart(ready.map(({ p }) => p)), data.partyPlan.guestCount));
    boardAddBtn.disabled = ready.length === 0 || loading > 0;
    boardAddBtn.textContent = ready.length ? `Add all to cart · ${formatCurrency(total)}` : 'Add all to cart';
    boardRefreshBtn.disabled = false;
  }

  // Returns false if the journey can't start a board right now.
  // From the 3 looks (PICK) or as a fresh take on the same look (DESIGN_BOARD).
  // The board appears as soon as it's planned; tiles fill in as each search returns.
  function startBoard({ direction = null, seed = [] } = {}) {
    if (!journey.send(journey.state === 'directions' ? 'PICK' : 'DESIGN_BOARD')) return false;
    const token = ++boardReq;
    clearStageError('board-screen');
    renderBoardLoading();
    let board = null;

    const fail = (msg) => {
      if (journey.state === 'boarding') journey.send('FAILED');
      data.board = null;
      saveData(data);
      $('#board-title').textContent = 'Your mood board';
      $('#board-sub').textContent = '';
      $('#board-intro').textContent = '';
      $('#board-setup').innerHTML = '';
      $('#board-details').innerHTML = '';
      boardAddBtn.disabled = true;
      boardRefreshBtn.disabled = false;
      showStageError('board-screen', msg, () => { if (journey.state === 'board') startBoard({ direction, seed }); });
    };

    streamNdjson('/api/moodboard', { plan: data.partyPlan, theme_preference: M.themeRequest(data.partyPlan), direction, seed }, (ev) => {
      if (token !== boardReq) return false; // superseded or left
      if (ev.type === 'theme') {
        board = {
          theme: ev.theme || {},
          direction,
          picks: (ev.pieces || []).map((p) => ({ item_name: p.item_name, bucket: p.bucket, shot: p.shot, pending: true })),
          removed: [],
          budget: data.partyPlan.budget || null,
        };
        data.board = board;
        renderBoard();
        journey.send('BOARD_READY');
      } else if (ev.type === 'piece' && board) { // Claude just wrote it; searching now
        board.picks[ev.index] = { item_name: ev.item_name, bucket: ev.bucket, shot: ev.shot, pending: true };
        renderBoard();
      } else if (ev.type === 'pick' && board && board.picks[ev.index]) {
        board.picks[ev.index] = ev.pick;
        renderBoard();
      } else if (ev.type === 'image' && board && board.picks[ev.index] && board.picks[ev.index].product) {
        applyImageEvent(board.picks[ev.index], ev, `.board-tile[data-index="${ev.index}"]`,
          () => token === boardReq, () => { if (data.board === board) saveData(data); });
      }
      return true;
    }).then(({ error }) => {
      if (token !== boardReq) return;
      if (board) board.picks = board.picks.map((p) => (p.pending ? { ...p, pending: false, product: null } : p)); // stream cut short
      if (error && !board) return fail(`Couldn't build a board (${error}).`);
      if (!board) return fail('No board came back — try again.');
      const removed = new Set(board.removed || []);
      if (!board.picks.some((p) => p.product)) return fail('No matching products found — try a different look.');
      board.picks = board.picks.filter((p, i) => p.product && !removed.has(i));
      board.removed = [];
      data.board = board;
      saveData(data);
      renderBoard();
    });
    return true;
  }

  if (boardAddBtn) boardAddBtn.addEventListener('click', () => {
    const picks = boardPicks();
    if (!picks.length || !journey.can('ADD_TO_CART')) return;
    data.partyBucket = M.scaleForGuests(M.normalizeCart(picks), data.partyPlan.guestCount);
    saveData(data);
    updateBucketUI();
    renderCart();
    renderHomeCards();
    journey.send('ADD_TO_CART');
    // Guests decide quantities, so ask now if we don't know yet.
    if (!data.partyPlan.guestCount) openFieldPicker('guestCount');
  });
  // New board: a fresh take on the same look; hearted tiles stay.
  if (boardRefreshBtn) boardRefreshBtn.addEventListener('click', () => startBoard({
    direction: data.board && data.board.direction,
    seed: data.board ? data.board.picks.filter((p) => p.saved && p.product) : [],
  }));
  const hasLooks = () => !!(data.directions && data.directions.looks && data.directions.looks.length);
  const boardBackBtn = $('#board-back');
  if (boardBackBtn) boardBackBtn.addEventListener('click', () => {
    boardReq++;
    journey.send('BACK', { hasDirections: hasLooks() });
    if (journey.state === 'directions') renderDirections();
  });

  const cartBackBtn = $('#cart-back');
  if (cartBackBtn) cartBackBtn.addEventListener('click', () => journey.send('BACK', {
    hasBoard: !!(data.board && data.board.picks && data.board.picks.length),
  }));

  const cartCheckoutBtn = $('#cart-checkout');
  if (cartCheckoutBtn) cartCheckoutBtn.addEventListener('click', () => {
    if (!data.partyBucket.length) return;
    // Checkout lives in the bottom sheet over Home; the cart stays canonical and
    // is adapted to the checkout API shape at the boundary (M.toCheckoutItems).
    journey.send('CHECKOUT');
    openCheckout();
  });

  // ══════════════════════════════════════
  //  EXTRACTED ITEMS IN BOTTOM SHEET
  // ══════════════════════════════════════

  function renderExtractedItemsInSheet(items) {
    sheetItemsList.innerHTML = '';
    sheetProducts.innerHTML = '';

    const grouped = {};
    for (const item of items) {
      const b = item.bucket || 'accent_decor';
      if (!grouped[b]) grouped[b] = [];
      grouped[b].push(item);
    }

    // Render bucket icons
    renderBucketIcons(grouped);

    const checkedKeys = new Set(items.map((_, i) => 'item_' + i));

    for (const bucket of BUCKET_ORDER) {
      const bucketItems = grouped[bucket];
      if (!bucketItems || bucketItems.length === 0) continue;

      const meta = BUCKET_META[bucket] || { label: bucket, icon: '', color: '#6b655d' };

      const section = document.createElement('div');
      section.className = 'extraction-section';

      const header = document.createElement('div');
      header.className = 'extraction-section-header';
      header.style.background = meta.color;
      header.innerHTML = `<span class="extraction-section-title" style="color:white">${meta.icon} ${escapeHtml(meta.label)}</span>
        <span class="extraction-section-subtitle" style="color:rgba(255,255,255,0.8)">${bucketItems.length} item${bucketItems.length > 1 ? 's' : ''}</span>`;
      section.appendChild(header);

      const list = document.createElement('div');
      list.className = 'extracted-items-list';

      bucketItems.forEach((item, bi) => {
        const globalIdx = items.indexOf(item);
        const key = 'item_' + globalIdx;
        const imgUrl = item.source_url || state.inspirationUrls[item.image_index] || '';
        const thumbUrl = buildImageKitCropUrl(imgUrl, item.crop);

        const row = document.createElement('div');
        row.className = 'extracted-item-row';
        row.innerHTML = `<label class="extracted-item-label">
          <input type="checkbox" checked class="extracted-item-check" data-key="${key}">
          ${thumbUrl ? `<div class="extracted-item-thumb"><img src="${escapeHtml(thumbUrl)}" alt="" loading="lazy"></div>` : '<div class="extracted-item-thumb extracted-item-thumb-empty"></div>'}
          <div class="extracted-item-info">
            <span class="extracted-item-name">${escapeHtml(item.item_name)}</span>
            <span class="extracted-item-meta">${typeof item.estimated_price === 'number' ? formatCurrency(item.estimated_price) : escapeHtml(String(item.estimated_price || ''))}</span>
          </div>
        </label>`;

        const cb = row.querySelector('input');
        cb.addEventListener('change', () => {
          if (cb.checked) checkedKeys.add(key);
          else checkedKeys.delete(key);
          findBtn.textContent = `Find Products (${checkedKeys.size})`;
          findBtn.disabled = checkedKeys.size === 0;
        });

        list.appendChild(row);
      });

      section.appendChild(list);
      sheetItemsList.appendChild(section);
    }

    // Find Products button
    const actions = document.createElement('div');
    actions.className = 'checklist-actions';
    actions.style.padding = '12px 16px';
    const findBtn = document.createElement('button');
    findBtn.className = 'btn btn-primary checklist-confirm-btn';
    findBtn.textContent = `Find Products (${checkedKeys.size})`;
    findBtn.addEventListener('click', () => {
      const confirmed = items.filter((_, i) => checkedKeys.has('item_' + i));
      findBtn.disabled = true;
      findBtn.textContent = 'Searching...';
      sheetItemsList.querySelectorAll('input').forEach(cb => cb.disabled = true);
      handleFindProducts(confirmed);
    });
    actions.appendChild(findBtn);
    sheetItemsList.appendChild(actions);
  }

  function renderBucketIcons(grouped) {
    sheetBuckets.innerHTML = '';
    for (const bucket of BUCKET_ORDER) {
      const items = grouped[bucket] || [];
      const meta = BUCKET_META[bucket];
      const btn = document.createElement('button');
      btn.className = 'sheet-bucket-icon' + (items.length > 0 ? '' : '');
      btn.dataset.bucket = bucket;
      btn.innerHTML = `
        <span class="sheet-bucket-emoji">${meta.icon}</span>
        ${items.length > 0 ? `<span class="sheet-bucket-count">${items.length}</span>` : ''}
        <span class="sheet-bucket-label">${meta.label.split(' ')[0]}</span>
      `;
      btn.addEventListener('click', () => {
        $$('.sheet-bucket-icon').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const section = sheetItemsList.querySelectorAll('.extraction-section');
        section.forEach(s => s.style.display = '');
        // scroll to this bucket's section
        const idx = BUCKET_ORDER.indexOf(bucket);
        if (section[idx]) section[idx].scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      sheetBuckets.appendChild(btn);
    }
  }

  // ══════════════════════════════════════
  //  PRODUCT SEARCH
  // ══════════════════════════════════════

  async function handleFindProducts(confirmedItems) {
    sheetProducts.innerHTML = '<div style="text-align:center;padding:20px;"><div class="spinner" style="margin:0 auto;"></div><p style="margin-top:8px;font-size:0.85rem;color:var(--text-light);">Searching products...</p></div>';
    setSheetState('full');

    const allResults = [];
    for (const item of confirmedItems) {
      const [products, kits] = await Promise.all([
        callSearchProducts(item.search_query, 3),
        callSearchKits(item.search_query, 2),
      ]);
      allResults.push({ item, products, kits });
    }

    renderProductResults(allResults);
  }

  function renderProductResults(allResults) {
    sheetProducts.innerHTML = '';

    const heading = document.createElement('div');
    heading.className = 'checklist-heading';
    heading.innerHTML = '<strong>Product Matches</strong><br>Check items to add to your party bucket.';
    sheetProducts.appendChild(heading);

    const list = document.createElement('div');
    list.className = 'product-results-list';

    const selectedProducts = new Map();

    allResults.forEach(({ item, products, kits }) => {
      const combined = [...(kits || []), ...(products || [])];
      if (combined.length === 0) return;

      const groupLabel = document.createElement('div');
      groupLabel.className = 'product-group-label';
      groupLabel.textContent = item.item_name;
      list.appendChild(groupLabel);

      combined.forEach((product, pi) => {
        const key = `${item.item_name}-${pi}`;
        const isFirst = pi === 0;
        if (isFirst) selectedProducts.set(key, { product, bucket: item.bucket });

        const row = document.createElement('div');
        row.className = 'product-result-row';
        row.innerHTML = `<label class="product-result-label">
          <input type="checkbox" ${isFirst ? 'checked' : ''} class="product-result-check" data-key="${escapeHtml(key)}">
          <div class="product-result-image">
            ${product.image ? `<img src="${escapeHtml(product.image)}" alt="" loading="lazy">` : '<div class="product-no-image">No img</div>'}
          </div>
          <div class="product-result-info">
            <span class="product-result-name">${escapeHtml(product.name)}</span>
            <span class="product-result-price">${product.price ? formatCurrency(product.price) : 'Price N/A'}</span>
            <span class="product-result-retailer">${escapeHtml(product.retailer || '')}</span>
            ${product.url ? `<a href="${escapeHtml(product.url)}" target="_blank" rel="noopener" class="product-result-link" onclick="event.stopPropagation()">View &rarr;</a>` : ''}
          </div>
        </label>`;

        const cb = row.querySelector('input');
        cb.addEventListener('change', () => {
          if (cb.checked) selectedProducts.set(key, { product, bucket: item.bucket });
          else selectedProducts.delete(key);
          const total = Array.from(selectedProducts.values()).reduce((s, v) => s + (v.product.price || 0), 0);
          addBtn.textContent = `Add to Bucket (${selectedProducts.size} · ${formatCurrency(total)})`;
          addBtn.disabled = selectedProducts.size === 0;
        });

        list.appendChild(row);
      });
    });

    if (list.children.length === 0) {
      list.innerHTML = '<div class="product-no-results">No products found. Try adjusting your selections.</div>';
    }

    sheetProducts.appendChild(list);

    const actions = document.createElement('div');
    actions.className = 'checklist-actions';
    actions.style.padding = '12px 0';
    const total = Array.from(selectedProducts.values()).reduce((s, v) => s + (v.product.price || 0), 0);
    const addBtn = document.createElement('button');
    addBtn.className = 'btn btn-primary checklist-confirm-btn';
    addBtn.textContent = `Add to Bucket (${selectedProducts.size} · ${formatCurrency(total)})`;
    addBtn.disabled = selectedProducts.size === 0;
    addBtn.addEventListener('click', () => {
      addProductsToBucket(selectedProducts);
      addBtn.disabled = true;
      addBtn.textContent = 'Added!';
      list.querySelectorAll('input').forEach(cb => cb.disabled = true);
    });
    actions.appendChild(addBtn);
    sheetProducts.appendChild(actions);
  }

  function addProductsToBucket(selectedProducts) {
    for (const [, { product, bucket }] of selectedProducts) {
      data.partyBucket.push(M.normalizeLine({
        item_name: product.name,
        bucket: bucket || 'accent_decor',
        quantity: 1,
        product: { title: product.name, retailer: product.retailer || 'Google Shopping', link: product.url || '', price: product.price || 0, thumbnail: product.image || '' },
      }));
    }
    saveData(data);
    updateBucketUI();
    addChatMessage('assistant', `Added ${selectedProducts.size} items to your bucket! Total: ${formatCurrency(getBucketTotal())}.`);
  }

  // ══════════════════════════════════════
  //  CHAT DRAWER
  // ══════════════════════════════════════

  function openChatDrawer() {
    state.chatOpen = true;
    chatDrawer.classList.add('open');
    chatDrawerBackdrop.classList.remove('hidden');
    scrollChatToBottom();
  }

  function closeChatDrawer() {
    state.chatOpen = false;
    chatDrawer.classList.remove('open');
    chatDrawerBackdrop.classList.add('hidden');
  }

  chatOpenBtn.addEventListener('click', openChatDrawer);
  chatDrawerClose.addEventListener('click', closeChatDrawer);
  chatDrawerBackdrop.addEventListener('click', closeChatDrawer);

  function addChatMessage(role, text) {
    const el = document.createElement('div');
    el.className = `chat-message ${role}`;
    el.innerHTML = escapeHtml(text).replace(/\n/g, '<br>');
    chatMessages.appendChild(el);
    data.chatHistory.push({ role, text });
    saveData(data);
    scrollChatToBottom();
  }

  function scrollChatToBottom() {
    requestAnimationFrame(() => {
      chatMessages.scrollTop = chatMessages.scrollHeight;
    });
  }

  // Chat send
  chatSendBtn.addEventListener('click', handleChatSend);
  chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleChatSend();
    }
  });

  // Auto-resize textarea
  chatInput.addEventListener('input', () => {
    chatInput.style.height = 'auto';
    chatInput.style.height = Math.min(chatInput.scrollHeight, 120) + 'px';
  });

  async function handleChatSend() {
    // One agent turn at a time: while thinking, keep the draft and ignore sends.
    if (agent.state !== 'idle') return;
    const text = chatInput.value.trim();
    if (!text && pendingChatImages.length === 0) return;

    chatInput.value = '';
    chatInput.style.height = 'auto';

    // If user has images pending, handle as direct inspiration upload
    if (pendingChatImages.length > 0) {
      const images = pendingChatImages.map(img => ({
        base64: img.base64,
        mediaType: img.mediaType,
      }));
      pendingChatImages = [];
      renderChatImagePreview();

      if (text) addChatMessage('user', text);
      addChatMessage('user', `Uploaded ${images.length} image${images.length > 1 ? 's' : ''} for analysis.`);
      addChatMessage('assistant', 'Analyzing your images...');

      const { items, error } = await callExtractItems(images, []);
      if (error) {
        addChatMessage('assistant', `Sorry — I couldn't analyze those images (${error}).`);
        return;
      }
      state.extractedItems = items;
      data.extractedItems = items;
      saveData(data);
      closeChatDrawer();
      renderExtractedItemsInSheet(items);
      if (items.length > 0) {
        sheetThemeName.textContent = 'Your Party Items';
        sheetItemCount.textContent = `${items.length} items found`;
        setSheetState('half');
      }
      return;
    }

    if (text) addChatMessage('user', text);
    await runAgent(text);
  }

  // ── Agent loop: idle → thinking → (tools → thinking)* → idle ──
  // Bounded to M.MAX_AGENT_TURNS model calls; messages are appended through
  // M.pushMessage so roles always alternate, even after an error.
  function setAgentBusy(busy) {
    if (chatSendBtn) chatSendBtn.disabled = busy;
    chatDrawer.classList.toggle('agent-busy', busy);
  }

  function showTyping() {
    const el = document.createElement('div');
    el.className = 'chat-message assistant';
    el.innerHTML = '<div class="typing-dots"><span></span><span></span><span></span></div>';
    chatMessages.appendChild(el);
    scrollChatToBottom();
    return el;
  }

  async function runAgent(userText) {
    if (!agent.send('SEND')) return false;
    setAgentBusy(true);
    M.pushMessage(state.apiMessages, 'user', userText);
    try {
      for (let turn = 0; turn < M.MAX_AGENT_TURNS; turn++) {
        const typingEl = showTyping();
        const result = await callClaude(state.apiMessages);
        typingEl.remove();

        if (!result || result.error || !Array.isArray(result.content)) {
          addChatMessage('assistant', 'Sorry, something went wrong. ' + ((result && result.error) || ''));
          agent.send('ERROR');
          return false;
        }

        const content = result.content;
        M.pushMessage(state.apiMessages, 'assistant', content);
        const texts = content.filter(b => b.type === 'text').map(b => b.text);
        if (texts.length > 0) addChatMessage('assistant', texts.join('\n'));

        const toolUses = content.filter(b => b.type === 'tool_use');
        if (toolUses.length === 0) { agent.send('DONE'); return true; }

        const toolResults = [];
        for (const tool of toolUses) toolResults.push(await processToolCall(tool));
        M.pushMessage(state.apiMessages, 'user', toolResults);
        saveData(data);
      }
      // Turn budget spent: stop rather than loop (and bill) indefinitely.
      addChatMessage('assistant', "I've made those updates — tell me what you'd like next.");
      agent.send('DONE');
      return true;
    } finally {
      if (agent.state !== 'idle') agent.send('ERROR');
      setAgentBusy(false);
    }
  }

  // Each tool result tells the agent what changed AND where the app now is,
  // so its next turn is grounded in real state rather than its own guess.
  function toolResult(tool, text, isError) {
    const r = { type: 'tool_result', tool_use_id: tool.id, content: `${text}\n[stage: ${journey.state}]` };
    if (isError) r.is_error = true;
    return r;
  }

  async function processToolCall(tool) {
    const inp = tool.input || {};

    if (tool.name === 'update_party_plan') {
      const { changed, invalidatedTheme } = applyPlanUpdate(inp, { flash: true });
      const recorded = changed.map(k => {
        const v = data.partyPlan[k];
        return { eventType: `type=${v}`, budget: `budget=$${v}`, guestCount: `people=${v}`, setting: `setting=${v}`, themePreference: `theme=${v}`,
          honoreeName: `name=${v}`, honoreeAge: `age=${v}`, partyDate: `date=${v}` }[k];
      });
      return toolResult(tool,
        `Plan updated (${recorded.join(', ') || 'no changes'}).` +
        (invalidatedTheme ? ' The previously chosen theme no longer matches and was cleared.' : '') +
        (journey.can('DESCRIBE') ? ' You may call show_looks when you know what they are celebrating.' : ''));
    }

    if (tool.name === 'show_looks') {
      const text = String(inp.description || '').trim();
      if (!text) return toolResult(tool, 'show_looks needs a description of the celebration.', true);
      if (!journey.can('DESCRIBE')) {
        return toolResult(tool, `Can't show looks right now — the user is ${M.STAGE_DESCRIPTION[journey.state]}. Try again once that finishes.`, true);
      }
      closeChatDrawer();
      startDirections(text, { keepPlan: true });
      return toolResult(tool, `Showing 3 looks for "${text}". The user picks one by tapping it.`);
    }

    if (tool.name === 'update_party_bucket') {
      const results = [];
      for (const action of (inp.actions || [])) {
        if (action.action === 'add' && action.item_name) {
          data.partyBucket.push(M.normalizeLine({
            item_name: action.item_name,
            product: { title: action.item_name, price: action.price || 0, retailer: action.store || 'Amazon' },
          }));
          results.push(`Added "${action.item_name}"`);
        } else if (action.action === 'remove') {
          const idx = M.findLineByName(data.partyBucket, action.item_name);
          if (idx !== -1) {
            results.push(`Removed "${data.partyBucket[idx].item_name}"`);
            data.partyBucket.splice(idx, 1);
          } else {
            results.push(`No cart line matched "${action.item_name}"`);
          }
        }
      }
      commitCart();
      return toolResult(tool, results.join('. ') + `. Cart: ${data.partyBucket.length} lines, ${formatCurrency(getBucketTotal())}.`);
    }

    return toolResult(tool, `Unknown tool "${tool.name}".`, true);
  }

  // Chat image uploads
  let pendingChatImages = [];

  chatUploadBtn.addEventListener('click', () => chatUploadInput.click());

  chatUploadInput.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files);
    for (const file of files) {
      if (!file.type.startsWith('image/') || pendingChatImages.length >= 10) continue;
      const dataUrl = await compressImage(file, 800, 0.8);
      const parsed = dataUrlToBase64(dataUrl);
      if (parsed) pendingChatImages.push({ ...parsed, dataUrl });
    }
    chatUploadInput.value = '';
    renderChatImagePreview();
  });

  function renderChatImagePreview() {
    if (pendingChatImages.length === 0) {
      chatImagePreview.classList.add('hidden');
      chatImagePreview.innerHTML = '';
      return;
    }
    chatImagePreview.classList.remove('hidden');
    chatImagePreview.innerHTML = pendingChatImages.map((img, i) => `
      <div class="chat-preview-thumb">
        <img src="${img.dataUrl}" alt="Upload ${i + 1}">
        <button class="chat-preview-remove" data-idx="${i}">&times;</button>
      </div>
    `).join('') + `<span style="font-size:0.75rem;color:var(--text-light)">${pendingChatImages.length}/10</span>`;

    chatImagePreview.querySelectorAll('.chat-preview-remove').forEach(btn => {
      btn.addEventListener('click', () => {
        pendingChatImages.splice(parseInt(btn.dataset.idx), 1);
        renderChatImagePreview();
      });
    });
  }

  // ══════════════════════════════════════
  //  BUCKET MANAGEMENT
  // ══════════════════════════════════════

  function getBucketTotal() {
    return M.subtotal(data.partyBucket);
  }

  function updateBucketUI() {
    const count = data.partyBucket.length;
    bucketCountBadge.textContent = count;
    sheetItemCount.textContent = `${count} item${count === 1 ? '' : 's'}`;
    bucketTotalPrice.textContent = formatCurrency(getBucketTotal());
    bucketCheckoutBtn.disabled = count === 0;
    bucketCheckoutBtn.textContent = count > 0 ? `Checkout (${formatCurrency(getBucketTotal())})` : 'Checkout';
  }

  // ══════════════════════════════════════
  //  ZOOM MODAL
  // ══════════════════════════════════════

  function showZoomModal(imageUrl, bbox, label) {
    zoomModalLabel.textContent = label || '';
    zoomModalImageWrap.innerHTML = '';

    if (bbox && bbox.length >= 4) {
      const div = document.createElement('div');
      div.style.cssText = `width:300px;height:300px;${buildBboxThumbnailStyle(imageUrl, bbox)}`;
      zoomModalImageWrap.appendChild(div);
    } else {
      const img = document.createElement('img');
      img.src = imageUrl;
      img.alt = label || '';
      zoomModalImageWrap.appendChild(img);
    }

    zoomModal.classList.remove('hidden');
  }

  zoomModalClose.addEventListener('click', () => zoomModal.classList.add('hidden'));
  zoomModal.querySelector('.zoom-modal-backdrop').addEventListener('click', () => zoomModal.classList.add('hidden'));

  // ══════════════════════════════════════
  //  CONTEXT MENU
  // ══════════════════════════════════════

  let contextMenuTarget = null;

  function showContextMenu(x, y, anchor) {
    contextMenuTarget = anchor;
    contextMenu.style.left = Math.min(x, window.innerWidth - 200) + 'px';
    contextMenu.style.top = Math.min(y, window.innerHeight - 200) + 'px';
    contextMenu.classList.remove('hidden');
  }

  document.addEventListener('click', (e) => {
    if (!contextMenu.contains(e.target)) {
      contextMenu.classList.add('hidden');
    }
  });

  $$('.context-menu-item').forEach(item => {
    item.addEventListener('click', () => {
      const action = item.dataset.action;
      contextMenu.classList.add('hidden');
      if (!contextMenuTarget) return;

      if (action === 'zoom' && data.spacePhoto) {
        showZoomModal(data.spacePhoto, null, contextMenuTarget.label);
      } else if (action === 'find-products') {
        openChatDrawer();
        chatInput.value = `Find products for ${contextMenuTarget.label}`;
        handleChatSend();
      } else if (action === 'remove') {
        const dot = $(`[data-anchor-id="${contextMenuTarget.id}"]`);
        if (dot) dot.remove();
      }
    });
  });

  // ══════════════════════════════════════
  //  CHECKOUT (UCP)
  // ══════════════════════════════════════

  let stripeInstance = null;
  let stripeCardElement = null;
  let checkoutPlan = null;

  function getStripe() {
    if (!stripeInstance && window.Stripe) {
      stripeInstance = window.Stripe(localStorage.getItem('partyplanner_stripe_pk') || 'pk_test_placeholder');
    }
    return stripeInstance;
  }

  // Sheet mode: browse → checkout → results → (Done) browse.
  async function openCheckout() {
    if (data.partyBucket.length === 0) return;
    setSheetMode('checkout');
    setSheetState('full');
    resetPlaceOrderBtn();
    await renderCheckoutSummary();
    initStripeElements();
  }

  function resetPlaceOrderBtn() {
    const btn = $('#checkout-place-order-btn');
    btn.disabled = false;
    btn.textContent = 'Place Order';
  }

  bucketCheckoutBtn.addEventListener('click', openCheckout);

  function initStripeElements() {
    const stripe = getStripe();
    if (!stripe || stripeCardElement) return;
    const elements = stripe.elements();
    stripeCardElement = elements.create('card', {
      style: { base: { fontSize: '16px', color: '#1f1c19', '::placeholder': { color: '#b5aea4' } } },
    });
    stripeCardElement.mount('#stripe-card-element');
    stripeCardElement.on('change', (event) => {
      const el = $('#stripe-card-errors');
      if (el) el.textContent = event.error ? event.error.message : '';
    });
  }

  async function renderCheckoutSummary() {
    const summaryEl = $('#checkout-summary');
    const retailersEl = $('#checkout-retailers');

    summaryEl.innerHTML = '<div style="text-align:center;padding:10px;"><div class="spinner" style="margin:0 auto;"></div></div>';

    const plan = await postJson('/api/checkout/plan', { items: M.toCheckoutItems(data.partyBucket) });
    checkoutPlan = plan.error ? { retailers: [], unsupported: [] } : plan;

    const total = getBucketTotal();

    let html = '';
    for (const r of (checkoutPlan.retailers || [])) {
      const badge = r.method === 'ucp'
        ? '<span class="checkout-badge ucp">UCP</span>'
        : '<span class="checkout-badge amazon">Cart Link</span>';
      html += `<div class="checkout-retailer-group">
        <div class="checkout-retailer-header"><strong>${escapeHtml(r.name)}</strong>${badge}</div>
        <div class="checkout-retailer-items">
          ${r.items.map(it => `<div class="checkout-line-item"><span>${escapeHtml(it.name)}</span><span>${formatCurrency(it.price * (it.quantity || 1))}</span></div>`).join('')}
        </div>
        <div class="checkout-retailer-subtotal">Subtotal: ${formatCurrency(r.total)}</div>
      </div>`;
    }

    if ((checkoutPlan.unsupported || []).length > 0) {
      html += `<div class="checkout-retailer-group">
        <div class="checkout-retailer-header"><strong>Other</strong><span class="checkout-badge other">Direct</span></div>
        <div class="checkout-retailer-items">
          ${checkoutPlan.unsupported.map(it => `<div class="checkout-line-item"><span>${escapeHtml(it.name)}</span><span>${formatCurrency(it.price)}</span></div>`).join('')}
        </div>
      </div>`;
    }

    retailersEl.innerHTML = html;
    summaryEl.innerHTML = `<div class="checkout-summary-total"><strong>Total (${data.partyBucket.length} items)</strong><strong>${formatCurrency(total)}</strong></div>`;
  }

  $('#checkout-place-order-btn').addEventListener('click', handlePlaceOrder);

  async function handlePlaceOrder() {
    const btn = $('#checkout-place-order-btn');
    btn.disabled = true;
    btn.textContent = 'Processing...';

    const buyerInfo = {
      firstName: ($('#checkout-name').value.trim().split(' ')[0]) || '',
      lastName: ($('#checkout-name').value.trim().split(' ').slice(1).join(' ')) || '',
      email: $('#checkout-email').value.trim(),
      address: {
        street: $('#checkout-street').value.trim(),
        city: $('#checkout-city').value.trim(),
        state: $('#checkout-state').value.trim(),
        zip: $('#checkout-zip').value.trim(),
        country: 'US',
      },
    };

    if (!buyerInfo.email || !buyerInfo.address.street) {
      resetPlaceOrderBtn();
      alert('Please fill in your email and shipping address.');
      return;
    }

    let stripeToken = null;
    const stripe = getStripe();
    if (stripe && stripeCardElement) {
      try {
        const { token, error } = await stripe.createToken(stripeCardElement);
        if (error) {
          $('#stripe-card-errors').textContent = error.message;
          resetPlaceOrderBtn();
          return;
        }
        stripeToken = token.id;
      } catch (err) {
        console.error('Stripe error:', err);
      }
    }

    const results = [];
    for (const retailer of (checkoutPlan.retailers || [])) {
      if (retailer.method === 'ucp') {
        try {
          const createRes = await fetch('/api/checkout/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ retailerKey: retailer.key, items: retailer.items, buyerInfo }),
          });
          const session = await createRes.json();

          if (session.error || session.fallback) {
            results.push({ retailer: retailer.name, status: 'fallback', items: retailer.items, message: session.error || 'UCP unavailable' });
            continue;
          }

          if (stripeToken && session.sessionId) {
            const completeRes = await fetch('/api/checkout/complete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ retailerKey: retailer.key, sessionId: session.sessionId, paymentToken: { token: stripeToken, handlerId: 'com.stripe' } }),
            });
            const order = await completeRes.json();
            results.push({ retailer: retailer.name, status: order.error ? 'fallback' : 'completed', orderId: order.orderId, orderUrl: order.orderUrl, message: order.error });
          } else {
            results.push({ retailer: retailer.name, status: 'fallback', message: 'No payment token' });
          }
        } catch (err) {
          results.push({ retailer: retailer.name, status: 'fallback', items: retailer.items, message: err.message });
        }
      } else if (retailer.method === 'cart_url' && retailer.cartUrl) {
        results.push({ retailer: retailer.name, status: 'cart_url', cartUrl: retailer.cartUrl });
      }
    }

    showCheckoutResults(results);
  }

  function showCheckoutResults(results) {
    let html = '<div class="checkout-success"><div class="checkout-success-icon">&#x2714;</div><h4>Checkout Summary</h4>';
    for (const r of results) {
      if (r.status === 'completed') {
        html += `<div class="checkout-result-item checkout-result-success"><strong>${escapeHtml(r.retailer)}</strong> — Order placed!</div>`;
      } else if (r.status === 'cart_url') {
        html += `<div class="checkout-result-item checkout-result-cart"><strong>${escapeHtml(r.retailer)}</strong><a href="${escapeHtml(r.cartUrl)}" target="_blank" class="btn btn-primary btn-sm">Open Cart</a></div>`;
      } else {
        const links = (r.items || []).filter(it => it.url).map(it => `<a href="${escapeHtml(it.url)}" target="_blank" class="product-result-link">${escapeHtml(it.name)}</a>`).join('');
        html += `<div class="checkout-result-item checkout-result-fallback"><strong>${escapeHtml(r.retailer)}</strong> — ${escapeHtml(r.message || 'Use links')}<div class="checkout-fallback-links">${links}</div></div>`;
      }
    }
    html += `<p style="margin-top:8px;font-size:0.85rem;color:var(--text-light)">${data.partyBucket.length} items — ${formatCurrency(getBucketTotal())}</p>`;
    html += '<button class="btn btn-primary" id="checkout-done-btn" style="margin-top:16px">Done</button></div>';

    setSheetMode('results');
    checkoutResultsEl.innerHTML = html;
    $('#checkout-done-btn').addEventListener('click', () => {
      data.partyBucket = [];
      saveData(data);
      updateBucketUI();
      renderCart();
      setSheetMode('browse');
      setSheetState('collapsed');
      resetPlaceOrderBtn();
      if (journey.state !== 'home') journey.send('HOME');
    });
  }

  // ══════════════════════════════════════
  //  SETTINGS
  // ══════════════════════════════════════

  settingsBtn.addEventListener('click', () => openModal('settings-modal'));

  settingsForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const key = $('#openai-key').value.trim();
    if (key) localStorage.setItem('partyplanner_openai_key', key);
    else localStorage.removeItem('partyplanner_openai_key');
    closeModal('settings-modal');
  });

  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  $$('.modal-close, [data-modal]').forEach(el => {
    el.addEventListener('click', () => {
      const modalId = el.dataset.modal;
      if (modalId) closeModal(modalId);
    });
  });

  $$('.modal-backdrop').forEach(backdrop => {
    backdrop.addEventListener('click', () => {
      const modal = backdrop.closest('.modal');
      if (modal) closeModal(modal.id);
    });
  });

  // ══════════════════════════════════════
  //  INIT
  // ══════════════════════════════════════

  function init() {
    updateBucketUI();

    renderHomeCards();
    renderPlanCard();
    if (data.partyPlan && data.partyPlan.theme) {
      sheetThemeName.textContent = data.partyPlan.theme.name || '';
    }

    // Rebuild the persisted stages' screens so a resumed journey (and Back) has content.
    if (data.directions) renderDirections();
    if (data.board) renderBoard();
    renderCart();
    saveData(data); // files a party saved before My Parties existed
    renderMyParties();

    // Restore chat transcript (the agent's API context was rebuilt from it in `state`)
    if (data.chatHistory && data.chatHistory.length > 0) {
      chatMessages.innerHTML = '';
      data.chatHistory.forEach(msg => {
        const el = document.createElement('div');
        el.className = `chat-message ${msg.role}`;
        el.innerHTML = escapeHtml(msg.text).replace(/\n/g, '<br>');
        chatMessages.appendChild(el);
      });
    }

    renderStage(journey.state);
  }

  window.app = {
    removeBucketItem(id) {
      data.partyBucket = data.partyBucket.filter(b => b.id !== id);
      commitCart();
    },
    changeQuantity(id, delta) {
      const item = data.partyBucket.find(b => b.id === id);
      if (!item) return;
      const newQty = (item.quantity || 1) + delta;
      if (newQty < 1) { this.removeBucketItem(id); return; }
      item.quantity = newQty;
      commitCart();
    },
  };

  // Read-only debugging/automation handle (DX + AX): what stage, what's legal next,
  // and the recent transition log. Add ?debug to the URL to log every transition.
  window.partyplanner = {
    snapshot,
    describe: describeAppState,
    get history() { return journey.history.slice(); },
    machines: M,
  };

  init();
})();
