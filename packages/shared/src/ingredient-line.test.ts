import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { parseIngredientLine, splitIngredientAmounts } from './ingredient-line';

// The same lines as the tests in packages/server/src/ingredient_parse.rs.
const LINES: [string, number | null, string | null, string][] = [
  ['1 cup flour', 1, 'cup', 'flour'],
  ['1/2 cup sugar', 0.5, 'cup', 'sugar'],
  ['1 1/2 cups water', 1.5, 'cup', 'water'],
  ['1.5 tablespoons sugar', 1.5, 'tbsp', 'sugar'],
  ['1½ cups oats', 1.5, 'cup', 'oats'],
  ['2 fl oz syrup', 2, 'fl oz', 'syrup'],
  ['8 oz. cream cheese, at room temperature', 8, 'oz', 'cream cheese, at room temperature'],
  ['1½ Tbsp. butter', 1.5, 'tbsp', 'butter'],
  ['2 fl. oz. rum', 2, 'fl oz', 'rum'],
  ['¾ c. dried cranberries', 0.75, 'cup', 'dried cranberries'],
  ['3 carrots, sliced', 3, null, 'carrots, sliced'],
  ['2 cans black beans', 2, 'can', 'black beans'],
  ['1 large egg', 1, null, 'large egg'],
  ['salt to taste', null, null, 'salt to taste'],
  ['  2 cups flour  ', 2, 'cup', 'flour'],
];

describe('parseIngredientLine', () => {
  for (const [line, quantity, unit, ingredientName] of LINES) {
    it(JSON.stringify(line), () => {
      assert.deepEqual(parseIngredientLine(line), { ingredientName, quantity, unit });
    });
  }
});

describe('splitIngredientAmounts', () => {
  it('splits whole lines and leaves split ones alone', () => {
    assert.deepEqual(
      splitIngredientAmounts([
        { ingredientName: '8 oz. cream cheese', quantity: null, unit: null },
        { ingredientName: 'Cooking spray' },
        { ingredientName: '7 Up', quantity: 2, unit: 'can' },
        { ingredientName: '2 percent milk', quantity: 1 },
      ]),
      [
        { ingredientName: 'cream cheese', quantity: 8, unit: 'oz' },
        { ingredientName: 'Cooking spray', quantity: null, unit: null },
        { ingredientName: '7 Up', quantity: 2, unit: 'can' },
        { ingredientName: '2 percent milk', quantity: 1, unit: null },
      ],
    );
  });
});
