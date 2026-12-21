/**
 * <recipe-preview>: the expanded recipe card, the body of the Quick Preview
 * that Expand opens over the Eureka media browser. Where <recipe-card> has room
 * for a name and a few ingredient lines, this shows the whole record: photo,
 * who shared it, time and servings, the description, every ingredient and
 * the instructions.
 *
 * It is content only. The dialog around it (title, Close, the button that
 * chooses the recipe, the dimmed backdrop, focus) is Eureka's, which puts
 * this element in the dialog's body and sets its `entry`
 * (`previews` in `RecipeCardBrowser`, Eureka 3.0.0-alpha.29). That is why
 * this is an element and not a React component.
 *
 * It draws at once from the listing entry (`entry.recipe`) and then fetches
 * the record's JSON from `entry.absoluteURL` for what the entry leaves out:
 * the description, the instructions and any ingredients past the entry's cap.
 * Record text is set with `textContent`: anyone can write a record.
 */

export const RECIPE_PREVIEW_TAG = 'recipe-preview';

interface RecipePreviewEntry {
  path?: string;
  absoluteURL?: string;
  recipe?: {
    name?: string;
    meta?: string[];
    ingredients?: string[];
    ingredientCount?: number;
    photo?: string | null;
  };
}

interface RecipeRecord {
  text?: unknown;
  ingredients?: unknown;
  instructions?: unknown;
}

export interface RecipePreviewElement extends HTMLElement {
  entry: RecipePreviewEntry | undefined;
}

const STYLES = `
  :host {
    display: block;
    container-type: inline-size;
    color: var(--color-text-primary, CanvasText);
    font-family: inherit;
    font-size: 1rem;
    line-height: 1.5;
    text-align: start;
  }
  p, ul, ol, h3 { margin: 0; padding: 0; }
  .photo {
    display: block;
    inline-size: 100%;
    max-block-size: min(15rem, 35vh);
    aspect-ratio: 16 / 9;
    object-fit: cover;
    border-block-end: 1px solid var(--color-border-card, currentColor);
  }
  .photo[hidden] { display: none; }
  .body { padding: 1rem 1.25rem 1.5rem; }
  .meta { color: var(--color-text-secondary, inherit); font-size: 0.9375rem; overflow-wrap: anywhere; }
  .about { margin-block-start: 0.75rem; white-space: pre-line; overflow-wrap: anywhere; }
  .meta:empty, .about:empty { display: none; }
  .sections { display: grid; gap: 1.5rem; margin-block-start: 1.25rem; }
  @container (min-width: 36rem) {
    .sections { grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: 2rem; }
  }
  h3 {
    font-size: 0.8125rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    padding-block-end: 0.375rem;
    border-block-end: 2px solid var(--color-accent, currentColor);
  }
  /* Ruled lines, as on the back of the card. */
  .ingredients { list-style: none; }
  .ingredients li {
    padding-block: 0.375rem;
    border-block-end: 1px solid var(--color-border-card, currentColor);
    overflow-wrap: anywhere;
  }
  .steps { padding-inline-start: 1.5rem; margin-block-start: 0.625rem; }
  .steps li { margin-block-end: 0.625rem; padding-inline-start: 0.25rem; overflow-wrap: anywhere; }
  .steps li::marker { color: var(--color-text-secondary, inherit); font-weight: 700; }
  .note { margin-block-start: 0.625rem; color: var(--color-text-secondary, inherit); }
  .note:empty { display: none; }
`;

const TEMPLATE = `
  <img class="photo" alt="" decoding="async" hidden>
  <div class="body">
    <p class="meta"></p>
    <p class="about"></p>
    <div class="sections">
      <section aria-labelledby="ingredients-heading">
        <h3 id="ingredients-heading">Ingredients</h3>
        <ul class="ingredients"></ul>
        <p class="note ingredients-note"></p>
      </section>
      <section aria-labelledby="steps-heading">
        <h3 id="steps-heading">Instructions</h3>
        <ol class="steps"></ol>
        <p class="note steps-note" role="status"></p>
      </section>
    </div>
  </div>
`;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((line): line is string => typeof line === 'string' && line.trim() !== '') : [];

/** Define <recipe-preview>. Call in the browser; a no-op on the server and when already defined. */
export function defineRecipePreview(): void {
  if (typeof window === 'undefined' || !window.customElements || customElements.get(RECIPE_PREVIEW_TAG)) return;

  class RecipePreview extends HTMLElement implements RecipePreviewElement {
    private current: RecipePreviewEntry | undefined;
    private root: ShadowRoot;
    private loading: AbortController | null = null;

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
        const early = (this as unknown as { entry?: RecipePreviewEntry }).entry;
        delete (this as unknown as { entry?: RecipePreviewEntry }).entry;
        this.entry = early;
      }
    }

    disconnectedCallback() {
      if (this.loading) this.loading.abort();
      this.loading = null;
    }

    get entry() {
      return this.current;
    }

    set entry(entry: RecipePreviewEntry | undefined) {
      this.current = entry;
      if (this.loading) this.loading.abort();
      this.loading = null;
      const recipe = (entry && entry.recipe) || {};
      const ingredients = strings(recipe.ingredients);

      this.q<HTMLElement>('.meta').textContent = (recipe.meta || []).filter(Boolean).join(' · ');
      this.q<HTMLElement>('.about').textContent = '';
      this.list('.ingredients', ingredients);
      this.q<HTMLElement>('.ingredients-note').textContent = ingredients.length ? '' : 'No ingredients listed.';
      this.list('.steps', []);

      const photo = this.q<HTMLImageElement>('.photo');
      if (recipe.photo) {
        photo.onerror = () => {
          photo.hidden = true;
        };
        if (photo.getAttribute('src') !== recipe.photo) photo.src = recipe.photo;
        photo.hidden = false;
      } else {
        photo.removeAttribute('src');
        photo.hidden = true;
      }

      if (entry && entry.absoluteURL) void this.load(entry.absoluteURL, ingredients.length);
      else this.q<HTMLElement>('.steps-note').textContent = 'The instructions are not available here.';
    }

    /** The record itself: the description, the instructions, and the full ingredient list. */
    private async load(url: string, shown: number) {
      const note = this.q<HTMLElement>('.steps-note');
      const controller = new AbortController();
      this.loading = controller;
      note.textContent = 'Loading the instructions…';
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error(String(response.status));
        const record = ((await response.json()) as { value?: RecipeRecord }).value || {};
        if (controller.signal.aborted) return;
        if (typeof record.text === 'string') this.q<HTMLElement>('.about').textContent = record.text.trim();
        const all = strings(record.ingredients);
        if (all.length > shown) {
          this.list('.ingredients', all);
          this.q<HTMLElement>('.ingredients-note').textContent = '';
        }
        const steps = strings(record.instructions);
        this.list('.steps', steps);
        note.textContent = steps.length ? '' : 'This recipe has no instructions.';
      } catch {
        if (controller.signal.aborted) return;
        note.textContent = 'The instructions could not be loaded. Open the recipe to read them.';
      } finally {
        if (this.loading === controller) this.loading = null;
      }
    }

    private q<T extends Element>(selector: string) {
      return this.root.querySelector(selector) as T;
    }

    private list(selector: string, lines: string[]) {
      const list = this.q<HTMLElement>(selector);
      while (list.firstChild) list.removeChild(list.firstChild);
      for (const line of lines) {
        const item = document.createElement('li');
        item.textContent = line;
        list.appendChild(item);
      }
    }
  }

  customElements.define(RECIPE_PREVIEW_TAG, RecipePreview);
}
