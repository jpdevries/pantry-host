/**
 * Plural-tolerant name search, for pantry names and recipe titles.
 *
 * A plain substring match missed "Strawberries" for "berry" and "Egg" for
 * "eggs", so these also look for the other form (singular or plural) of the
 * last word. That only ever adds results to the substring match.
 *
 * - `nameSearchGlobs` is for SQL: SQLite GLOB patterns that the
 *   `ingredients(name:)` and `recipes(title:)` resolvers OR with their LIKE.
 * - `nameMatcher` is for lists already in the browser (the pantry and recipe
 *   pages' filter boxes), and includes the substring match.
 *
 * Most other forms match a whole word, because a bare singular is a prefix of
 * unrelated names: "peas" must not find Peanut Butter, nor "oats" Goat Cheese.
 * y/ies matches anywhere, so "berry" finds Strawberries.
 *
 * The globs are ported to packages/server/src/name_search.rs: change both. The
 * cases in name-search-cases.json run against all three.
 */

interface OtherForm {
  text: string;
  wholeWord: boolean;
}

/** `q` is trimmed and lowercased. */
function otherForms(q: string): OtherForm[] {
  // GLOB wildcards typed by the user stay literal: leave those to the substring match.
  if (/[*?[\]]/.test(q)) return [];

  const word = /[a-z]*$/.exec(q)![0];
  const head = q.slice(0, q.length - word.length);
  if (word.length < 3) return [];

  const forms: OtherForm[] = [];
  const anywhere = (w: string) => forms.push({ text: head + w, wholeWord: false });
  const wholeWord = (w: string) => {
    if (w.length >= 3) forms.push({ text: head + w, wholeWord: true });
  };

  // Singular typed. A plural in -s or -es already contains it.
  if (/[^aeiou]y$/.test(word)) anywhere(word.slice(0, -1) + 'ies');
  if (/fe?$/.test(word)) wholeWord(word.replace(/fe?$/, 'ves'));

  // Plural typed. A wrong guess ("chives" → "chif") is not a word, so it finds nothing.
  if (/.[^aeiou]ies$/.test(word)) anywhere(word.slice(0, -3) + 'y');
  if (word.endsWith('s')) wholeWord(word.slice(0, -1));
  if (/(o|s|x|z|ch|sh)es$/.test(word)) wholeWord(word.slice(0, -2));
  if (word.endsWith('ves')) {
    wholeWord(word.slice(0, -3) + 'f');
    wholeWord(word.slice(0, -3) + 'fe');
  }
  return forms;
}

/**
 * Match these against `' ' || lower(name) || ' '`, which gives names at either
 * end of the text a word boundary.
 */
export function nameSearchGlobs(query: string): string[] {
  // ASCII-only lowercasing, to agree with SQLite's lower().
  const q = query.trim().replace(/[A-Z]+/g, (s) => s.toLowerCase());
  return otherForms(q).map((f) => (f.wholeWord ? `*[^a-z0-9]${f.text}[^a-z0-9]*` : `*${f.text}*`));
}

/** Build once per query, then call for each name. An empty query matches everything. */
export function nameMatcher(query: string): (text: string) => boolean {
  const q = query.trim().toLowerCase();
  const patterns = otherForms(q).map(({ text, wholeWord }) => {
    const literal = text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    return new RegExp(wholeWord ? `(^|[^a-z0-9])${literal}([^a-z0-9]|$)` : literal);
  });
  return (text) => {
    const t = text.toLowerCase();
    return t.includes(q) || patterns.some((p) => p.test(t));
  };
}
