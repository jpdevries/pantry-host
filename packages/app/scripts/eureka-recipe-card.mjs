/**
 * A recipe drawn as an index card, for the media browser.
 *
 * Eureka pictures a file with whatever image its source hands it, so the
 * recipe source (eureka-recipe-source.mjs) hands it this: an SVG with the
 * photo, the name, who published it and the ingredients on ruled lines.
 *
 * The SVG is shown through an <img>, which means it cannot read the page's
 * theme tokens, load a font or fetch the photo itself. So the card is a
 * self-contained piece of paper: its own colours (dark ink on cream, the
 * same in a light or a dark theme, like a real card on a dark table), the
 * system font stack, and the photo inlined as a data URI by the caller.
 * Text is wrapped and cut by estimate, since nothing can measure it here.
 *
 * Pure: no I/O, same input gives the same string.
 */

export const CARD_WIDTH = 360;
export const CARD_HEIGHT = 480;

const PAD = 22;
const INNER = CARD_WIDTH - PAD * 2;
const PHOTO_HEIGHT = 168;

/* Contrast on the paper (#fbf7ee): ink 14.6:1, quiet 6.0:1, the red rule
 * and the blue lines are decoration and carry no meaning. */
const PAPER = '#fbf7ee';
const EDGE = '#d8d0bd';
const INK = '#1f2328';
const QUIET = '#565a61';
const RULE_RED = '#c8553d';
const RULE_BLUE = '#c9d6e3';

const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/**
 * Advance widths of printable ASCII (space to ~) in thousandths of an em,
 * from the Helvetica metrics. The card is set in whatever sans-serif the
 * viewer has, so this is an estimate, a few percent either way; `pinned`
 * below makes a nearly full line exact.
 */
const ASCII_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, // space to /
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, // 0 to ?
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, // @ to O
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, // P to _
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, // ` to o
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, // p to ~
];

/** Estimated width of a string in ems. */
function emWidth(text, bold = false) {
  let w = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code >= 32 && code < 127) w += ASCII_WIDTHS[code - 32];
    else if (code > 0x2e7f) w += 1000; // CJK, emoji and other full-width
    else if (ch === '…' || ch === '—') w += 1000;
    else if (ch === '·' || ch === '’' || ch === '‘') w += 278;
    else w += 580; // accented Latin, Greek, Cyrillic
  }
  return (w / 1000) * (bold ? 1.08 : 1.03);
}

/**
 * For a line that nearly fills the card: tell the renderer how wide to set
 * it, so a font that runs wider than the estimate is squeezed a few percent
 * instead of running off the edge. Shorter lines are left alone.
 */
function pinned(text, maxEm, size, bold = false) {
  const em = emWidth(text, bold);
  if (em < maxEm * 0.86) return '';
  return ` textLength="${(Math.min(em, maxEm) * size).toFixed(1)}" lengthAdjust="spacingAndGlyphs"`;
}

/** Cut one line to `maxEm`, ending in an ellipsis when something is lost. */
function fitLine(text, maxEm, bold = false) {
  if (emWidth(text, bold) <= maxEm) return text;
  let out = '';
  for (const ch of text) {
    if (emWidth(out + ch + '…', bold) > maxEm) break;
    out += ch;
  }
  return out.trimEnd() + '…';
}

/** Wrap on spaces into at most `maxLines` lines of `maxEm`. */
function wrap(text, maxEm, maxLines, bold = false) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  while (words.length) {
    const word = words[0];
    const next = line ? `${line} ${word}` : word;
    if (emWidth(next, bold) <= maxEm) {
      line = next;
      words.shift();
    } else if (!line) {
      // One word wider than the line: cut it.
      lines.push(fitLine(word, maxEm, bold));
      words.shift();
    } else {
      lines.push(line);
      line = '';
    }
    if (lines.length === maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (words.length && lines.length) {
    lines[lines.length - 1] = fitLine(`${lines[lines.length - 1]} ${words.join(' ')}`, maxEm, bold);
  }
  return lines;
}

/** "PT1H30M" → "1 h 30 min". Empty for anything else. */
export function readableDuration(iso) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?$/.exec(String(iso ?? ''));
  if (!m || (!m[1] && !m[2])) return '';
  const h = Number(m[1] ?? 0);
  const min = Number(m[2] ?? 0);
  return [h ? `${h} h` : '', min ? `${min} min` : ''].filter(Boolean).join(' ');
}

/** The line under the title: who, how long, how many. */
export function recipeMeta({ handle, totalTime, recipeYield }) {
  const serves = String(recipeYield ?? '').trim();
  return [
    handle ? `@${handle}` : '',
    readableDuration(totalTime),
    serves ? (/^\d+$/.test(serves) ? `serves ${serves}` : serves) : '',
  ].filter(Boolean);
}

/**
 * @param {object} recipe
 * @param {string} recipe.name
 * @param {string} [recipe.handle]
 * @param {string[]} [recipe.ingredients]
 * @param {string} [recipe.totalTime]   ISO 8601 duration
 * @param {string|number} [recipe.recipeYield]
 * @param {string} [recipe.photo]       data: URI, already sized for the card
 * @returns {string} SVG document
 */
export function recipeCardSvg({ name, handle, ingredients = [], totalTime, recipeYield, photo }) {
  const out = [];
  const titleSize = 24;
  const titleLines = wrap(String(name || 'Untitled recipe').trim(), INNER / titleSize, photo ? 2 : 3, true);

  let y = photo ? PHOTO_HEIGHT + 34 : 48;
  for (const line of titleLines) {
    out.push(
      `<text x="${PAD}" y="${y}" font-size="${titleSize}" font-weight="700" fill="${INK}"${pinned(line, INNER / titleSize, titleSize, true)}>${esc(line)}</text>`,
    );
    y += 29;
  }

  const metaSize = 13.5;
  // A long handle gives way before the time and the servings do.
  const [who, ...rest] = handle ? recipeMeta({ handle, totalTime, recipeYield }) : ['', ...recipeMeta({ totalTime, recipeYield })];
  const tail = rest.join(' · ');
  const sep = who && tail ? ' · ' : '';
  const meta = who
    ? fitLine(who, Math.max(INNER / metaSize - emWidth(sep + tail), 6)) + sep + tail
    : tail;
  if (meta) {
    y -= 5;
    const line = fitLine(meta, INNER / metaSize);
    out.push(
      `<text x="${PAD}" y="${y}" font-size="${metaSize}" fill="${QUIET}"${pinned(line, INNER / metaSize, metaSize)}>${esc(line)}</text>`,
    );
    y += 12;
  } else {
    y -= 14;
  }

  // The red line of an index card, then ruled lines for the ingredients.
  out.push(`<line x1="0" y1="${y}" x2="${CARD_WIDTH}" y2="${y}" stroke="${RULE_RED}" stroke-width="1.5"/>`);

  const itemSize = 15;
  const lineHeight = 23;
  const list = ingredients.map((s) => String(s).trim()).filter(Boolean);
  const room = Math.floor((CARD_HEIGHT - 14 - y) / lineHeight);
  const shown = list.length > room ? Math.max(room - 1, 0) : list.length;
  for (let i = 0; i < room; i++) {
    const base = y + lineHeight * (i + 1);
    out.push(`<line x1="0" y1="${base}" x2="${CARD_WIDTH}" y2="${base}" stroke="${RULE_BLUE}" stroke-width="1"/>`);
    const text =
      i < shown
        ? fitLine(list[i], INNER / itemSize)
        : i === shown && list.length > shown
          ? `+ ${list.length - shown} more`
          : '';
    if (!text) continue;
    out.push(
      `<text x="${PAD}" y="${base - 6}" font-size="${itemSize}" fill="${i < shown ? INK : QUIET}"${
        i < shown ? pinned(text, INNER / itemSize, itemSize) : ' font-style="italic"'
      }>${esc(text)}</text>`,
    );
  }

  const picture = photo
    ? `<image href="${esc(photo)}" x="0" y="0" width="${CARD_WIDTH}" height="${PHOTO_HEIGHT}" preserveAspectRatio="xMidYMid slice" clip-path="url(#card)"/>` +
      `<line x1="0" y1="${PHOTO_HEIGHT}" x2="${CARD_WIDTH}" y2="${PHOTO_HEIGHT}" stroke="${EDGE}" stroke-width="1"/>`
    : '';

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" font-family="${esc(FONT)}">` +
    `<defs><clipPath id="card"><rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="14"/></clipPath></defs>` +
    `<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="14" fill="${PAPER}"/>` +
    `<g clip-path="url(#card)">${picture}${out.join('')}</g>` +
    `<rect x="0.5" y="0.5" width="${CARD_WIDTH - 1}" height="${CARD_HEIGHT - 1}" rx="13.5" fill="none" stroke="${EDGE}"/>` +
    `</svg>`
  );
}

/**
 * The entry's text alternative. One sentence: Eureka ends the row's spoken
 * description with it (3.0.0-alpha.23), so it is heard on every row, and
 * the ingredients are real text on a host's card and on the recipe's page.
 */
export function recipeCardAlt({ name, handle, ingredients = [], totalTime, recipeYield }) {
  const count = ingredients.map((s) => String(s).trim()).filter(Boolean).length;
  const meta = recipeMeta({ handle, totalTime, recipeYield });
  const head = [String(name || 'Untitled recipe').trim(), ...meta].join(', ');
  return count ? `${head}, ${count} ${count === 1 ? 'ingredient' : 'ingredients'}.` : `${head}.`;
}
