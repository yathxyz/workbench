// A session's short permanent number (design §3.8.3), as written or as spoken: "12a1",
// "12 alpha 1". The server's twin is Number::read in crates/wb-web/src/number.rs, and
// number/said.json there holds both to the same answers.
const LETTERS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliett', 'kilo', 'lima', 'mike',
  'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango', 'uniform', 'victor', 'whiskey', 'xray', 'yankee', 'zulu'];
const COUNTS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
const WORDS = new Map<string, string>([
  ...LETTERS.map(w => [w, w[0]] as const), ['alfa', 'a'], ['juliet', 'j'], ...COUNTS.map((w, i) => [w, String(i + 1)] as const),
]);
// The longest first: "sixteen" also starts with "six".
const NAMES = [...WORDS.keys()].sort((a, b) => b.length - a.length);

/* `run` as words of the phonetic alphabet and counts, without anything left over. */
function words(run: string): string[] | null {
  const parts: string[] = [];
  while (run) {
    const name = NAMES.find(w => run.startsWith(w));
    if (!name) return null;
    parts.push(WORDS.get(name)!); run = run.slice(name.length);
  }
  return parts;
}
/* Numbers and letters in turn; several letters make one level. */
function join(levels: string[], parts: string[]): string[] | null {
  const out = [...levels];
  for (const part of parts) {
    if (/\d/.test(part) !== (out.length % 2 === 0)) {
      if (/\d/.test(part) || !out.length) return null;
      out.push(out.pop()! + part);
    } else out.push(part);
  }
  return parts.length ? out : null;
}
/* The number that `said` names, as it is written, or null: nothing is guessed. */
export function readNumber(said: string): string | null {
  let levels: string[] | null = [];
  for (const run of said.trim().toLowerCase().match(/[0-9]+|[^0-9]+/g) ?? []) {
    if (!levels) return null;
    if (/^[0-9]/.test(run)) { levels = run[0] === '0' || +run > 0xffffffff ? null : join(levels, [run]); continue; }
    const word = run.replace(/[\s-]+/g, ''), spelled = words(word);
    // More than three plain letters are words, not a place.
    levels = (spelled && join(levels, spelled)) ?? (/^[a-z]{1,3}$/.test(word) ? join(levels, [...word]) : null);
  }
  return levels?.join('') || null;
}
