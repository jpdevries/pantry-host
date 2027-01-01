/**
 * Plural-tolerant pantry name search.
 *
 * The `ingredients(name:)` query is a substring match, so "berry" missed
 * "Strawberries" and "eggs" missed "Egg". `nameSearchGlobs` returns SQLite
 * GLOB patterns for the other form (singular or plural) of the last word. They
 * only ever add rows: the resolvers still run the substring match, OR'd with
 * these.
 *
 * Most patterns match a whole word, because a bare singular is a prefix of
 * unrelated names: "peas" must not find Peanut Butter, nor "oats" Goat Cheese.
 * y/ies matches anywhere, so "berry" finds Strawberries.
 *
 * Match them against `' ' || lower(name) || ' '`, which gives names at either
 * end of the text a word boundary.
 *
 * Ported to packages/server/src/name_search.rs: change both. The cases in
 * name-search-cases.json run against both.
 */
export function nameSearchGlobs(query: string): string[] {
  // ASCII-only lowercasing, to agree with SQLite's lower().
  const q = query.trim().replace(/[A-Z]+/g, (s) => s.toLowerCase());
  // GLOB wildcards typed by the user stay literal: leave those to the substring match.
  if (/[*?[\]]/.test(q)) return [];

  const word = /[a-z]*$/.exec(q)![0];
  const head = q.slice(0, q.length - word.length);
  if (word.length < 3) return [];

  const globs: string[] = [];
  const anywhere = (w: string) => globs.push(`*${head}${w}*`);
  const wholeWord = (w: string) => {
    if (w.length >= 3) globs.push(`*[^a-z0-9]${head}${w}[^a-z0-9]*`);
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
  return globs;
}
