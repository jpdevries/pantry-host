//! Port of `parseIngredientLine` from `packages/shared/src/ingredient-line.ts`.
//!
//! Takes a free-text recipe ingredient line ("1½ cups whole milk") and
//! splits it into `(name, quantity, unit)`. Recognizes ASCII fractions,
//! mixed numbers, decimals, integers, and the unicode vulgar-fraction
//! characters. The unit map is the same table the TS version
//! ships, matched longest-first so "tablespoon" wins over "tbs".

use std::borrow::Cow;
use std::sync::LazyLock;

use regex::Regex;

/// Canonical pair list. Same set as the TS `UNIT_MAP`. Order doesn't matter
/// here; the matcher sorts longest-first internally before walking.
const UNIT_MAP: &[(&str, &str)] = &[
    ("tablespoon", "tbsp"), ("tablespoons", "tbsp"), ("tbsp", "tbsp"), ("tbs", "tbsp"),
    ("teaspoon", "tsp"), ("teaspoons", "tsp"), ("tsp", "tsp"),
    ("cup", "cup"), ("cups", "cup"), ("c", "cup"),
    ("fl oz", "fl oz"), ("fluid ounce", "fl oz"), ("fluid ounces", "fl oz"),
    ("pint", "pt"), ("pints", "pt"), ("pt", "pt"),
    ("quart", "qt"), ("quarts", "qt"), ("qt", "qt"),
    ("gallon", "gal"), ("gallons", "gal"), ("gal", "gal"),
    ("milliliter", "ml"), ("milliliters", "ml"), ("millilitre", "ml"), ("millilitres", "ml"),
    ("ml", "ml"),
    ("liter", "L"), ("liters", "L"), ("litre", "L"), ("litres", "L"), ("l", "L"),
    ("ounce", "oz"), ("ounces", "oz"), ("oz", "oz"),
    ("pound", "lb"), ("pounds", "lb"), ("lbs", "lb"), ("lb", "lb"),
    ("gram", "g"), ("grams", "g"), ("g", "g"),
    ("kilogram", "kg"), ("kilograms", "kg"), ("kg", "kg"),
    ("slice", "slice"), ("slices", "slice"),
    ("clove", "clove"), ("cloves", "clove"),
    ("stalk", "stalk"), ("stalks", "stalk"), ("sprig", "stalk"), ("sprigs", "stalk"),
    ("bunch", "bunch"), ("bunches", "bunch"),
    ("can", "can"), ("cans", "can"),
    ("jar", "jar"), ("jars", "jar"),
    ("head", "head"), ("heads", "head"),
    ("dozen", "dozen"),
    ("pinch", "pinch"), ("pinches", "pinch"),
    ("dash", "dash"), ("dashes", "dash"),
];

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedIngredient {
    pub ingredient_name: String,
    pub quantity: Option<f64>,
    pub unit: Option<String>,
}

pub fn parse_ingredient_line(line: &str) -> ParsedIngredient {
    let line = drop_prices(line);
    let tidied = tidy_amount(&line);
    let (quantity, after_qty) = parse_quantity(&tidied);
    let (unit, after_unit) = if quantity.is_some() {
        match_unit(after_qty)
    } else {
        (None, after_qty)
    };
    let ingredient_name = if quantity.is_some() {
        after_unit.trim().to_string()
    } else {
        line
    };
    ParsedIngredient {
        ingredient_name,
        quantity,
        unit,
    }
}

/// Take the cost off a line. Budget Bytes prints one in brackets after every
/// ingredient: "olive oil ($0.17)", or after a note, "onion (diced, $0.95)",
/// which becomes "onion (diced)". Some carry a footnote star: "($0.18*)".
fn drop_prices(line: &str) -> String {
    static PATTERNS: LazyLock<(Regex, Regex)> = LazyLock::new(|| {
        let price = r"[$£€]\s?\d+(?:[.,]\d{1,2})?\s*\**";
        (
            Regex::new(&format!(r"\s*\(\s*{price}\s*\)")).unwrap(),
            Regex::new(&format!(r"\s*[,;]\s*{price}\s*\)")).unwrap(),
        )
    });
    let (price_only, price_after_note) = &*PATTERNS;
    let s = price_only.replace_all(line, "");
    price_after_note.replace_all(&s, ")").trim().to_string()
}

/// Put the amount in the form the rest of the parser reads: "500g beef" →
/// "500 g beef", and "225g/8oz flour" → "225 g flour" (the first of the two is
/// kept). "1lb 2oz beef" is one amount in two parts, so it stays as it is:
/// taking only the first would record too little.
fn tidy_amount(line: &str) -> Cow<'_, str> {
    // An amount written against its unit, and the same amount in two units.
    static PATTERNS: LazyLock<(Regex, Regex)> = LazyLock::new(|| {
        let mut keys: Vec<&str> = UNIT_MAP.iter().map(|&(key, _)| key).collect();
        keys.sort_by_key(|key| std::cmp::Reverse(key.len()));
        let unit = format!(r"(?:{})\.?", keys.join("|").replace(' ', r"\.?\s+"));
        let amount = r"(?:(?:\d+\s+)?\d+/\d+|\d*\.?\d+|\d*\s*[½¼¾⅓⅔⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞])";
        (
            Regex::new(&format!(r"(?i)^({amount})({unit})\s+(\S.*)$")).unwrap(),
            Regex::new(&format!(
                r"(?i)^({amount}\s*{unit})(?:\s*/\s*{amount}\s*{unit}(?:\s+{amount}\s*{unit})?)+(\s+\S.*)$"
            ))
            .unwrap(),
        )
    });
    let (joined, two_units) = &*PATTERNS;
    let s = two_units.replace(line, "${1}${2}");
    match joined.captures(&s) {
        Some(m) if !joined.is_match(&m[3]) => Cow::Owned(format!("{} {} {}", &m[1], &m[2], &m[3])),
        _ => s,
    }
}

fn unicode_fraction(c: char) -> Option<f64> {
    match c {
        '½' => Some(0.5),
        '¼' => Some(0.25),
        '¾' => Some(0.75),
        '⅓' => Some(1.0 / 3.0),
        '⅔' => Some(2.0 / 3.0),
        '⅕' => Some(0.2),
        '⅖' => Some(0.4),
        '⅗' => Some(0.6),
        '⅘' => Some(0.8),
        '⅙' => Some(1.0 / 6.0),
        '⅚' => Some(5.0 / 6.0),
        '⅛' => Some(0.125),
        '⅜' => Some(0.375),
        '⅝' => Some(0.625),
        '⅞' => Some(0.875),
        _ => None,
    }
}

/// Pull a leading quantity off `s` if present and return it + the remaining
/// slice (whitespace-trimmed start). Recognizes:
///   - Unicode-fraction prefix: "½ ", "1½ ", "1 ½ "
///   - ASCII mixed:             "1 1/2 "
///   - ASCII fraction:          "1/2 "
///   - Decimal / integer:       "1.5 ", "3 "
fn parse_quantity(s: &str) -> (Option<f64>, &str) {
    if let Some((qty, rest)) = parse_unicode_quantity(s) {
        return (Some(qty), rest);
    }
    static ASCII_QTY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(\d+\s+\d+/\d+|\d+/\d+|\d*\.?\d+)\s+").unwrap()
    });
    if let Some(m) = ASCII_QTY.captures(s) {
        let raw = m.get(1).unwrap().as_str();
        if let Some(qty) = parse_ascii_quantity(raw) {
            let end = m.get(0).unwrap().end();
            return (Some(qty), &s[end..]);
        }
    }
    (None, s)
}

fn parse_unicode_quantity(s: &str) -> Option<(f64, &str)> {
    // [whole] [whitespace] frac [whitespace]
    let mut iter = s.char_indices().peekable();
    let mut whole_str = String::new();
    while let Some(&(_, c)) = iter.peek() {
        if c.is_ascii_digit() {
            whole_str.push(c);
            iter.next();
        } else {
            break;
        }
    }
    // optional whitespace between whole and fraction
    while let Some(&(_, c)) = iter.peek() {
        if c.is_whitespace() {
            iter.next();
        } else {
            break;
        }
    }
    let (frac_idx, frac_char) = iter.peek().copied()?;
    let frac = unicode_fraction(frac_char)?;
    iter.next();
    // require whitespace after the fraction char
    let (after_idx, after_char) = iter.peek().copied()?;
    if !after_char.is_whitespace() {
        return None;
    }
    let _ = (frac_idx, after_idx);
    let whole: f64 = if whole_str.is_empty() {
        0.0
    } else {
        whole_str.parse().ok()?
    };
    let rest_start = after_idx;
    let rest = s[rest_start..].trim_start();
    Some((whole + frac, rest))
}

fn parse_ascii_quantity(raw: &str) -> Option<f64> {
    let raw = raw.trim();
    if raw.contains('/') {
        let has_space = raw.chars().any(char::is_whitespace);
        if has_space {
            let mut parts = raw.split_whitespace();
            let whole: f64 = parts.next()?.parse().ok()?;
            let frac = parts.next()?;
            let mut sf = frac.split('/');
            let n: f64 = sf.next()?.parse().ok()?;
            let d: f64 = sf.next()?.parse().ok()?;
            if d == 0.0 {
                return None;
            }
            Some(whole + n / d)
        } else {
            let mut sf = raw.split('/');
            let n: f64 = sf.next()?.parse().ok()?;
            let d: f64 = sf.next()?.parse().ok()?;
            if d == 0.0 {
                return None;
            }
            Some(n / d)
        }
    } else {
        raw.parse().ok()
    }
}

/// Match a unit prefix on `s` (case-insensitive). Returns the canonical form
/// + the remaining slice (whitespace-trimmed start). The TS version replaces
/// internal spaces with `\s+` and uses a `(?=\s|$)` lookahead; we use `\b`
/// since every unit key ends in a word character. Abbreviations may carry a
/// period ("8 oz. cream cheese", "2 fl. oz. rum"), which goes with the unit.
fn match_unit(s: &str) -> (Option<String>, &str) {
    static UNIT_PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
        let mut pairs: Vec<&(&str, &str)> = UNIT_MAP.iter().collect();
        pairs.sort_by_key(|&&(k, _)| std::cmp::Reverse(k.len()));
        pairs
            .into_iter()
            .map(|&(key, canonical)| {
                let escaped = regex::escape(key);
                let pat_body = escaped.replace(' ', r"\.?\s+");
                let pat = format!(r"(?i)^{pat_body}\b\.?");
                (Regex::new(&pat).unwrap(), canonical)
            })
            .collect()
    });
    for (re, canonical) in UNIT_PATTERNS.iter() {
        if let Some(m) = re.find(s) {
            let rest = s[m.end()..].trim_start();
            return (Some((*canonical).to_string()), rest);
        }
    }
    (None, s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integer_quantity_and_unit() {
        let p = parse_ingredient_line("1 cup flour");
        assert_eq!(p.quantity, Some(1.0));
        assert_eq!(p.unit.as_deref(), Some("cup"));
        assert_eq!(p.ingredient_name, "flour");
    }

    #[test]
    fn ascii_fraction() {
        let p = parse_ingredient_line("1/2 cup sugar");
        assert_eq!(p.quantity, Some(0.5));
        assert_eq!(p.unit.as_deref(), Some("cup"));
        assert_eq!(p.ingredient_name, "sugar");
    }

    #[test]
    fn ascii_mixed_number() {
        let p = parse_ingredient_line("1 1/2 cups water");
        assert_eq!(p.quantity, Some(1.5));
        assert_eq!(p.unit.as_deref(), Some("cup"));
        assert_eq!(p.ingredient_name, "water");
    }

    #[test]
    fn decimal_quantity() {
        let p = parse_ingredient_line("1.5 tablespoons sugar");
        assert_eq!(p.quantity, Some(1.5));
        assert_eq!(p.unit.as_deref(), Some("tbsp"));
        assert_eq!(p.ingredient_name, "sugar");
    }

    #[test]
    fn unicode_fraction_alone() {
        let p = parse_ingredient_line("½ cup milk");
        assert_eq!(p.quantity, Some(0.5));
        assert_eq!(p.unit.as_deref(), Some("cup"));
        assert_eq!(p.ingredient_name, "milk");
    }

    #[test]
    fn unicode_fraction_with_whole() {
        let p = parse_ingredient_line("1½ cups oats");
        assert_eq!(p.quantity, Some(1.5));
        assert_eq!(p.unit.as_deref(), Some("cup"));
        assert_eq!(p.ingredient_name, "oats");
    }

    #[test]
    fn longest_unit_wins() {
        // "tablespoon" must beat "tbs"
        let p = parse_ingredient_line("3 tablespoons vanilla");
        assert_eq!(p.unit.as_deref(), Some("tbsp"));
        assert_eq!(p.ingredient_name, "vanilla");
    }

    #[test]
    fn multi_word_unit() {
        let p = parse_ingredient_line("2 fl oz syrup");
        assert_eq!(p.quantity, Some(2.0));
        assert_eq!(p.unit.as_deref(), Some("fl oz"));
        assert_eq!(p.ingredient_name, "syrup");
    }

    #[test]
    fn abbreviated_units_take_their_period_along() {
        for (line, qty, unit, name) in [
            ("8 oz. cream cheese, at room temperature", 8.0, "oz", "cream cheese, at room temperature"),
            ("1/4 tsp. cayenne pepper", 0.25, "tsp", "cayenne pepper"),
            ("1½ Tbsp. butter", 1.5, "tbsp", "butter"),
            ("2 lbs. potatoes", 2.0, "lb", "potatoes"),
            ("2 fl. oz. rum", 2.0, "fl oz", "rum"),
            ("¾ c. dried cranberries", 0.75, "cup", "dried cranberries"),
            ("2 c flour", 2.0, "cup", "flour"),
        ] {
            let p = parse_ingredient_line(line);
            assert_eq!(p.quantity, Some(qty), "{line}");
            assert_eq!(p.unit.as_deref(), Some(unit), "{line}");
            assert_eq!(p.ingredient_name, name, "{line}");
        }
    }

    #[test]
    fn c_for_cup_leaves_other_words_alone() {
        for (line, unit, name) in [
            ("3 carrots, sliced", None, "carrots, sliced"),
            ("2 cans black beans", Some("can"), "black beans"),
            ("4 cloves garlic", Some("clove"), "garlic"),
        ] {
            let p = parse_ingredient_line(line);
            assert_eq!(p.unit.as_deref(), unit, "{line}");
            assert_eq!(p.ingredient_name, name, "{line}");
        }
    }

    #[test]
    fn amount_written_against_its_unit() {
        for (line, qty, unit, name) in [
            ("500g beef mince", 500.0, "g", "beef mince"),
            ("500 g beef mince", 500.0, "g", "beef mince"),
            ("400ml crème fraîche", 400.0, "ml", "crème fraîche"),
            ("1.5kg potatoes", 1.5, "kg", "potatoes"),
            ("8oz. cheddar", 8.0, "oz", "cheddar"),
            ("1/2tsp salt", 0.5, "tsp", "salt"),
            ("1 1/2tbsp honey", 1.5, "tbsp", "honey"),
            ("1½tsp cumin", 1.5, "tsp", "cumin"),
            ("1L stock", 1.0, "L", "stock"),
            ("2 litres water", 2.0, "L", "water"),
            ("500g 00 flour", 500.0, "g", "00 flour"),
        ] {
            let p = parse_ingredient_line(line);
            assert_eq!(p.quantity, Some(qty), "{line}");
            assert_eq!(p.unit.as_deref(), Some(unit), "{line}");
            assert_eq!(p.ingredient_name, name, "{line}");
        }
    }

    #[test]
    fn same_amount_in_two_units_keeps_the_first() {
        for (line, qty, unit, name) in [
            ("225g/8oz plain flour", 225.0, "g", "plain flour"),
            ("350g/12½oz caster sugar", 350.0, "g", "caster sugar"),
            ("250ml/9fl oz milk", 250.0, "ml", "milk"),
            ("125ml/4½fl oz vegetable oil", 125.0, "ml", "vegetable oil"),
            ("500g/1lb 2oz beef mince", 500.0, "g", "beef mince"),
            ("1 litre/1¾ pints stock", 1.0, "L", "stock"),
            ("8 oz / 225 g cream cheese", 8.0, "oz", "cream cheese"),
            ("175g/6oz/¾ cup butter", 175.0, "g", "butter"),
            ("1/2 cup/125ml cream", 0.5, "cup", "cream"),
        ] {
            let p = parse_ingredient_line(line);
            assert_eq!(p.quantity, Some(qty), "{line}");
            assert_eq!(p.unit.as_deref(), Some(unit), "{line}");
            assert_eq!(p.ingredient_name, name, "{line}");
        }
    }

    #[test]
    fn joined_amounts_it_cannot_read_stay_whole() {
        for line in [
            "1lb 2oz beef mince",
            "20cm/8in pastry case",
            "4cm piece ginger",
            "400g",
            "2-3tbsp olive oil",
        ] {
            let p = parse_ingredient_line(line);
            assert_eq!(p.quantity, None, "{line}");
            assert_eq!(p.unit, None, "{line}");
            assert_eq!(p.ingredient_name, line);
        }
    }

    #[test]
    fn bracketed_prices_are_dropped() {
        for (line, qty, unit, name) in [
            ("1 Tbsp olive oil ($0.17)", Some(1.0), Some("tbsp"), "olive oil"),
            ("1 yellow onion (diced, $0.95)", Some(1.0), None, "yellow onion (diced)"),
            ("1 Tbsp olive oil ($0.18*)", Some(1.0), Some("tbsp"), "olive oil"),
            (
                "4 fully-cooked chicken sausage links (about 12 oz) ($4.99)",
                Some(4.0),
                None,
                "fully-cooked chicken sausage links (about 12 oz)",
            ),
            ("1 small red onion (£0.42), sliced", Some(1.0), None, "small red onion, sliced"),
            ("salt and pepper ($0.05)", None, None, "salt and pepper"),
            // Brackets without a price, and a price that is part of the wording.
            ("2 cans black beans (15 oz. each)", Some(2.0), Some("can"), "black beans (15 oz. each)"),
            ("1 $5 rotisserie chicken", Some(1.0), None, "$5 rotisserie chicken"),
        ] {
            let p = parse_ingredient_line(line);
            assert_eq!(p.quantity, qty, "{line}");
            assert_eq!(p.unit.as_deref(), unit, "{line}");
            assert_eq!(p.ingredient_name, name, "{line}");
        }
    }

    #[test]
    fn no_quantity_returns_full_line() {
        let p = parse_ingredient_line("salt to taste");
        assert_eq!(p.quantity, None);
        assert_eq!(p.unit, None);
        assert_eq!(p.ingredient_name, "salt to taste");
    }

    #[test]
    fn quantity_without_recognized_unit() {
        let p = parse_ingredient_line("1 large egg");
        assert_eq!(p.quantity, Some(1.0));
        assert_eq!(p.unit, None);
        assert_eq!(p.ingredient_name, "large egg");
    }

    #[test]
    fn trims_input_line() {
        let p = parse_ingredient_line("  2 cups flour  ");
        assert_eq!(p.quantity, Some(2.0));
        assert_eq!(p.unit.as_deref(), Some("cup"));
        assert_eq!(p.ingredient_name, "flour");
    }
}
