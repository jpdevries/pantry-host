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
  ['500g beef mince', 500, 'g', 'beef mince'],
  ['500 g beef mince', 500, 'g', 'beef mince'],
  ['400ml crème fraîche', 400, 'ml', 'crème fraîche'],
  ['1.5kg potatoes', 1.5, 'kg', 'potatoes'],
  ['8oz. cheddar', 8, 'oz', 'cheddar'],
  ['1/2tsp salt', 0.5, 'tsp', 'salt'],
  ['1 1/2tbsp honey', 1.5, 'tbsp', 'honey'],
  ['1½tsp cumin', 1.5, 'tsp', 'cumin'],
  ['1L stock', 1, 'L', 'stock'],
  ['2 litres water', 2, 'L', 'water'],
  ['500g 00 flour', 500, 'g', '00 flour'],
  ['225g/8oz plain flour', 225, 'g', 'plain flour'],
  ['350g/12½oz caster sugar', 350, 'g', 'caster sugar'],
  ['250ml/9fl oz milk', 250, 'ml', 'milk'],
  ['125ml/4½fl oz vegetable oil', 125, 'ml', 'vegetable oil'],
  ['500g/1lb 2oz beef mince', 500, 'g', 'beef mince'],
  ['1 litre/1¾ pints stock', 1, 'L', 'stock'],
  ['8 oz / 225 g cream cheese', 8, 'oz', 'cream cheese'],
  ['175g/6oz/¾ cup butter', 175, 'g', 'butter'],
  ['1/2 cup/125ml cream', 0.5, 'cup', 'cream'],
  // One amount in two parts, a range, or not a unit we know: left whole.
  ['1lb 2oz beef mince', null, null, '1lb 2oz beef mince'],
  ['20cm/8in pastry case', null, null, '20cm/8in pastry case'],
  ['4cm piece ginger', null, null, '4cm piece ginger'],
  ['400g', null, null, '400g'],
  ['2-3tbsp olive oil', null, null, '2-3tbsp olive oil'],
  // A cost in brackets goes; other brackets, and a price in the wording, stay.
  ['1 Tbsp olive oil ($0.17)', 1, 'tbsp', 'olive oil'],
  ['1 yellow onion (diced, $0.95)', 1, null, 'yellow onion (diced)'],
  ['1 Tbsp olive oil ($0.18*)', 1, 'tbsp', 'olive oil'],
  ['4 fully-cooked chicken sausage links (about 12 oz) ($4.99)', 4, null, 'fully-cooked chicken sausage links (about 12 oz)'],
  ['1 small red onion (£0.42), sliced', 1, null, 'small red onion, sliced'],
  ['salt and pepper ($0.05)', null, null, 'salt and pepper'],
  ['2 cans black beans (15 oz. each)', 2, 'can', 'black beans (15 oz. each)'],
  ['1 $5 rotisserie chicken', 1, null, '$5 rotisserie chicken'],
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
