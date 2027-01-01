import { useState, useEffect, useMemo } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { gql } from '@/lib/gql';
import { getFileURL } from '@/lib/storage-opfs';
import { ShoppingCart, Heart } from '@phosphor-icons/react';
import { HIDDEN_TAGS } from '@pantry-host/shared/constants';
import { nameMatcher } from '@pantry-host/shared/name-search';
import { readFavorites } from '@pantry-host/shared/favorites';
import { recipeApiIdFromSourceUrl } from '@pantry-host/shared/recipe-api';
import PixabayImage from '@pantry-host/shared/components/PixabayImage';
import { clearPixabayCache } from '@pantry-host/shared/pixabay';
import {
  RECIPE_READINESS_QUERY,
  readinessSummary,
  recipeReadiness,
  splitByReadiness,
  type RecipeReadiness,
  type RecipeReadinessData,
} from '@pantry-host/shared/recipe-readiness';

interface Recipe {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  tags: string[];
  photoUrl: string | null;
  sourceUrl: string | null;
  prepTime: number | null;
  cookTime: number | null;
  servings: number | null;
  queued: boolean;
  createdAt: string;
}

const RECIPES_QUERY = `
  query Recipes($kitchenSlug: String) {
    recipes(kitchenSlug: $kitchenSlug) { id slug title description tags photoUrl sourceUrl prepTime cookTime servings queued createdAt }
  }
`;

/**
 * Returns false for sources we know never have images (recipe-api, today).
 * Returns true for everything else — hand-entered recipes, Cooklang, etc. —
 * so their cards still reserve an image zone (rendered as placeholder or
 * Pixabay fallback depending on settings).
 */
function recipeSourceHasImages(recipe: { sourceUrl: string | null }): boolean {
  if (!recipe.sourceUrl) return true;
  if (recipeApiIdFromSourceUrl(recipe.sourceUrl)) return false;
  return true;
}

const TOGGLE_QUEUED = `mutation($id: String!) { toggleRecipeQueued(id: $id) { id queued } }`;

type KeyboardMode = 'nav-and-queue' | 'nav-only' | 'queue-only';

function RecipeCard({
  recipe,
  onToggleQueue,
  pixabayKey,
  pixabayEnabled,
  keyboardMode,
  base,
}: {
  recipe: Recipe;
  onToggleQueue: (id: string) => void;
  pixabayKey: string | null;
  pixabayEnabled: boolean;
  keyboardMode: KeyboardMode;
  /** Kitchen-aware path prefix: '' for home, `/kitchens/{slug}` otherwise. */
  base: string;
}) {
  // tabIndex={-1} only removes elements from the keyboard tab order;
  // mouse clicks and assistive-tech navigation-by-role still work.
  const titleTabIndex = keyboardMode === 'queue-only' ? -1 : undefined;
  const queueTabIndex = keyboardMode === 'nav-only' ? -1 : undefined;
  const [photoSrc, setPhotoSrc] = useState<string | null>(null);
  const totalTime = (recipe.prepTime ?? 0) + (recipe.cookTime ?? 0);
  const visibleTags = recipe.tags.filter((t) => !HIDDEN_TAGS.has(t.toLowerCase()));

  useEffect(() => {
    if (!recipe.photoUrl) return;
    if (recipe.photoUrl.startsWith('opfs://')) {
      getFileURL(recipe.photoUrl.replace('opfs://', '')).then(setPhotoSrc).catch(() => {});
    } else {
      setPhotoSrc(recipe.photoUrl);
    }
  }, [recipe.photoUrl]);

  // Decide how to render the image zone.
  //  1. recipe has own photo             → real photo
  //  2. Pixabay fallback configured      → PixabayImage (borrowed, attribution overlay)
  //  3. source "normally has images"     → empty 16:9 placeholder (existing behavior)
  //  4. source has no images (recipe-api) → compact text card, no image zone at all
  const pixabayActive = pixabayEnabled && !!pixabayKey;
  let imageZone: 'own' | 'pixabay' | 'placeholder' | 'none';
  if (photoSrc) imageZone = 'own';
  else if (pixabayActive) imageZone = 'pixabay';
  else if (recipeSourceHasImages(recipe)) imageZone = 'placeholder';
  else imageZone = 'none';

  return (
    <div className="card rounded-xl overflow-hidden group">
      {imageZone === 'own' && (
        <Link to={`${base}/recipes/${recipe.slug || recipe.id}#stage`} className="block aspect-[16/9] overflow-hidden bg-[var(--color-bg-card)]" tabIndex={-1} aria-hidden="true">
          <img
            src={photoSrc!}
            alt={recipe.title}
            className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform"
            loading="lazy"
          />
        </Link>
      )}
      {imageZone === 'pixabay' && (
        <Link to={`${base}/recipes/${recipe.slug || recipe.id}#stage`} className="block overflow-hidden" tabIndex={-1} aria-hidden="true">
          <PixabayImage recipe={{ id: recipe.id, title: recipe.title }} apiKey={pixabayKey!} alt={recipe.title} inCard />
        </Link>
      )}
      {imageZone === 'placeholder' && (
        <div className="aspect-[16/9] bg-[var(--color-bg-card)]" />
      )}

      {/* Title + queue toggle */}
      <div className="px-4 pt-3 flex items-start justify-between gap-2">
        <Link
          to={`${base}/recipes/${recipe.slug || recipe.id}#stage`}
          className="font-bold text-base leading-snug hover:underline line-clamp-2"
          tabIndex={titleTabIndex}
        >
          {recipe.title}
        </Link>
        <button
          type="button"
          onClick={(e) => { e.preventDefault(); onToggleQueue(recipe.id); }}
          aria-label={recipe.queued ? `Remove ${recipe.title} from list` : `Add ${recipe.title} to list`}
          aria-pressed={recipe.queued}
          tabIndex={queueTabIndex}
          className={`add-to-list-cta w-7 h-7 flex items-center justify-center shrink-0 ${recipe.queued ? 'is-active' : ''}`}
        >
          <ShoppingCart size={14} aria-hidden />
        </button>
      </div>

      {/* Metadata */}
      <div className="px-4 pt-1 flex items-center gap-3 text-sm text-[var(--color-text-secondary)]">
        {totalTime > 0 && <span>{totalTime} min</span>}
        {recipe.servings != null && <span>{recipe.servings} servings</span>}
      </div>

      {/* Tags */}
      {visibleTags.length > 0 && (
        <div className="px-4 pt-2 pb-3 flex flex-wrap gap-1">
          {visibleTags.slice(0, 4).map((t) => (
            <span key={t} className="tag">{t}</span>
          ))}
        </div>
      )}
      {visibleTags.length === 0 && <div className="pb-3" />}
    </div>
  );
}

function usePixabaySettings(): { key: string | null; enabled: boolean } {
  const [state, setState] = useState<{ key: string | null; enabled: boolean }>(() => {
    if (typeof window === 'undefined') return { key: null, enabled: true };
    return {
      key: window.localStorage.getItem('pixabay-api-key'),
      // Default OFF — opt-in feature. User must explicitly toggle on
      // in Settings (after adding a key).
      enabled: window.localStorage.getItem('pixabay-fallback-enabled') === 'true',
    };
  });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handler = (e: StorageEvent) => {
      if (e.key === 'pixabay-api-key') {
        setState((prev) => ({ ...prev, key: e.newValue }));
        if (!e.newValue) clearPixabayCache();
      } else if (e.key === 'pixabay-fallback-enabled') {
        const nextEnabled = e.newValue === 'true';
        setState((prev) => ({ ...prev, enabled: nextEnabled }));
        if (!nextEnabled) clearPixabayCache();
      }
    };
    window.addEventListener('storage', handler);
    return () => window.removeEventListener('storage', handler);
  }, []);
  return state;
}

const RECIPE_FILTERS: { key: string; label: string; tags: string[] }[] = [
  // Dietary
  { key: 'gluten-free', label: 'Gluten-Free', tags: ['gluten-free'] },
  { key: 'vegan', label: 'Vegan', tags: ['vegan'] },
  { key: 'vegetarian', label: 'Vegetarian', tags: ['vegetarian', 'vegan'] },
  { key: 'keto', label: 'Keto', tags: ['keto'] },
  // Meal
  { key: 'breakfast', label: 'Breakfast', tags: ['breakfast', 'brunch'] },
  { key: 'lunch', label: 'Lunch', tags: ['lunch'] },
  { key: 'dinner', label: 'Dinner', tags: ['dinner'] },
  { key: 'dessert', label: 'Dessert', tags: ['dessert'] },
  { key: 'snack', label: 'Snack', tags: ['snack'] },
  { key: 'drink', label: 'Drink', tags: ['drink', 'juice', 'milkshake', 'coffee'] },
  // Method
  { key: 'instant-pot', label: 'Instant Pot', tags: ['instant-pot'] },
  { key: 'griddle', label: 'Griddle', tags: ['griddle'] },
  { key: 'no-cook', label: 'No Cook', tags: ['no-cook', 'no-bake'] },
  { key: 'quick', label: 'Quick', tags: ['quick', 'quick-dinner'] },
  // Lifestyle
  { key: 'breastfeeding-safe', label: 'Breastfeeding Safe', tags: ['breastfeeding-safe'] },
  { key: 'baby-food', label: 'Baby Food', tags: ['baby-food', 'first-foods'] },
  { key: 'lactation', label: 'Lactation', tags: ['lactation'] },
  { key: 'sustainable', label: 'Sustainable', tags: ['sustainable', 'local'] },
];

export default function RecipesPage() {
  const kitchen = useParams<{ kitchen?: string }>().kitchen ?? 'home';
  // Path prefix for internal links so they stay on the active kitchen.
  const base = `/kitchens/${kitchen}`;
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [activeFilters, setActiveFilters] = useState<Set<string>>(new Set());
  const pixabay = usePixabaySettings();
  // `?favorites=1` — intersect recipes with localStorage.favorites.
  const [searchParams, setSearchParams] = useSearchParams();
  const favoritesOnly = searchParams.get('favorites') === '1';
  const [favoriteIds, setFavoriteIds] = useState<string[]>([]);
  useEffect(() => { setFavoriteIds(readFavorites()); }, []);
  function clearFavoritesFilter() {
    const next = new URLSearchParams(searchParams);
    next.delete('favorites');
    setSearchParams(next, { replace: true });
  }

  // `?onhand=1` — "Ingredients on hand": only recipes whose ingredients are
  // all or mostly in the pantry. In the URL so the choice survives a trip to
  // a recipe and back. What it needs (every recipe's ingredient lines + the
  // pantry) is fetched when the box is checked, not with the page.
  const onHandOnly = searchParams.get('onhand') === '1';
  // null = not loaded yet.
  const [readiness, setReadiness] = useState<Map<string, RecipeReadiness> | null>(null);
  const [readinessFailed, setReadinessFailed] = useState(false);
  useEffect(() => { setReadiness(null); }, [kitchen]);
  useEffect(() => {
    if (!onHandOnly) return;
    let stale = false;
    setReadinessFailed(false);
    gql<RecipeReadinessData>(RECIPE_READINESS_QUERY, { kitchenSlug: kitchen })
      .then((d) => { if (!stale) setReadiness(recipeReadiness(d)); })
      .catch((err) => {
        console.error(err);
        if (!stale) setReadinessFailed(true);
      });
    return () => { stale = true; };
  }, [onHandOnly, kitchen]);
  function toggleOnHand(next: boolean) {
    const params = new URLSearchParams(searchParams);
    if (next) params.set('onhand', '1');
    else params.delete('onhand');
    setSearchParams(params, { replace: true });
  }

  // Keyboard-flow mode. Revealed only on focus-within of <main id="stage">
  // (the Layout adds `group/stage`). Default: current two-tab-per-card
  // behavior. Persisted so power users don't re-pick on every visit.
  const [keyboardMode, setKeyboardMode] = useState<KeyboardMode>(() => {
    if (typeof window === 'undefined') return 'nav-and-queue';
    const v = localStorage.getItem('recipes-grid-keyboard-mode');
    return (v === 'nav-only' || v === 'queue-only' || v === 'nav-and-queue') ? v : 'nav-and-queue';
  });
  useEffect(() => {
    if (typeof window !== 'undefined') localStorage.setItem('recipes-grid-keyboard-mode', keyboardMode);
  }, [keyboardMode]);

  useEffect(() => {
    setLoading(true);
    gql<{ recipes: Recipe[] }>(RECIPES_QUERY, { kitchenSlug: kitchen })
      .then((d) => setRecipes(d.recipes))
      .catch(console.error)
      .finally(() => setLoading(false));
  }, [kitchen]);

  async function handleToggleQueue(id: string) {
    // Optimistic update
    setRecipes((prev) => prev.map((r) => r.id === id ? { ...r, queued: !r.queued } : r));
    try {
      const data = await gql<{ toggleRecipeQueued: { id: string; queued: boolean } }>(TOGGLE_QUEUED, { id });
      setRecipes((prev) => prev.map((r) => r.id === data.toggleRecipeQueued.id ? { ...r, queued: data.toggleRecipeQueued.queued } : r));
    } catch {
      setRecipes((prev) => prev.map((r) => r.id === id ? { ...r, queued: !r.queued } : r));
    }
  }

  const availableFilters = useMemo(() =>
    RECIPE_FILTERS.filter((f) =>
      recipes.some((r) => r.tags.some((t) => f.tags.includes(t.toLowerCase())))
    ), [recipes]);

  function toggleFilter(key: string) {
    setActiveFilters((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const favoriteSet = useMemo(() => new Set(favoriteIds), [favoriteIds]);
  const favoriteFiltered = favoritesOnly ? recipes.filter((r) => favoriteSet.has(r.id)) : recipes;
  // Singular and plural forms match each other; see shared/name-search.
  const matches = nameMatcher(search);
  const searched = favoriteFiltered.filter((r) => matches(r.title) || r.tags.some(matches));
  const filtered = activeFilters.size === 0
    ? searched
    : searched.filter((r) => {
        const tags = r.tags.map((t) => t.toLowerCase());
        return [...activeFilters].every((fKey) => {
          const f = RECIPE_FILTERS.find((rf) => rf.key === fKey);
          return f && tags.some((t) => f.tags.includes(t));
        });
      });
  // Ingredients on hand: everything on hand first, then most of it.
  const ready = onHandOnly && readiness ? splitByReadiness(filtered, readiness) : null;
  const shown = ready ? ready.all.concat(ready.most) : filtered;
  // Text for the pre-mounted status region under the checkbox. Empty while
  // the box is unchecked, the recipes haven't loaded, or there are none.
  let onHandStatus = '';
  if (onHandOnly && !loading && recipes.length > 0) {
    if (ready) onHandStatus = readinessSummary(ready.all.length, ready.most.length);
    else onHandStatus = readinessFailed ? 'Couldn\u2019t check your pantry.' : 'Checking your pantry\u2026';
  }
  const skeleton = (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6" aria-hidden="true">
      {[1, 2, 3].map((i) => (
        <div key={i} className="h-64 rounded-xl bg-[var(--color-bg-card)] animate-pulse" />
      ))}
    </div>
  );

  return (
    <div>
      <Link to={`${base}/recipes/feeds/bluesky`} className="mb-6 flex items-center gap-4 card p-4 rounded-xl hover:border-[var(--color-accent)] transition-colors">
        <svg fill="currentColor" viewBox="0 0 600 530" width={32} height={28} aria-hidden="true" className="shrink-0 opacity-60" xmlns="http://www.w3.org/2000/svg">
          <path d="M135.72 44.03C202.216 93.951 273.74 195.17 299.91 249.49c26.17-54.32 97.694-155.539 164.19-205.46C512.18 8.005 590 -19.728 590 69.04c0 17.726-10.155 148.928-16.111 170.208-20.703 73.984-96.144 92.854-163.25 81.433 117.262 19.96 147.131 86.084 82.654 152.208-122.385 125.621-175.86-31.511-189.563-71.807-2.512-7.387-3.687-10.832-3.69-7.905-.003-2.927-1.179.518-3.69 7.905-13.704 40.296-67.18 197.428-189.563 71.807-64.477-66.124-34.61-132.251 82.65-152.208-67.105 11.421-142.548-7.45-163.25-81.433C20.232 217.968 10.077 86.766 10.077 69.04c0-88.768 77.82-61.035 125.9-25.01z" />
        </svg>
        <div className="flex-1 min-w-0">
          <p className="font-semibold text-sm">Browse recipes from Bluesky</p>
          <p className="text-xs text-[var(--color-text-secondary)]">Discover recipes shared on AT Protocol by the community</p>
        </div>
      </Link>

      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <h1 className="text-3xl font-bold">Your Recipes</h1>
        <div className="flex gap-2">
          <Link to={`${base}/recipes/import#stage`} className="btn-secondary">Import</Link>
          <Link to={`${base}/recipes/new#stage`} className="btn-primary">New recipe</Link>
        </div>
      </div>

      <input
        type="search"
        placeholder="Search recipes..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className="field-input w-full mb-4"
      />

      <div className="mb-4">
        <label className="inline-flex items-center gap-2 text-sm cursor-pointer">
          <input
            type="checkbox"
            checked={onHandOnly}
            onChange={(e) => toggleOnHand(e.target.checked)}
            aria-describedby="onhand-desc"
            className="w-4 h-4 accent-[var(--color-accent)]"
          />
          <span>Ingredients on hand</span>
        </label>
        <p id="onhand-desc" className="text-xs text-[var(--color-text-secondary)] mt-1">
          Only recipes you can make now, with all or most ingredients in your pantry.
        </p>
        {/* Mounted empty so the result is announced when it arrives. */}
        <p role="status" className="text-xs font-medium">
          {onHandStatus && <span className="block mt-1">{onHandStatus}</span>}
        </p>
      </div>

      {favoritesOnly && (
        <div className="mb-4 inline-flex items-center gap-2">
          <span
            className="tag inline-flex items-center gap-1"
            style={{ color: 'var(--color-accent)' }}
            title="Showing only favorited recipes"
          >
            <Heart size={12} weight="fill" aria-hidden />
            Favorites only
          </span>
          <button
            type="button"
            onClick={clearFavoritesFilter}
            className="text-xs text-[var(--color-text-secondary)] hover:underline px-2 py-1"
          >
            Show all recipes
          </button>
        </div>
      )}

      {availableFilters.length > 0 && (
        <div className="mb-6 relative">
          <a href="#recipes-after-filters" className="skip-link">Skip filters</a>
          <p id="filter-desc" className="text-xs text-[var(--color-text-secondary)] mb-2">Filter by tag</p>
          <div className="flex flex-wrap gap-2" role="group" aria-labelledby="filter-desc">
            {availableFilters.map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => toggleFilter(f.key)}
                aria-pressed={activeFilters.has(f.key)}
                className="text-xs font-medium px-3 py-1.5 rounded-full border-2 transition-colors"
                style={activeFilters.has(f.key)
                  ? { backgroundColor: 'var(--color-accent)', color: 'var(--color-bg-body)', borderColor: 'var(--color-accent)', fontWeight: 700 }
                  : { borderColor: 'var(--color-border-card)', color: 'var(--color-text-secondary)' }
                }
              >
                {f.label}
              </button>
            ))}
            {activeFilters.size > 0 && (
              <button
                type="button"
                onClick={() => setActiveFilters(new Set())}
                className="text-xs text-[var(--color-text-secondary)] hover:underline px-2 py-1.5"
              >
                Clear
              </button>
            )}
          </div>
          <div id="recipes-after-filters" tabIndex={-1} className="sr-only">Skipped filters</div>
        </div>
      )}

      {loading ? skeleton : filtered.length === 0 ? (
        <p className="text-[var(--color-text-secondary)] text-sm">
          {recipes.length === 0
            ? 'No recipes yet. Create your first one!'
            : 'No recipes match your search.'}
        </p>
      ) : onHandOnly && !ready ? (
        // The status line under the checkbox already says "Checking your
        // pantry…", so the placeholder adds no text.
        readinessFailed ? (
          <p className="text-[var(--color-text-secondary)] text-sm">
            Couldn&rsquo;t check your pantry. Uncheck &ldquo;Ingredients on hand&rdquo; to see all recipes.
          </p>
        ) : skeleton
      ) : shown.length === 0 ? (
        <p className="text-[var(--color-text-secondary)] text-sm">
          None of these recipes has all or most of its ingredients on hand.
        </p>
      ) : (
        <>
          {/* Keyboard-flow toggle — hidden at rest, revealed only when
              <main id="stage"> gains focus-within (Layout adds group/stage).
              Lets keyboard users halve their tab stops per card. Mouse
              and touch users never see this. */}
          <fieldset
            className="mb-6 card p-3 text-sm opacity-0 pointer-events-none transition-opacity duration-150 group-focus-within/stage:opacity-100 group-focus-within/stage:pointer-events-auto"
            aria-label="Keyboard navigation mode"
          >
            <legend className="px-2 text-xs font-semibold uppercase tracking-wider text-[var(--color-text-secondary)]">User Flow</legend>
            <div className="flex flex-wrap gap-4 px-2">
              {([
                { value: 'nav-and-queue', label: 'Navigate & queue' },
                { value: 'nav-only', label: 'Navigate only' },
                { value: 'queue-only', label: 'Queue only' },
              ] as const).map((opt) => (
                <label key={opt.value} className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="recipes-grid-keyboard-mode"
                    value={opt.value}
                    checked={keyboardMode === opt.value}
                    onChange={() => setKeyboardMode(opt.value)}
                    className="accent-[var(--color-accent)]"
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div id="recipe-list" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {shown.map((r) => (
              <RecipeCard
                key={r.id}
                recipe={r}
                onToggleQueue={handleToggleQueue}
                pixabayKey={pixabay.key}
                pixabayEnabled={pixabay.enabled}
                keyboardMode={keyboardMode}
                base={base}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
