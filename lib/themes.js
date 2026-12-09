// Which themes people can pick: only ones with enough kept items to build
// three looks from the catalog. Also matches what someone typed to a theme
// and suggests the closest stocked ones when we don't carry it.

const { SEED } = require('./seed');
const { norm } = require('./catalog');
const { characterOf } = require('./characters');

const SEASONS = ['winter', 'winter', 'spring', 'spring', 'spring', 'summer', 'summer', 'summer', 'fall', 'fall', 'fall', 'winter'];
const MIN_ITEMS = Number(process.env.MIN_THEME_ITEMS) || 8;
const THEMES = SEED.themes.map((t) => ({ ...t, key: norm(t.theme), label: t.label || t.theme }));

// birthday / first birthday / baby shower … and who it's for
function fitsOccasion(t, occasion, who) {
  const o = String(occasion || '').toLowerCase();
  if (t.kids && (who === 'adult' || who === 'one' || (o && !/birthday/.test(o)))) return false;
  if (!o) return true;
  const occ = t.occasions || ['any'];
  if (occ.includes('any')) return true;
  if (/first birthday|turning 1|1st birthday/.test(o) || who === 'one') return occ.includes('first birthday');
  return occ.some((x) => o.includes(x) || (x === 'birthday' && /birthday/.test(o) && !/first/.test(o)));
}

// A typed theme → one of ours, or null. "spiderman", "Cherries", "dino party".
function matchTheme(text) {
  const q = norm(String(text || ''));
  if (!q) return null;
  const ch = characterOf(text);
  if (ch) return THEMES.find((t) => t.key === ch) || null;
  const words = q.split(/\s+/).map(norm);
  return THEMES.find((t) => t.key === q || norm(t.label) === q || norm(t.word) === q)
    || THEMES.find((t) => [t.key, norm(t.word), norm(t.label)].some((k) => k.split(' ').every((w) => words.includes(norm(w)))))
    // "dino" → dinosaurs, "unicorn" → unicorns
    || THEMES.find((t) => !t.key.includes(' ') && words.some((w) => w.length >= 4 && t.key.startsWith(w)))
    || null;
}

// stock: { [key]: { approved, photo } }
function rankThemes({ occasion, who, month, into, stock = {}, limit = 8 }) {
  const season = month ? SEASONS[(Number(month) - 1 + 12) % 12] : null;
  const interest = into && into !== 'surprise' ? norm(characterOf(into) || into) : null;
  return THEMES
    .filter((t) => (stock[t.key] || {}).approved >= MIN_ITEMS && fitsOccasion(t, occasion, who))
    .map((t) => {
      const hits = interest ? [t.key, ...(t.into || []).map(norm)].filter((k) => k === interest || k.includes(interest) || interest.includes(k)).length : 0;
      const inSeason = season && t.seasons ? (t.seasons.includes(season) ? 3 : -4) : 0;
      return { t, s: hits * 10 + inSeason + Math.min(stock[t.key].approved, 30) / 10 };
    })
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map(({ t }) => ({ theme: t.theme, label: t.label, count: stock[t.key].approved, photo: stock[t.key].photo || null, interest_match: !!interest && [t.key, ...(t.into || []).map(norm)].some((k) => k === interest || k.includes(interest) || interest.includes(k)) }));
}

module.exports = { THEMES, MIN_ITEMS, SEASONS, fitsOccasion, matchTheme, rankThemes };
