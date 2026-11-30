// The name bank: party names written (and edited) by people, so the looks
// sound like a real party, not AI. Claude picks one that fits its look, or
// writes a new one only when none fits.
//
// candidates({ text, plan, today }) → up to 8 names that fit this party,
// best first, with {Name} and {Age} filled in.

const BANK = require('../data/names.json').names;

const SEASONS = ['winter', 'winter', 'spring', 'spring', 'spring', 'summer', 'summer', 'summer', 'fall', 'fall', 'fall', 'winter'];
const seasonOf = (date) => SEASONS[date.getMonth()];

function occasionOf(text, plan = {}) {
  const t = `${plan.eventType || ''} ${text || ''}`.toLowerCase();
  const age = parseInt(plan.honoreeAge, 10);
  if (/\b(1st|first)\s+birthday|turning\s+(1|one)\b/.test(t) || (age === 1 && /birthday/.test(t))) return 'first birthday';
  if (/baby\s*shower|sprinkle/.test(t)) return 'baby shower';
  if (/bridal\s*shower/.test(t)) return 'bridal shower';
  if (/birthday|bday/.test(t)) return 'birthday';
  if (/retire/.test(t)) return 'retirement';
  if (/graduat|\bgrad\b/.test(t)) return 'graduation';
  if (/diwali/.test(t)) return 'diwali';
  if (/anniversar/.test(t)) return 'anniversary';
  return null;
}

const has = (text, word) => new RegExp(`(^|[^a-z])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(text);

function fill(name, plan) {
  return name
    .replace(/\{Name\}/g, String(plan.honoreeName || '').trim())
    .replace(/\{Age\}/g, String(parseInt(plan.honoreeAge, 10) || ''));
}

function candidates({ text = '', plan = {}, today = new Date() } = {}) {
  const occasion = occasionOf(text, plan);
  const words = `${text} ${plan.themePreference || ''}`.toLowerCase();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(plan.partyDate || '')) ? new Date(`${plan.partyDate}T12:00:00`) : today;
  const season = seasonOf(date);
  const age = parseInt(plan.honoreeAge, 10) || null;
  const scored = [];
  for (const n of BANK) {
    const occ = n.occasions || ['any'];
    if (!occ.includes('any') && !occ.includes(occasion)) continue;
    if (n.ages && !(age && n.ages.includes(age))) continue;
    if (/\{Name\}/.test(n.name) && !plan.honoreeName) continue;
    if (/\{Age\}/.test(n.name) && !age) continue;
    if ((n.requires || []).some((w) => !has(words, w))) continue;
    const seasons = n.seasons || ['any'];
    if (!seasons.includes('any') && !seasons.includes(season)) continue;
    const themes = (n.themes || ['any']).filter((t) => t !== 'any');
    const hits = themes.filter((t) => has(words, t)).length;
    const open = (n.themes || []).includes('any');
    if (!hits && !open) continue; // a dinosaur name for a unicorn party is wrong
    // an age pun ("Roar, I'm Four") beats a generic one ("Roar Into {Age}")
    scored.push({ name: fill(n.name, plan), score: hits * 10 + (n.ages ? 5 : 0) + (occ.includes(occasion) ? 2 : 0) + (seasons.includes(season) ? 1 : 0) });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 8).map((s) => s.name);
}

module.exports = { candidates, occasionOf, seasonOf };
