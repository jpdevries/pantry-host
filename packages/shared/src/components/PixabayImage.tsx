/**
 * Borrowed Pixabay fallback image for recipe cards.
 *
 * Renders a 16:9 landscape photo queried by recipe title, with courtesy
 * photographer attribution overlaid at the bottom. Per-recipe cache in
 * localStorage means a recipe is only queried again when its photo's
 * link has expired. "No match" is remembered for a week; a rate limit,
 * outage or bad key isn't, because it says nothing about the recipe.
 *
 * Pixabay's Content License makes attribution optional, but we still
 * render the "Photo by {user} on Pixabay" overlay for transparency
 * and to keep the visual pattern consistent across sources.
 *
 * The parent decides *whether* to render this component at all —
 * i.e. the parent checks that the recipe has no photoUrl of its own,
 * that the feature is enabled, and that an API key is configured.
 * This component assumes all those preconditions are met.
 */
import { useEffect, useState } from 'react';
import { CookingPot } from '@phosphor-icons/react';
import {
  searchPixabayPhoto,
  getPixabayCacheEntry,
  savePixabayCacheEntry,
  withPixabayUtm,
  PixabayBusyError,
  PIXABAY_ROOT_ATTRIBUTION,
  type PixabayHit,
} from '../pixabay';

interface Props {
  recipe: { id: string; title: string };
  apiKey: string;
  alt: string;
  /** When true, render nothing instead of the CookingPot placeholder
   *  for loading/miss states. Use on detail pages where a blank space
   *  is better than a faint icon in a hero slot. */
  hidePlaceholder?: boolean;
  /** When true, the attribution overlay is rendered visually but
   *  removed from the tab order and the a11y tree. Use inside card
   *  grids so a 50-card feed is still 50 tab stops, not 150 — one
   *  card's Link is the single tab stop, not three. Pixabay's
   *  Content License makes attribution optional, so visual-only
   *  display on cards is terms-compliant. Detail pages should leave
   *  this false (the default) — the credits belong in the tab order
   *  there, one stop away from the hero. */
  inCard?: boolean;
}

type State =
  | { status: 'loading' }
  /** `remembered`: from the cache, so its link may have expired. */
  | { status: 'hit'; hit: PixabayHit; remembered: boolean }
  | { status: 'miss' };

// Sessions-scoped flag so we only console.warn once per reload when a
// key is bad or rate-limited, not once per recipe card.
let warnedThisSession = false;

export default function PixabayImage({ recipe, apiKey, alt, hidePlaceholder, inCard }: Props) {
  const [state, setState] = useState<State>(() => {
    const cached = getPixabayCacheEntry(recipe.id);
    if (!cached) return { status: 'loading' };
    if (cached.failed) return { status: 'miss' };
    return { status: 'hit', hit: cached, remembered: true };
  });

  useEffect(() => {
    if (state.status !== 'loading') return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const lookUp = async () => {
      try {
        const hit = await searchPixabayPhoto(recipe.title, apiKey);
        // Saved even if the card is gone by now: the request is already spent.
        savePixabayCacheEntry(recipe.id, hit ?? { failed: true, at: Date.now(), noMatch: true });
        if (!cancelled) setState(hit ? { status: 'hit', hit, remembered: false } : { status: 'miss' });
      } catch (err) {
        if (cancelled) return;
        if (!warnedThisSession) {
          // eslint-disable-next-line no-console
          console.warn('[pixabay]', (err as Error).message);
          warnedThisSession = true;
        }
        if (err instanceof PixabayBusyError) retry = setTimeout(lookUp, err.retryAt - Date.now() + 1000);
        else setState({ status: 'miss' });
      }
    };
    lookUp();
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [state.status, recipe.id, recipe.title, apiKey]);

  if (state.status === 'hit') {
    const hit = state.hit;
    return (
      <div className="relative aspect-[16/9] overflow-hidden bg-[var(--color-bg-card)]">
        <picture>
          <source srcSet={hit.urlWeb} media="(max-width: 480px)" />
          <img
            src={hit.urlLarge}
            alt={alt}
            className="w-full h-full object-cover"
            loading="lazy"
            onError={() => {
              // Pixabay's links expire, so ask for a new one. If a link we
              // just got fails too, settle for no photo: the attribution
              // overlay goes with it, where "blank space with photographer
              // credit" would look broken. The detail page reserves an
              // aspect-[16/9] box, so that doesn't shift the layout.
              if (state.remembered) {
                setState({ status: 'loading' });
                return;
              }
              savePixabayCacheEntry(recipe.id, { failed: true, at: Date.now(), noMatch: true });
              setState({ status: 'miss' });
            }}
          />
        </picture>
        <div
          className="absolute bottom-0 left-0 right-0 px-2 py-1 text-white text-[10px] leading-tight truncate text-right"
          style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
          aria-hidden={inCard ? true : undefined}
        >
          Photo by{' '}
          <a
            href={withPixabayUtm(hit.pageUrl)}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
            onClick={(e) => e.stopPropagation()}
            tabIndex={inCard ? -1 : undefined}
          >
            {hit.photographerName}
          </a>{' '}
          on{' '}
          <a
            href={PIXABAY_ROOT_ATTRIBUTION}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
            onClick={(e) => e.stopPropagation()}
            tabIndex={inCard ? -1 : undefined}
          >
            Pixabay
          </a>
        </div>
      </div>
    );
  }

  // loading / miss → placeholder (or nothing on detail pages)
  if (hidePlaceholder) return null;
  return (
    <div className="aspect-[16/9] flex items-center justify-center bg-[var(--color-bg-card)] text-[var(--color-text-secondary)] opacity-30">
      <CookingPot size={48} weight="light" aria-hidden />
    </div>
  );
}
