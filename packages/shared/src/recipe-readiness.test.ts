import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { pantryIndex, type PantryItemForStatus, type RecipeIngredientForStatus } from './grocery-status';
import {
  isOnHand,
  readinessOf,
  readinessSummary,
  recipeReadiness,
  splitByReadiness,
} from './recipe-readiness';

function pantryRow(over: Partial<PantryItemForStatus> & { name: string }): PantryItemForStatus {
  return { aliases: [], quantity: null, unit: null, itemSize: null, itemSizeUnit: null, alwaysOnHand: false, ...over };
}
function line(ingredientName: string, quantity: number | null = null, unit: string | null = null): RecipeIngredientForStatus {
  return { ingredientName, quantity, unit };
}
const names = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

describe('isOnHand', () => {
  const index = pantryIndex([
    pantryRow({ name: 'Flour', quantity: 2, unit: 'cup' }),
    pantryRow({ name: 'Salt', alwaysOnHand: true }),
    pantryRow({ name: 'Butter' }),
    pantryRow({ name: 'Eggs', quantity: 0, unit: 'whole' }),
    pantryRow({ name: 'Dark Roasted Peanut Butter', aliases: ['peanut butter'], quantity: 1, unit: 'jar' }),
  ]);

  it('counts a row with enough', () => {
    assert.equal(isOnHand(index, line('flour', 1, 'cup')), true);
  });
  it('does not count a row with too little', () => {
    assert.equal(isOnHand(index, line('flour', 3, 'cup')), false);
  });
  it('counts always-on-hand and presence-only rows', () => {
    assert.equal(isOnHand(index, line('salt', 1, 'tsp')), true);
    assert.equal(isOnHand(index, line('butter', 2, 'tbsp')), true);
  });
  it('does not count an ingredient the pantry lacks', () => {
    assert.equal(isOnHand(index, line('saffron', 1, 'pinch')), false);
  });
  it('does not count a row at zero, even when the line has no amount', () => {
    assert.equal(isOnHand(index, line('eggs', 2, 'whole')), false);
    assert.equal(isOnHand(index, line('eggs')), false);
  });
  it('counts a stocked row when the line has no amount to compare', () => {
    assert.equal(isOnHand(index, line('flour')), true);
  });
  it('matches through aliases and prep notes, like the grocery list', () => {
    assert.equal(isOnHand(index, line('Peanut butter, softened', 1, 'jar')), true);
  });
});

describe('readinessOf', () => {
  const index = pantryIndex(names(20, 'have').map((name) => pantryRow({ name })));
  const lines = (have: number, missing: number) =>
    [...names(have, 'have'), ...names(missing, 'lack')].map((n) => line(n));

  it('is "all" when nothing is missing', () => {
    const r = readinessOf(index, lines(3, 0));
    assert.deepEqual([r.level, r.total, r.onHand, r.missing], ['all', 3, 3, []]);
  });
  it('is "most" at one missing in five, and names it', () => {
    const r = readinessOf(index, lines(4, 1));
    assert.equal(r.level, 'most');
    assert.deepEqual(r.missing, ['lack1']);
  });
  it('is "most" at two missing in ten, "no" at three', () => {
    assert.equal(readinessOf(index, lines(8, 2)).level, 'most');
    assert.equal(readinessOf(index, lines(7, 3)).level, 'no');
  });
  it('needs every line of a short recipe', () => {
    assert.equal(readinessOf(index, lines(3, 1)).level, 'no');
    assert.equal(readinessOf(index, lines(1, 1)).level, 'no');
  });
  it('is "no" for a recipe with no ingredient lines', () => {
    assert.equal(readinessOf(index, []).level, 'no');
  });
});

describe('recipeReadiness + splitByReadiness', () => {
  const data = {
    ingredients: names(5, 'have').map((name) => pantryRow({ name })),
    recipes: [
      { id: 'most', groceryIngredients: [...names(4, 'have'), 'lack1'].map((n) => line(n)) },
      { id: 'none', groceryIngredients: [line('lack1'), line('lack2')] },
      { id: 'all', groceryIngredients: names(2, 'have').map((n) => line(n)) },
      { id: 'all2', groceryIngredients: [line('have5')] },
    ],
  };
  const readiness = recipeReadiness(data);

  it('keys every recipe by id', () => {
    assert.deepEqual([...readiness.keys()], ['most', 'none', 'all', 'all2']);
  });
  it('splits into all and most, keeping the caller\'s order, dropping the rest', () => {
    const recipes = [{ id: 'most' }, { id: 'none' }, { id: 'all' }, { id: 'unknown' }, { id: 'all2' }];
    const split = splitByReadiness(recipes, readiness);
    assert.deepEqual(split.all.map((r) => r.id), ['all', 'all2']);
    assert.deepEqual(split.most.map((r) => r.id), ['most']);
  });
  it('treats an empty pantry as nothing ready', () => {
    const empty = recipeReadiness({ ...data, ingredients: [] });
    const split = splitByReadiness(data.recipes, empty);
    assert.equal(split.all.length + split.most.length, 0);
  });
});

describe('readinessSummary', () => {
  it('words each case', () => {
    assert.equal(readinessSummary(0, 0), 'No recipes have all or most of their ingredients on hand.');
    assert.equal(readinessSummary(1, 0), '1 recipe with every ingredient on hand.');
    assert.equal(readinessSummary(0, 3), '3 recipes with most ingredients on hand.');
    assert.equal(readinessSummary(12, 8), '20 recipes: 12 with every ingredient on hand, 8 with most.');
  });
});
