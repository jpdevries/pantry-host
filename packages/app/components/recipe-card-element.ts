/**
 * <recipe-card>: a recipe as a card that turns over, drawn in a tile of the
 * Eureka media browser (host-defined cards, Eureka 3.0.0-alpha.24, spec 01
 * CON-12b / 02 HTML-66i). The front is the dish: photo, name, who shared
 * it, time and servings. The back is the ingredients as real text, in the
 * page's own fonts and theme colours.
 *
 * Eureka puts the element around the picture it would have shown and hands
 * it the listing entry as `entry`; `scripts/eureka-recipe-source.mjs` puts
 * what is drawn here in `entry.recipe`. An entry without it (an older media
 * server) keeps Eureka's picture and does not turn.
 *
 * Rules the element keeps (they are Eureka's contract for a card):
 * - No tab stop and nothing on a click: a click selects the row and a
 *   double-click chooses it. Turning is a host action that calls `flip()`.
 * - It stays inside its box and sizes its type from its own width.
 * - Record text is set with `textContent`: anyone can write a record.
 *
 * Eureka makes a new element when a row scrolls back into view, so which
 * cards are turned is kept here by AT URI, not on the element.
 */

export const RECIPE_CARD_TAG = 'recipe-card';
/** The `card` name the recipe source puts on its entries: the lexicon. */
export const RECIPE_CARD_NAME = 'exchange.recipe.recipe';

interface RecipeCardData {
  name?: string;
  meta?: string[];
  ingredients?: string[];
  ingredientCount?: number;
  photo?: string | null;
}

interface RecipeCardEntry {
  path?: string;
  recipe?: RecipeCardData;
  atproto?: { uri?: string };
}

export interface RecipeCardElement extends HTMLElement {
  entry: RecipeCardEntry | undefined;
  /** Whether the ingredients face is showing. */
  readonly turned: boolean;
  /** Turn the card over. Returns whether the ingredients now show; false also when the card cannot turn. */
  flip(): boolean;
}

const turnedCards = new Set<string>();

const STYLES = `
  :host {
    position: relative;
    perspective: 70rem;
    color: var(--color-text-primary, CanvasText);
    font-family: inherit;
    text-align: start;
  }
  .inner {
    position: absolute;
    inset: 0;
    transform-style: preserve-3d;
    transition: transform 0.45s ease;
  }
  :host([turned]) .inner { transform: rotateY(180deg); }
  .still, .still * { transition: none !important; }
  @media (prefers-reduced-motion: reduce) { .inner { transition: none; } }
  .face {
    position: absolute;
    inset: 0;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--color-border-card, currentColor);
    border-radius: 4cqi;
    background: var(--color-bg-card, Canvas);
    -webkit-backface-visibility: hidden;
    backface-visibility: hidden;
  }
  .back { transform: rotateY(180deg); }
  p, ul { margin: 0; padding: 0; }
  .photo {
    display: block;
    flex: 1 1 0;
    min-block-size: 0;
    inline-size: 100%;
    object-fit: cover;
    border-block-end: 1px solid var(--color-border-card, currentColor);
  }
  .photo[hidden] { display: none; }
  .words { padding: 5cqi 6cqi 6cqi; }
  .plain { justify-content: center; }
  .plain .words { border-block-start: 0.8cqi solid var(--color-accent, currentColor); margin-inline: 6cqi; padding-inline: 0; }
  .name {
    font-size: clamp(0.9rem, 7.6cqi, 1.9rem);
    font-weight: 700;
    line-height: 1.15;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    overflow: hidden;
    text-wrap: balance;
  }
  .who, .meta, .count, .total {
    font-size: clamp(0.75rem, 4.3cqi, 1rem);
    line-height: 1.35;
    color: var(--color-text-secondary, inherit);
    overflow-wrap: anywhere;
  }
  /* The handle has a line to itself: handles are long, and one that wrapped
     left its separator alone on the next line. */
  .who { margin-block-start: 2cqi; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .who:empty, .meta:empty, .count:empty { display: none; }
  .back .name {
    font-size: clamp(0.8rem, 5.6cqi, 1.3rem);
    -webkit-line-clamp: 2;
    /* Room at the end for the tile's menu button, which sits over this corner. */
    padding-block: 5cqi 3cqi;
    padding-inline: 6cqi 17cqi;
    border-block-end: 0.6cqi solid var(--color-accent, currentColor);
  }
  /* A column that wraps: a line that does not fit moves to a second column,
     which is cut off, so no ingredient is ever shown cut in half. */
  .ingredients {
    flex: 1 1 0;
    min-block-size: 0;
    display: flex;
    flex-flow: column wrap;
    overflow: hidden;
    list-style: none;
    font-size: clamp(0.75rem, 4.7cqi, 1.05rem);
    line-height: 1.7;
  }
  .ingredients li {
    box-sizing: border-box;
    flex: none;
    inline-size: 100%;
    padding-inline: 6cqi;
    border-block-end: 1px solid var(--color-border-card, currentColor);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .total { padding: 2.5cqi 6cqi 4cqi; }
  /* Until there is a recipe to draw, Eureka's picture shows through. */
  :host(:not([data-drawn])) .inner { display: none; }
  :host([data-drawn]) .fallback { display: none; }
  ::slotted(*) { display: block; inline-size: 100%; block-size: 100%; margin: 0; object-fit: contain; }
`;

const TEMPLATE = `
  <div class="inner">
    <div class="face front">
      <img class="photo" alt="" decoding="async" hidden>
      <div class="words"><p class="name"></p><p class="who"></p><p class="meta"></p><p class="count"></p></div>
    </div>
    <div class="face back" aria-hidden="true">
      <p class="name"></p>
      <ul class="ingredients"></ul>
      <p class="total"></p>
    </div>
  </div>
  <slot class="fallback"></slot>
`;

const countText = (n: number) => `${n} ${n === 1 ? 'ingredient' : 'ingredients'}`;

/** Define <recipe-card>. Call in the browser, before or after Eureka draws: it upgrades the tiles already there. */
export function defineRecipeCard(): void {
  if (typeof window === 'undefined' || !window.customElements || customElements.get(RECIPE_CARD_TAG)) return;

  class RecipeCard extends HTMLElement implements RecipeCardElement {
    private current: RecipeCardEntry | undefined;
    private root: ShadowRoot;

    constructor() {
      super();
      this.root = this.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = STYLES;
      const body = document.createElement('template');
      body.innerHTML = TEMPLATE; // static markup; nothing from a record
      this.root.appendChild(style);
      this.root.appendChild(body.content);
    }

    connectedCallback() {
      // An `entry` set before the tag was defined sits on the element itself
      // and hides the setter; pass it through.
      if (Object.prototype.hasOwnProperty.call(this, 'entry')) {
        const early = (this as unknown as { entry?: RecipeCardEntry }).entry;
        delete (this as unknown as { entry?: RecipeCardEntry }).entry;
        this.entry = early;
      }
    }

    get entry() {
      return this.current;
    }

    set entry(entry: RecipeCardEntry | undefined) {
      this.current = entry;
      const recipe = entry && entry.recipe;
      if (!recipe) {
        // Nothing to draw with: keep Eureka's picture.
        this.removeAttribute('data-drawn');
        this.removeAttribute('turned');
        return;
      }
      const q = <T extends Element>(selector: string) => this.root.querySelector(selector) as T;
      const name = recipe.name || 'Untitled recipe';
      const ingredients = Array.isArray(recipe.ingredients) ? recipe.ingredients : [];
      const total = typeof recipe.ingredientCount === 'number' ? recipe.ingredientCount : ingredients.length;

      q<HTMLElement>('.front .name').textContent = name;
      q<HTMLElement>('.back .name').textContent = name;
      const facts = (recipe.meta || []).filter(Boolean);
      const who = facts.length && facts[0].charAt(0) === '@' ? facts[0] : '';
      q<HTMLElement>('.who').textContent = who;
      q<HTMLElement>('.meta').textContent = (who ? facts.slice(1) : facts).join(' · ');
      q<HTMLElement>('.count').textContent = total ? countText(total) : '';
      q<HTMLElement>('.total').textContent = total ? countText(total) : 'No ingredients listed';

      const list = q<HTMLUListElement>('.ingredients');
      while (list.firstChild) list.removeChild(list.firstChild);
      for (const line of ingredients) {
        const item = document.createElement('li');
        item.textContent = line;
        list.appendChild(item);
      }

      const photo = q<HTMLImageElement>('.photo');
      const front = q<HTMLElement>('.front');
      if (recipe.photo) {
        photo.onerror = () => {
          photo.hidden = true;
          front.classList.add('plain');
        };
        if (photo.getAttribute('src') !== recipe.photo) photo.src = recipe.photo;
        photo.hidden = false;
        front.classList.remove('plain');
      } else {
        photo.removeAttribute('src');
        photo.hidden = true;
        front.classList.add('plain');
      }

      // The card now says in text what the picture showed: take the picture
      // out, so its words are not read a second time. Eureka leaves it out.
      while (this.firstChild) this.removeChild(this.firstChild);
      this.setAttribute('data-drawn', '');
      this.show(turnedCards.has(this.key()), false);
    }

    get turned() {
      return this.hasAttribute('turned');
    }

    flip() {
      if (!this.current || !this.current.recipe) return false;
      const next = !this.turned;
      const key = this.key();
      if (next) turnedCards.add(key);
      else turnedCards.delete(key);
      this.show(next, true);
      return next;
    }

    private key() {
      const entry = this.current;
      return (entry && ((entry.atproto && entry.atproto.uri) || entry.path)) || '';
    }

    /** Show one face. The face turned away is hidden from assistive tech too. */
    private show(back: boolean, animate: boolean) {
      const inner = this.root.querySelector('.inner') as HTMLElement;
      if (!animate) inner.classList.add('still');
      this.toggleAttribute('turned', back);
      this.root.querySelector('.front')!.setAttribute('aria-hidden', back ? 'true' : 'false');
      this.root.querySelector('.back')!.setAttribute('aria-hidden', back ? 'false' : 'true');
      if (!animate) {
        void inner.offsetWidth; // apply without the turn, then let later turns animate
        inner.classList.remove('still');
      }
    }
  }

  customElements.define(RECIPE_CARD_TAG, RecipeCard);
}
