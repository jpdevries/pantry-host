/**
 * Which recipes can be made now from what is in the pantry.
 *
 * Pure: takes each recipe's ingredient lines and the kitchen's pantry and
 * says, per recipe, how many lines are on hand. Matching and amounts go
 * through the grocery list's own index and status (`grocery-status`), so a
 * line counts as on hand exactly when the grocery list would show "have".
 *
 * A recipe is:
 *   - `all`  — every line is on hand
 *   - `most` — at least READY_SHARE of its lines are (one missing in five,
 *              two in ten); short recipes of four lines or fewer need all
 *   - `no`   — fewer than that, or the recipe lists no ingredients
 *
 * Used by the "Ingredients on hand" checkbox on both recipe index pages
 * (`packages/app` RecipesIndexPage, `packages/web` RecipesPage). The data
 * is fetched with RECIPE_READINESS_QUERY when the box is first checked, so
 * the index page's own query stays small.
 */

import {
  findPantryItem,
  pantryIndex,
  resolveGroceryStatus,
  toTotal,
  type PantryItemForStatus,
  type PantryLookup,
  type RecipeIngredientForStatus,
} from './grocery-status';

/** Share of a recipe's ingredient lines that must be on hand for `most`. */
export const READY_SHARE = 0.8;

/**
 * `groceryIngredients` unfurls sub-recipes ("pizza dough" becomes flour,
 * yeast, …), so a recipe built on another recipe is judged by what the
 * pantry actually has to hold.
 */
export const RECIPE_READINESS_QUERY =
  'query RecipeReadiness($kitchenSlug: String) { recipes(kitchenSlug: $kitchenSlug) { id groceryIngredients { ingredientName quantity unit itemSize itemSizeUnit } } ingredients(kitchenSlug: $kitchenSlug) { name aliases quantity unit itemSize itemSizeUnit alwaysOnHand } }';

export interface RecipeReadinessData {
  recipes: { id: string; groceryIngredients: RecipeIngredientForStatus[] }[];
  ingredients: PantryItemForStatus[];
}

export type ReadinessLevel = 'all' | 'most' | 'no';

export interface RecipeReadiness {
  /** Ingredient lines in the recipe. */
  total: number;
  /** Lines the pantry covers. */
  onHand: number;
  /** Names of the lines it doesn't, in recipe order. */
  missing: string[];
  level: ReadinessLevel;
}

/**
 * Is this recipe line covered by the pantry?
 *
 * `have` is yes; `buy` and `need_more` are no. `check_pantry` means the
 * row has a measured amount but the recipe line gives none to compare
 * ("salt, to taste"): that counts when the row holds anything, and not
 * when it is at zero, which is how "Mark out of stock" leaves a row.
 */
export function isOnHand<T extends PantryItemForStatus>(
  index: PantryLookup<T>,
  line: RecipeIngredientForStatus,
): boolean {
  const item = findPantryItem(index, line.ingredientName);
  const status = resolveGroceryStatus(item, line);
  if (status === 'have') return true;
  if (status === 'check_pantry' && item) {
    const total = toTotal(item).total;
    return total == null || total > 0;
  }
  return false;
}

export function readinessOf<T extends PantryItemForStatus>(
  index: PantryLookup<T>,
  lines: RecipeIngredientForStatus[],
): RecipeReadiness {
  const missing: string[] = [];
  for (const line of lines) {
    if (!isOnHand(index, line)) missing.push(line.ingredientName);
  }
  const total = lines.length;
  const onHand = total - missing.length;
  let level: ReadinessLevel = 'no';
  if (total > 0) {
    if (missing.length === 0) level = 'all';
    else if (onHand / total >= READY_SHARE) level = 'most';
  }
  return { total, onHand, missing, level };
}

/** Readiness of every recipe in the kitchen, keyed by recipe id. */
export function recipeReadiness(data: RecipeReadinessData): Map<string, RecipeReadiness> {
  const index = pantryIndex(data.ingredients ?? []);
  const out = new Map<string, RecipeReadiness>();
  for (const recipe of data.recipes ?? []) {
    out.set(recipe.id, readinessOf(index, recipe.groceryIngredients ?? []));
  }
  return out;
}

/**
 * The recipes that are ready, in two groups that each keep the caller's
 * order: everything on hand, then most of it. A recipe the readiness map
 * doesn't know (added since the map was built) is left out.
 */
export function splitByReadiness<R extends { id: string }>(
  recipes: R[],
  readiness: Map<string, RecipeReadiness>,
): { all: R[]; most: R[] } {
  const all: R[] = [];
  const most: R[] = [];
  for (const recipe of recipes) {
    const level = readiness.get(recipe.id)?.level;
    if (level === 'all') all.push(recipe);
    else if (level === 'most') most.push(recipe);
  }
  return { all, most };
}

/** One sentence for the filter's status line. */
export function readinessSummary(all: number, most: number): string {
  const total = all + most;
  if (total === 0) return 'No recipes have all or most of their ingredients on hand.';
  const noun = total === 1 ? 'recipe' : 'recipes';
  if (most === 0) return `${total} ${noun} with every ingredient on hand.`;
  if (all === 0) return `${total} ${noun} with most ingredients on hand.`;
  return `${total} ${noun}: ${all} with every ingredient on hand, ${most} with most.`;
}
