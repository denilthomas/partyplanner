// Named characters get their own catalog theme, so a Spider-Man party only
// shows Spider-Man (or plain, unbranded) items, never Batman. Names are in
// the form catalog norm() produces (lowercase, singular).

const CHARACTERS = [
  { name: 'spider-man', re: /spider[\s-]?m[ae]n|spidey/i },
  { name: 'batman', re: /bat[\s-]?man\b/i },
  { name: 'avenger', re: /avengers?\b/i },
  { name: 'iron man', re: /iron[\s-]?man\b/i },
  { name: 'captain america', re: /captain[\s-]?america/i },
  { name: 'wonder woman', re: /wonder[\s-]?woman/i },
  { name: 'hulk', re: /\bhulk\b/i },
  { name: 'transformer', re: /transformers?\b|optimus prime/i },
  { name: 'superman', re: /super[\s-]?man\b/i },
  { name: 'black panther', re: /black[\s-]?panther/i },
  { name: 'bluey', re: /\bbluey\b/i },
  { name: 'paw patrol', re: /paw[\s-]?patrol/i },
];
const NAMES = new Set(CHARACTERS.map((c) => c.name));

// Every character a piece of text mentions.
function charactersIn(...texts) {
  const s = texts.flat().filter(Boolean).join(' ');
  return CHARACTERS.filter((c) => c.re.test(s)).map((c) => c.name);
}

// The one character a user's answer names ("Spider-Man", "spiderman"), else null.
function characterOf(text) {
  const hits = charactersIn(text);
  return hits.length === 1 ? hits[0] : null;
}

// Spelling variants collapse to one name: "spiderman" → "spider-man".
function canonical(word) {
  const hits = charactersIn(word);
  return hits.length === 1 ? hits[0] : word;
}

module.exports = { CHARACTERS, NAMES, charactersIn, characterOf, canonical };
