/**
 * "Browse as Media Source": recipes shared on the AT Protocol, in the Eureka media
 * browser, each drawn as an index card with its ingredients. Newest first
 * across every publisher, or one publisher's folder at a time.
 *
 * Opt-in like the photo picker: it only renders when a media source address
 * is set (EUREKA_API_URL), and it expects the recipe browser that
 * `scripts/eureka-media-server.mjs` serves under `recipes/` at that address.
 * Choosing a card opens the recipe's AT detail page, where it can be read
 * and imported.
 *
 * In the thumbnail, grid and masonry layouts the tiles are real cards
 * (`recipe-card-element.ts`) that turn over to the ingredients. The table
 * layout shows the picture the media server draws, and the list layout is
 * text only.
 *
 * Expand (the row's link, Alt+Space, or Space on the focused card) opens a
 * quick preview of the whole recipe (`recipe-preview-element.ts`) in a dialog
 * over the browser, in place of the record's JSON in a new tab.
 */
import { createElement, useEffect, useRef, useState } from 'react';
import MediaSourcePicker, {
  type MediaBrowserApi,
  type MediaHostAction,
  type MediaPreview,
  type PickedMedia,
} from '@pantry-host/shared/components/MediaSourcePicker';
import {
  defineRecipePreview,
  RECIPE_PREVIEW_TAG,
  type RecipePreviewElement,
} from '@/components/recipe-preview-element';
import {
  defineRecipeCard,
  RECIPE_CARD_NAME,
  RECIPE_CARD_TAG,
  type RecipeCardElement,
} from '@/components/recipe-card-element';
import { parseAtUri } from '@pantry-host/shared/bluesky';
import { useKitchen } from '@/lib/kitchen-context';

interface Props {
  /** The EUREKA_API_URL setting. */
  mediaSourceUrl: string;
}

const NEWEST_FIRST = { by: 'editedOn', dir: 'descending' } as const;
const CARDS = { [RECIPE_CARD_NAME]: RECIPE_CARD_TAG };

interface RecipeEntry {
  path: string;
  card?: string;
  recipe?: { name?: string; ingredients?: string[]; ingredientCount?: number };
}

/** What turning a card to its ingredients says: the ingredients. */
function ingredientsSpoken(entry: RecipeEntry): string {
  const name = entry.recipe?.name ?? 'this recipe';
  const lines = entry.recipe?.ingredients ?? [];
  const total = entry.recipe?.ingredientCount ?? lines.length;
  if (!lines.length) return `${name}: no ingredients listed.`;
  const said = lines.slice(0, 15);
  return `Ingredients for ${name}: ${said.join('; ')}${total > said.length ? `; and ${total - said.length} more` : ''}.`;
}

/**
 * "Turn over": the one thing a recipe card does. A card has no tab stop and
 * ignores clicks, so this is how it turns: from the row's menu, the path
 * bar, or the shortcut on the focused card.
 */
function turnOverAction(browser: MediaBrowserApi): MediaHostAction[] {
  if (!browser.cards) return [];
  return [
    {
      id: 'turn-over',
      label: 'Turn over',
      keys: ['Alt+Shift+O'],
      appliesTo: (entry) => (entry as unknown as RecipeEntry).card === RECIPE_CARD_NAME,
      run: (entries) => {
        for (const item of entries as unknown as RecipeEntry[]) {
          const card = browser.cardFor(item.path) as RecipeCardElement | null;
          if (!card || typeof card.flip !== 'function') {
            browser.announce('Cards turn over in the thumbnail, grid and masonry layouts.', { visible: true });
            continue;
          }
          browser.announce(card.flip() ? ingredientsSpoken(item) : `Front of ${item.recipe?.name ?? 'the card'}.`);
        }
      },
    },
  ];
}

/** The expanded card. The entry is a property of the element, set once it is mounted. */
/**
 * Four tiles, for the layouts the browser opens in. Drawn here at the weight
 * of Font Awesome Light: a stand-in for fa-th-large (light), whose source
 * files were not on this machine. Decorative; the button's text names it.
 */
function GridIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="14"
      height="14"
      viewBox="0 0 512 512"
      fill="none"
      stroke="currentColor"
      strokeWidth="32"
      aria-hidden="true"
      focusable="false"
      className="shrink-0"
    >
      <rect x="48" y="48" width="176" height="176" rx="24" />
      <rect x="288" y="48" width="176" height="176" rx="24" />
      <rect x="48" y="288" width="176" height="176" rx="24" />
      <rect x="288" y="288" width="176" height="176" rx="24" />
    </svg>
  );
}

function RecipePreview({ entry }: { entry: unknown }) {
  const ref = useRef<RecipePreviewElement | null>(null);
  useEffect(() => {
    defineRecipePreview();
    if (ref.current) ref.current.entry = entry as RecipePreviewElement['entry'];
  }, [entry]);
  return createElement(RECIPE_PREVIEW_TAG, { ref });
}

/** What Expand shows for a recipe; anything else keeps Eureka's own Expand. */
function previewRecipe(entry: unknown): MediaPreview | null {
  const item = entry as RecipeEntry;
  if (item.card !== RECIPE_CARD_NAME || !item.recipe) return null;
  return {
    title: item.recipe.name || 'Untitled recipe',
    body: <RecipePreview entry={entry} />,
    chooseLabel: 'Open recipe',
  };
}

export default function RecipeCardBrowser({ mediaSourceUrl }: Props) {
  const kitchen = useKitchen();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');

  let apiUrl = '';
  try {
    apiUrl = new URL('recipes/', mediaSourceUrl.endsWith('/') ? mediaSourceUrl : `${mediaSourceUrl}/`).href;
  } catch {
    return null;
  }

  async function handleChosen(picked: PickedMedia) {
    setOpen(false);
    setError('');
    // The entry carries its AT URI; the record's JSON has it too, for a
    // media server that drops fields it does not know.
    let uri = (picked.entry as { atproto?: { uri?: string } }).atproto?.uri;
    if (!uri) {
      try {
        const res = await fetch(picked.url);
        uri = res.ok ? ((await res.json()) as { uri?: string }).uri : undefined;
      } catch {
        uri = undefined;
      }
    }
    const parsed = uri ? parseAtUri(uri) : null;
    if (!parsed) {
      setError(`Couldn't open ${picked.filename}: it has no AT Protocol address.`);
      return;
    }
    window.location.href = `/kitchens/${kitchen}/at/${parsed.repo}/${parsed.collection}/${parsed.rkey}#stage`;
  }

  return (
    <div className="mb-6" data-requires-js>
      <button
        type="button"
        onClick={() => {
          defineRecipeCard();
          setOpen(true);
        }}
        aria-haspopup="dialog"
        className="btn-secondary text-sm"
      >
        <GridIcon />
        Browse as Media Source
      </button>
      {/* Mounted empty, so the message is announced when it arrives. */}
      <p role="status" className={error ? 'mt-2 text-sm text-[var(--color-danger)]' : 'sr-only'}>
        {error}
      </p>
      <MediaSourcePicker
        open={open}
        onClose={() => setOpen(false)}
        apiUrl={apiUrl}
        title="Recipes on the AT Protocol"
        mode="grid"
        path="Recent"
        sort={NEWEST_FIRST}
        rememberLocation={false}
        // The card layouts show the picture; a list row is one line of text.
        compactList
        cards={CARDS}
        actions={turnOverAction}
        preview={previewRecipe}
        storagePrefix="pantryhost-eureka-recipes__"
        onChoose={handleChosen}
      />
    </div>
  );
}
