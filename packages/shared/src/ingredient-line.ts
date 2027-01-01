/**
 * Split a recipe's free-text ingredient line into name, quantity and unit:
 * "1½ cups whole milk" → { ingredientName: "whole milk", quantity: 1.5, unit: "cup" }.
 *
 * `packages/server/src/ingredient_parse.rs` is the Rust port; keep the two in
 * step. The Wikibooks importer has its own `parseIngredientLine` in
 * `wikibooks.ts`, which takes any word after the number as the unit.
 */
export interface IngredientLine {
  ingredientName: string;
  quantity: number | null;
  unit: string | null;
}

// Maps verbose unit spellings to the canonical values used in the app
const UNIT_MAP: Record<string, string> = {
  tablespoon: 'tbsp', tablespoons: 'tbsp', tbsp: 'tbsp', tbs: 'tbsp',
  teaspoon: 'tsp', teaspoons: 'tsp', tsp: 'tsp',
  cup: 'cup', cups: 'cup', c: 'cup',
  'fl oz': 'fl oz', 'fluid ounce': 'fl oz', 'fluid ounces': 'fl oz',
  pint: 'pt', pints: 'pt', pt: 'pt',
  quart: 'qt', quarts: 'qt', qt: 'qt',
  gallon: 'gal', gallons: 'gal', gal: 'gal',
  milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml', ml: 'ml',
  liter: 'L', liters: 'L', litre: 'L', litres: 'L', l: 'L',
  ounce: 'oz', ounces: 'oz', oz: 'oz',
  pound: 'lb', pounds: 'lb', lbs: 'lb', lb: 'lb',
  gram: 'g', grams: 'g', g: 'g',
  kilogram: 'kg', kilograms: 'kg', kg: 'kg',
  slice: 'slice', slices: 'slice',
  clove: 'clove', cloves: 'clove',
  stalk: 'stalk', stalks: 'stalk', sprig: 'stalk', sprigs: 'stalk',
  bunch: 'bunch', bunches: 'bunch',
  can: 'can', cans: 'can',
  jar: 'jar', jars: 'jar',
  head: 'head', heads: 'head',
  dozen: 'dozen',
  pinch: 'pinch', pinches: 'pinch',
  dash: 'dash', dashes: 'dash',
};

// Sorted longest-first so "tablespoon" matches before "tbs"
const UNIT_KEYS = Object.keys(UNIT_MAP).sort((a, b) => b.length - a.length);

const UNICODE_FRACTIONS: Record<string, number> = {
  '½': 0.5, '¼': 0.25, '¾': 0.75,
  '⅓': 1 / 3, '⅔': 2 / 3,
  '⅕': 0.2, '⅖': 0.4, '⅗': 0.6, '⅘': 0.8,
  '⅙': 1 / 6, '⅚': 5 / 6,
  '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875,
};
const UNICODE_FRAC_RE = new RegExp(`^(\\d+)?\\s*([${Object.keys(UNICODE_FRACTIONS).join('')}])\\s+`);

const AMOUNT = `(?:(?:\\d+\\s+)?\\d+/\\d+|\\d*\\.?\\d+|\\d*\\s*[${Object.keys(UNICODE_FRACTIONS).join('')}])`;
const UNIT = `(?:${UNIT_KEYS.map((key) => key.replace(' ', '\\.?\\s+')).join('|')})\\.?`;

// An amount written against its unit: "500g", "1/2tsp.", "1½oz".
const JOINED_RE = new RegExp(`^(${AMOUNT})(${UNIT})\\s+(\\S.*)$`, 'i');

// The same amount in two units, as BBC Food writes them: "225g/8oz",
// "500g/1lb 2oz", "2 tbsp / 30ml".
const TWO_UNITS_RE = new RegExp(
  `^(${AMOUNT}\\s*${UNIT})(?:\\s*/\\s*${AMOUNT}\\s*${UNIT}(?:\\s+${AMOUNT}\\s*${UNIT})?)+(\\s+\\S.*)$`,
  'i',
);

/**
 * Put the amount in the form the parser below reads: "500g beef" → "500 g beef",
 * and "225g/8oz flour" → "225 g flour" (the first of the two is kept).
 * "1lb 2oz beef" is one amount in two parts, so it stays as it is: taking only
 * the first would record too little.
 */
function tidyAmount(line: string): string {
  const s = line.replace(TWO_UNITS_RE, '$1$2');
  const match = s.match(JOINED_RE);
  if (!match || JOINED_RE.test(match[3])) return s;
  return `${match[1]} ${match[2]} ${match[3]}`;
}

// A cost in brackets, as Budget Bytes prints after every ingredient:
// "olive oil ($0.17)", or after a note, "onion (diced, $0.95)". Some carry a
// footnote star: "($0.18*)".
const PRICE = '[$£€]\\s?\\d+(?:[.,]\\d{1,2})?\\s*\\**';
const PRICE_ONLY_RE = new RegExp(`\\s*\\(\\s*${PRICE}\\s*\\)`, 'g');
const PRICE_AFTER_NOTE_RE = new RegExp(`\\s*[,;]\\s*${PRICE}\\s*\\)`, 'g');

/** Take the cost off a line: "onion (diced, $0.95)" → "onion (diced)". */
function dropPrices(line: string): string {
  return line.replace(PRICE_ONLY_RE, '').replace(PRICE_AFTER_NOTE_RE, ')').trim();
}

export function parseIngredientLine(rawLine: string): IngredientLine {
  const line = dropPrices(rawLine);
  let s = tidyAmount(line);
  let quantity: number | null = null;

  // 1a. Unicode fraction characters, optionally preceded by a whole number (e.g. "1½", "½")
  const unicodeMatch = s.match(UNICODE_FRAC_RE);
  if (unicodeMatch) {
    const whole = unicodeMatch[1] ? parseInt(unicodeMatch[1], 10) : 0;
    quantity = whole + UNICODE_FRACTIONS[unicodeMatch[2]];
    s = s.slice(unicodeMatch[0].length);
  } else {
    // 1b. ASCII quantity: mixed number (1 1/2), fraction (1/2), or decimal/integer
    const qtyRe = /^(\d+\s+\d+\/\d+|\d+\/\d+|\d*\.?\d+)\s+/;
    const qtyMatch = s.match(qtyRe);
    if (qtyMatch) {
      const raw = qtyMatch[1].trim();
      if (raw.includes('/')) {
        if (/\s/.test(raw)) {
          const [whole, frac] = raw.split(/\s+/);
          const [n, d] = frac.split('/');
          quantity = parseInt(whole, 10) + parseInt(n, 10) / parseInt(d, 10);
        } else {
          const [n, d] = raw.split('/');
          quantity = parseInt(n, 10) / parseInt(d, 10);
        }
      } else {
        quantity = parseFloat(raw);
      }
      s = s.slice(qtyMatch[0].length);
    }
  }

  // 2. Unit: only attempt if we found a quantity
  if (quantity !== null) {
    for (const key of UNIT_KEYS) {
      // Abbreviations may carry a period: "8 oz. cream cheese", "2 fl. oz. rum".
      const unitMatch = s.match(new RegExp(`^${key.replace(' ', '\\.?\\s+')}\\.?(?=\\s|$)`, 'i'));
      if (unitMatch) {
        s = s.slice(unitMatch[0].length).trimStart();
        return { ingredientName: s, quantity, unit: UNIT_MAP[key] };
      }
    }
  }

  // No unit matched — return stripped string if we found a quantity, otherwise the original line
  return { ingredientName: quantity !== null ? s.trim() : line, quantity, unit: null };
}

/**
 * Split the lines that arrived whole. The feed service's `/api/fetch-recipe`
 * returns each line as the name with no amount; one that already has a
 * quantity or unit is left alone.
 */
export function splitIngredientAmounts(
  ingredients: { ingredientName: string; quantity?: number | null; unit?: string | null }[],
): IngredientLine[] {
  return ingredients.map((i) =>
    i.quantity == null && i.unit == null && typeof i.ingredientName === 'string'
      ? parseIngredientLine(i.ingredientName)
      : { ...i, quantity: i.quantity ?? null, unit: i.unit ?? null });
}
