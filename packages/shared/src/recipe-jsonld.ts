/**
 * Find the schema.org Recipe in a parsed `<script type="application/ld+json">`
 * block. Sites wrap it three ways: the block is the Recipe itself, the Recipe
 * sits in an `@graph` list (Yoast), or the whole block is a list (Hearst
 * sites such as thepioneerwoman.com). `@type` can be a string or a list.
 *
 * `packages/server/src/scrape.rs` and `packages/feed/src/server.ts` carry
 * their own copies (Rust, and a service that is deployed without this
 * package). Keep the three in step.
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
