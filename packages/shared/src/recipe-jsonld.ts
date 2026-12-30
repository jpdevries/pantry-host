/**
 * Find the schema.org Recipe in a parsed `<script type="application/ld+json">`
 * block. Sites wrap it three ways: the block is the Recipe itself, the Recipe
 * sits in an `@graph` list (Yoast), or the whole block is a list (Hearst
 * sites such as thepioneerwoman.com). `@type` can be a string or a list.
 *
 * `packages/server/src/scrape.rs` and `packages/feed/src/server.ts` carry
 * their own copies (Rust, and a service that is deployed without this
 * package), and of `recipeTags` below. Keep the three in step.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function findRecipeNode(data: any): any | null {
  if (!data || typeof data !== 'object') return null;
  if (Array.isArray(data)) {
    for (const node of data) {
      const recipe = findRecipeNode(node);
      if (recipe) return recipe;
    }
    return null;
  }
  const type = data['@type'];
  if (type === 'Recipe' || (Array.isArray(type) && type.includes('Recipe'))) return data;
  return data['@graph'] ? findRecipeNode(data['@graph']) : null;
}

/**
 * Tags from a schema.org Recipe: its keywords and categories, without repeats.
 * Either can be one comma-separated string or a list, and a list entry can
 * itself hold several (BBC Good Food: "Dinner, Lunch, Main course"). Hearst sites also list their own page labels there
 * ("contentId: 7519…", "sponsored: false"), so "label: value" entries are
 * dropped; the useful ones ("OCCASION: Christmas") also appear without a label.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function recipeTags(data: any, decode: (text: string) => string = (text) => text): string[] {
  const strings = (val: unknown) =>
    [val].flat().filter((v): v is string => typeof v === 'string').map(decode);
  const seen = new Set<string>();
  return [...strings(data.keywords), ...strings(data.recipeCategory)]
    .flatMap((text) => text.split(','))
    .map((tag) => tag.trim())
    .filter((tag) => {
      const key = tag.toLowerCase();
      if (!tag || /^[^:]+:\s/.test(tag) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
