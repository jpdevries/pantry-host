import { useEffect, useState } from 'react';
import { clearPixabayCache } from '@pantry-host/shared/pixabay';

// ── Module-level singleton for Pixabay settings ─────────────────────────
// Recipe cards render many times on /recipes and /menus, and the Bluesky feed
// needs the same two settings. Fetching /api/settings-read per card would be
// wasteful, so we cache the result in a module-level promise that they all
// share. The first caller triggers the fetch, later ones read the resolved
// value. Listeners are notified when the value changes (e.g. after Settings
// page save).

type PixabayState = { key: string | null; enabled: boolean };
let pixabaySettings: PixabayState | null = null;
let pixabayPromise: Promise<PixabayState> | null = null;
const pixabayListeners = new Set<(state: PixabayState) => void>();

async function fetchPixabaySettings(): Promise<PixabayState> {
  try {
    const res = await fetch('/api/settings-read');
    if (!res.ok) return { key: null, enabled: true };
    const body = (await res.json()) as {
      locked?: boolean;
      values?: Record<string, string | null>;
    };
    if (body.locked || !body.values) return { key: null, enabled: true };
    const maskedKey = body.values.PIXABAY_API_KEY;
    // The read route masks secrets. We need the real key for the API call
    // so we ask for reveal mode.
    let realKey: string | null = null;
    if (maskedKey) {
      const revealRes = await fetch('/api/settings-read?reveal=PIXABAY_API_KEY');
      if (revealRes.ok) {
        const revealBody = (await revealRes.json()) as { value?: string | null };
        realKey = revealBody.value ?? null;
      }
    }
    return {
      key: realKey,
      enabled: body.values.PIXABAY_FALLBACK_ENABLED === 'true',
    };
  } catch {
    return { key: null, enabled: false };
  }
}

export function usePixabaySettings(): PixabayState {
  const [state, setState] = useState<PixabayState>(() =>
    pixabaySettings ?? { key: null, enabled: false },
  );
  useEffect(() => {
    // Register as a listener so Settings page saves can push updates.
    const listener = (next: PixabayState) => setState(next);
    pixabayListeners.add(listener);
    if (!pixabaySettings && !pixabayPromise) {
      pixabayPromise = fetchPixabaySettings().then((next) => {
        pixabaySettings = next;
        pixabayListeners.forEach((l) => l(next));
        return next;
      });
    } else if (pixabaySettings) {
      setState(pixabaySettings);
    }
    return () => {
      pixabayListeners.delete(listener);
    };
  }, []);
  return state;
}

/** Called from the Settings page after saving so open RecipeCards can
 *  live-update without a reload. Also wipes the borrowed photo cache so
 *  a newly-disabled feature doesn't leave stale photos around. */
export function refreshPixabaySettings(): void {
  pixabayPromise = fetchPixabaySettings().then((next) => {
    const wasEnabled = !!(pixabaySettings && pixabaySettings.enabled && pixabaySettings.key);
    const nowEnabled = !!(next.enabled && next.key);
    if (wasEnabled && !nowEnabled) clearPixabayCache();
    pixabaySettings = next;
    pixabayListeners.forEach((l) => l(next));
    return next;
  });
}
