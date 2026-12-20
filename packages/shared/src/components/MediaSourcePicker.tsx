/**
 * "Choose from media source": the Eureka media browser in a modal, for
 * picking a file that is not on this device (S3-compatible storage, Google
 * Drive, WebDAV, a folder on another machine: whatever the user's Eureka
 * server lists).
 *
 * Opt-in. The host passes the Eureka server's address (`apiUrl`, the
 * EUREKA_API_URL setting) and only renders this when it is set.
 *
 * Eureka's code is not bundled. The host serves the prebuilt
 * <eureka-browser> element, stylesheet and icon sprite as static files
 * under `assetsBase` (packages/app/scripts/copy-eureka-assets.mjs puts them
 * in public/eureka/{version}/ and names the version in version.json), and
 * this component loads them the first time it opens. That keeps Eureka out of Rex's bundler and out of the legacy
 * (Chromium 75) build, and lets the element find its worker next to itself.
 *
 * The picker only chooses: uploads, rename, delete, move and crop are
 * switched off. What the host does with the file is its own business; the
 * recipe form copies the bytes into /uploads so the photo does not depend
 * on the media source staying reachable.
 */
import { createElement, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { FileEntry } from '@markuptips/eureka-core';
import Modal from './Modal';

export interface PickedMedia {
  /** Absolute URL of the file's bytes, resolved against the Eureka server. */
  url: string;
  filename: string;
  /** Bytes, as the media source reports them. */
  fileSize: number;
  dimensions?: [number, number];
  /** Alt text, when the media source has any. */
  alt?: string;
  /** The entry as Eureka handed it over, for anything not lifted out above. */
  entry: FileEntry;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** Base URL of the Eureka server's API (EUREKA_API_URL). */
  apiUrl: string;
  /** Where this site serves Eureka's static files. */
  assetsBase?: string;
  /** Dialog title, also its accessible name. */
  title?: string;
  /** Layout to open in; the person's own later choice is remembered. */
  mode?: 'table' | 'thumb' | 'grid' | 'list' | 'masonry';
  /** Folder to open in. */
  path?: string;
  /** Order to open in. */
  sort?: { by: 'filename' | 'dimensions' | 'fileSize' | 'editedOn'; dir: 'ascending' | 'descending' };
  /** Show the folder panel from the start. Eureka makes every folder in it
   *  a tab stop, so leave it closed when there are many. */
  treeOpen?: boolean;
  /** Keeps this browser's remembered view apart from another's on the same
   *  site (a photo picker and a recipe browser should not share a layout). */
  storagePrefix?: string;
  /** false: always open at `path` instead of where the person last was
   *  (Eureka 3.0.0-alpha.23; earlier versions ignore it). */
  rememberLocation?: boolean;
  /** The list layout as one line of text a row: no picture column and a
   *  smaller choose control. For browsers whose other layouts already show
   *  the picture. Wide frame only; the narrow list is Eureka's own. */
  compactList?: boolean;
  /** Host-defined cards (Eureka 3.0.0-alpha.24): entry `card` name to the tag
   *  of a custom element this page defines. Earlier versions show the picture. */
  cards?: Record<string, string>;
  /** Host actions for the rows: built once the browser is ready, with what
   *  they need to reach it. Called again on each opening. */
  actions?: (browser: MediaBrowserApi) => MediaHostAction[];
  /** A quick preview for Expand. Return what to show for an entry, or null
   *  to leave Eureka's own Expand (the file in a new tab). With it, Expand,
   *  its Alt+Space shortcut and Space on the focused row open the preview in
   *  a dialog over the browser. */
  preview?: (entry: FileEntry) => MediaPreview | null;
  onChoose: (file: PickedMedia) => void;
}

/** What a quick preview shows. */
export interface MediaPreview {
  /** The preview dialog's title and accessible name. */
  title: string;
  body: ReactNode;
  /** The button that chooses the previewed file. Default "Choose". */
  chooseLabel?: string;
}

/** A row action the host adds (Eureka spec 01 CON-12a). */
export interface MediaHostAction {
  /** Lower-case letters, digits and hyphens; unique. */
  id: string;
  /** The visible verb. */
  label: string;
  icon?: string;
  /** Shortcut chords for the focused row, e.g. `Alt+Shift+O`. */
  keys?: string[];
  appliesTo?: 'file' | 'folder' | 'both' | ((entry: FileEntry) => boolean);
  scope?: 'row' | 'bulk' | 'both';
  run?: (entries: FileEntry[]) => void;
}

export interface MediaBrowserApi {
  /** Whether this Eureka draws host-defined cards. */
  cards: boolean;
  /** The card element of the entry at `path`, when one is drawn. */
  cardFor: (path: string) => HTMLElement | null;
  /** Say something through the picker's live region; `visible` also shows it. */
  announce: (message: string, options?: { visible?: boolean }) => void;
}

const TAG = 'eureka-browser';
const START_TIMEOUT_MS = 15000;

/* Eureka's colours follow the host's theme tokens, so the picker tracks the
 * palette, dark mode and high contrast. Skipped under forced colours, where
 * Eureka's own system-colour mapping has to win (an unlayered rule here
 * would beat it). */
const HOST_CSS = `
/* Tailwind's reset makes every svg a block. Eureka's icons sit in a line of
 * text (a column heading and its sort arrows, a button's label), so as
 * blocks they dropped onto a line of their own. Eureka 3.0.0-alpha.27 says
 * the same in its base layer, but Tailwind's reset is in a later layer and
 * still wins, so this stays until the layers are reordered. */
.pantry-eureka svg.icon { display: inline-block; }
/* Eureka's root lays itself out (3.0.0-alpha.25): given a bounded height, as
 * the dialog gives it here, the wide frame scrolls the file listing inside
 * itself and the narrow frame scrolls the root as a whole.
 * On a wide but short window keep the listing usable: past this the root
 * scrolls instead of squeezing the list to a sliver. */
@container eureka (min-width: 40em) {
  .pantry-eureka > eureka-browser { min-block-size: 24rem; }
  /* compactList: the list layout without its picture column (the narrow
   * frame's list has none already) and with a smaller choose control, which
   * is what set the row's height once the picture was gone. Eureka places
   * cells by named grid areas, so the column goes from the template as well
   * as from view. The control is 1rem in a cell at least 24px square, so its
   * target keeps the spacing WCAG 2.5.8 asks for. */
  .pantry-eureka[data-compact-list] .eureka[data-view="list"] .eureka__table :is(td.eureka__choose, td.eureka__select) { display: flex; align-items: center; justify-content: center; min-block-size: 1.5rem; padding-block: 0; }
  .pantry-eureka[data-compact-list] .eureka[data-view="list"] .eureka__table :is(td.eureka__choose, td.eureka__select) input { inline-size: 1rem; block-size: 1rem; }
  .pantry-eureka[data-compact-list] .eureka[data-view="list"] .eureka__table :is(.eureka__td-media, .eureka__th-media) { display: none; }
  .pantry-eureka[data-compact-list] .eureka[data-view="list"] .eureka__table :is(.eureka__td-filename, .eureka__th-filename) { text-align: start; }
  .pantry-eureka[data-compact-list] .eureka[data-view="list"] .eureka__table > :is(thead, tbody) > tr {
    grid-template-columns: minmax(0, 1fr) var(--eureka-col-dimensions, 6.5rem) var(--eureka-col-size, 6rem) var(--eureka-col-date, 6rem);
    grid-template-areas: "name dimensions file-size edited-on";
  }
  .pantry-eureka[data-compact-list] .eureka[data-view="list"] .eureka__table > tbody > tr {
    grid-template-areas: "name dimensions file-size edited-on" "actions actions actions actions";
  }
  .pantry-eureka[data-compact-list] .eureka[data-view="list"][data-choose="multiple"] .eureka__table > :is(thead, tbody) > tr {
    grid-template-columns: 2rem minmax(0, 1fr) var(--eureka-col-dimensions, 6.5rem) var(--eureka-col-size, 6rem) var(--eureka-col-date, 6rem);
    grid-template-areas: "choose name dimensions file-size edited-on";
  }
  .pantry-eureka[data-compact-list] .eureka[data-view="list"][data-choose="multiple"] .eureka__table > tbody > tr {
    grid-template-areas: "choose name dimensions file-size edited-on" "actions actions actions actions actions";
  }
  .pantry-eureka[data-compact-list] .eureka[data-view="list"][data-choose="single"] .eureka__table > :is(thead, tbody) > tr {
    grid-template-columns: 2.25rem minmax(0, 1fr) var(--eureka-col-dimensions, 6.5rem) var(--eureka-col-size, 6rem) var(--eureka-col-date, 6rem);
    grid-template-areas: "radio name dimensions file-size edited-on";
  }
  .pantry-eureka[data-compact-list] .eureka[data-view="list"][data-choose="single"] .eureka__table > tbody > tr {
    grid-template-areas: "radio name dimensions file-size edited-on" "actions actions actions actions actions";
  }
}
@container eureka (max-width: 39.99em) {
  /* The narrow list shows no picture, but the choose control kept the
   * picture's line to itself, above a centred name: two lines a row, the
   * first nearly empty. Put the control and the name on one line. The
   * control keeps Eureka's 44px touch height. */
  .pantry-eureka .eureka[data-view="list"]:is([data-choose="single"], [data-choose="multiple"]) .eureka__table > tbody > tr { grid-template-columns: 2.25rem minmax(0, 1fr); align-items: center; }
  .pantry-eureka .eureka[data-view="list"][data-choose="single"] .eureka__table > tbody > tr { grid-template-areas: "radio name" "actions actions"; }
  .pantry-eureka .eureka[data-view="list"][data-choose="multiple"] .eureka__table > tbody > tr { grid-template-areas: "choose name" "actions actions"; }
  .pantry-eureka .eureka[data-view="list"] .eureka__table :is(td.eureka__choose, td.eureka__select) { display: flex; align-items: center; justify-content: center; padding: 0; }
  .pantry-eureka .eureka[data-view="list"]:is([data-choose="single"], [data-choose="multiple"]) .eureka__table .eureka__td-filename { text-align: start; }
}
@media (forced-colors: none) {
  .pantry-eureka {
    --active: var(--color-accent);
    /* Eureka writes white text on this colour (a hovered button, the primary
     * button) and has no token for that text. The dark palettes' accent is
     * pale, so mapped as it is the label was white on near-white. Mixed 40%
     * with black, white reads at 5.7:1 or better whatever the accent is
     * (the worst case is a white accent, which gives #666). */
    --active-darker: color-mix(in srgb, var(--color-accent-hover) 40%, black);
    --bg-color: var(--color-bg-body);
    --color: var(--color-text-primary);
    --light-bg: var(--color-bg-card);
    --link-color: var(--color-accent);
    --border-color: var(--color-border-card);
    --border-shadow-color: var(--color-border-card);
    --panel-border-color: var(--color-border-card);
    --border-color-dangerous: var(--color-danger);
    --dangerous: var(--color-danger);
    --button-bg: var(--color-bg-card);
    --button-color: var(--color-text-primary);
    --subtle: var(--color-text-secondary);
    --very-subtle: var(--color-border-card);
    --notification-background: var(--color-accent-subtle);
    --notification-color: var(--color-text-primary);
    --notification-focus-color: var(--color-ring-focus);
  }
}
`;

const withSlash = (s: string) => (s.endsWith('/') ? s : `${s}/`);

/** The entry as the host gets it, or null when its address is unusable. */
function toPicked(entry: FileEntry, api: string): PickedMedia | null {
  let url: string;
  try {
    // The reference server answers with root-relative URLs; resolve them
    // against the server, not against this page.
    url = new URL(entry.absoluteURL, api).href;
  } catch {
    return null;
  }
  return { url, filename: entry.filename, fileSize: entry.fileSize, dimensions: entry.dimensions, alt: entry.alt, entry };
}

const isSpace = (event: KeyboardEvent) => event.code === 'Space' || event.key === ' ';

let starting: Promise<string> | null = null;

/** Where the current version's files are. The copy script puts them in a
 *  folder named for the Eureka version and names that folder in
 *  version.json, which is asked for fresh every time (`no-cache`, and the
 *  service worker goes to the network for it first). Every other address
 *  then has the version in it, so a copy the browser kept from before an
 *  upgrade is never the one that loads. Without version.json (files copied
 *  by hand, or by an older script) they are taken to sit in `assetsBase`. */
function versionedBase(assetsBase: string): Promise<string> {
  return fetch(`${assetsBase}version.json`, { cache: 'no-cache' })
    .then((res) => (res.ok ? res.json() : null))
    .then((found) => {
      const version = found && found.version;
      return typeof version === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)
        ? `${assetsBase}${version}/`
        : assetsBase;
    })
    .catch(() => assetsBase);
}

/** Load the stylesheet and the element once per page. Resolves with the
 *  base address the element's own files (sprite, catalogs) are under. */
function loadEureka(assetsBase: string): Promise<string> {
  if (starting) return starting;
  starting = versionedBase(assetsBase).then((root) => {
    if (customElements.get(TAG)) return root;
    return startEureka(root);
  });
  return starting;
}

function startEureka(root: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const fail = (message: string) => {
      starting = null;
      reject(new Error(message));
    };
    const cssHref = `${root}css/eureka.css`;
    if (!document.querySelector(`link[data-eureka-css]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = cssHref;
      link.setAttribute('data-eureka-css', '');
      document.head.appendChild(link);
    }
    const script = document.createElement('script');
    script.type = 'module';
    script.src = `${root}js/eureka-browser.js`;
    script.setAttribute('data-eureka-js', '');
    script.onerror = () => {
      script.remove();
      fail('The media browser files are missing from this site.');
    };
    // A browser too old for the bundle fails to parse it without an error
    // event on the script, so give up after a while instead of spinning.
    const timer = window.setTimeout(() => {
      script.remove();
      fail('The media browser did not start in this browser.');
    }, START_TIMEOUT_MS);
    customElements.whenDefined(TAG).then(() => {
      window.clearTimeout(timer);
      resolve(root);
    });
    document.head.appendChild(script);
  });
}

type Phase = 'idle' | 'loading' | 'ready' | 'error';

export default function MediaSourcePicker({
  open,
  onClose,
  apiUrl,
  assetsBase = '/eureka/',
  title = 'Choose from media source',
  mode,
  path,
  sort,
  treeOpen = false,
  storagePrefix = 'pantryhost-eureka__',
  rememberLocation = true,
  compactList = false,
  cards,
  actions,
  preview,
  onChoose,
}: Props) {
  const base = withSlash(assetsBase);
  const api = withSlash(apiUrl);
  const [phase, setPhase] = useState<Phase>('idle');
  // Where the loaded version's files are; known once loadEureka has asked.
  // The element reads its `assets` when it starts, so it is not rendered
  // before this is set.
  const [assetsRoot, setAssetsRoot] = useState('');
  const [message, setMessage] = useState('');
  // What a host action says. Heard, not shown; `turn` makes a repeat of the
  // same words a change, so it is announced again.
  const [spoken, setSpoken] = useState({ text: '', turn: 0 });
  const hostRef = useRef<HTMLElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const hasPreview = !!preview;
  const [previewing, setPreviewing] = useState<{ entry: FileEntry; view: MediaPreview } | null>(null);
  // While the preview is up the browser behind it is inert: out of the tab
  // order and hidden from assistive tech. Radix hides what is outside a
  // dialog with aria-hidden but skips anything holding a live region, and
  // Eureka has several, so on its own it left the whole browser exposed.
  // Set by hand, not from state: it has to be off before focus returns.
  const setBrowserInert = (inert: boolean) => frameRef.current?.toggleAttribute('inert', inert);
  const closePreview = () => {
    setBrowserInert(false);
    setPreviewing(null);
  };
  // Outlives the preview: focus goes back to this row once it has closed.
  const previewPath = useRef<string | null>(null);
  // Eureka may have redrawn the row meanwhile, so look it up when asked.
  const previewReturn = useMemo<RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        const el = hostRef.current;
        const path = previewPath.current;
        if (!el || path === null) return null;
        return (
          Array.from(el.querySelectorAll<HTMLElement>('tr[data-path]')).find((row) => row.dataset.path === path) ?? null
        );
      },
    }),
    [],
  );
  const cardsKey = cards ? JSON.stringify(cards) : '';
  // The element is created once per opening; keep the latest callbacks
  // without re-binding its listeners.
  const chooseRef = useRef(onChoose);
  const closeRef = useRef(onClose);
  chooseRef.current = onChoose;
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) {
      setPhase('idle');
      setMessage('');
      setSpoken({ text: '', turn: 0 });
      closePreview();
      return;
    }
    let cancelled = false;
    setPhase('loading');
    setMessage('Loading the media browser…');
    loadEureka(base).then(
      (root) => {
        if (cancelled) return;
        setAssetsRoot(root);
        setPhase('ready');
        setMessage('');
      },
      (err: Error) => {
        if (cancelled) return;
        setPhase('error');
        setMessage(err.message);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, base]);

  useEffect(() => {
    const el = hostRef.current;
    if (!open || !el) return;
    const onChosen = (event: Event) => {
      const items = (event as CustomEvent<{ items?: FileEntry[] }>).detail?.items ?? [];
      const entry = items[0];
      if (!entry) return;
      const picked = toPicked(entry, api);
      if (!picked) {
        setMessage(`${entry.filename} has no usable address.`);
        return;
      }
      chooseRef.current(picked);
    };
    const onClosed = () => closeRef.current();
    // Eureka shows and announces the error itself; this line adds what only
    // the host knows, where the media source is and where to change that.
    const onFailed = () => {
      let where = api;
      try { where = new URL(api).host; } catch { /* keep the raw address */ }
      setMessage(
        `If the listing stays empty, check that the media source at ${where} is running and allows requests from this site. Its address is on the Settings page.`,
      );
    };
    el.addEventListener('eureka-choose', onChosen);
    el.addEventListener('eureka-close', onClosed);
    el.addEventListener('eureka-error', onFailed);
    return () => {
      el.removeEventListener('eureka-choose', onChosen);
      el.removeEventListener('eureka-close', onClosed);
      el.removeEventListener('eureka-error', onFailed);
    };
  }, [open, api, phase]);

  // Cards and actions are properties of the element, not attributes: an
  // action carries a function. Set once Eureka's script has defined the
  // element, so the values reach its setters. A Eureka without them keeps
  // the picture and gets no actions.
  useEffect(() => {
    const el = hostRef.current as (HTMLElement & {
      cards?: Record<string, string>;
      actions?: MediaHostAction[];
      cardFor?: (path: string) => HTMLElement | null;
    }) | null;
    if (!open || !el || phase !== 'ready') return;
    let cancelled = false;
    customElements.whenDefined(TAG).then(() => {
      if (cancelled) return;
      const supportsCards = typeof el.cardFor === 'function';
      if (cardsKey && supportsCards) el.cards = JSON.parse(cardsKey) as Record<string, string>;
      const build = actionsRef.current;
      if (!build) return;
      el.actions = build({
        cards: supportsCards,
        cardFor: (path) => (supportsCards ? el.cardFor!(path) : null),
        announce: (text, options) => {
          // A line that is only heard also clears the last shown one, so a
          // hint does not outlive what it was about.
          setMessage(options?.visible ? text : '');
          setSpoken((last) => ({ text, turn: last.turn + 1 }));
        },
      });
    });
    return () => {
      cancelled = true;
    };
  }, [open, phase, cardsKey]);

  // Quick preview. Eureka's Expand is a plain link to the file in a new tab,
  // with Alt+Space as its shortcut, and has no hook of its own yet. So the
  // picker catches it on the way down to Eureka: the Expand link wherever it
  // is drawn (row toolbar, tile menu, details panel), Alt+Space, and plain
  // Space on the focused row, as in a file manager's quick look. A click with
  // a modifier key still opens the file in a tab. An entry the host has no
  // preview for is left to Eureka.
  useEffect(() => {
    const root = rootRef.current;
    const el = hostRef.current as (HTMLElement & { state?: { listing?: { entries?: unknown[] } } }) | null;
    if (!open || !root || !el || phase !== 'ready' || !hasPreview) return;
    const files = () =>
      ((el.state?.listing?.entries ?? []) as FileEntry[]).filter((entry) => typeof entry.filename === 'string');
    const entryAt = (path: string | undefined) =>
      path === undefined ? undefined : files().find((entry) => entry.path === path);
    const entryForLink = (link: HTMLAnchorElement) => {
      const row = link.closest<HTMLElement>('tr[data-path]');
      if (row) return entryAt(row.dataset.path);
      return files().find((entry) => toPicked(entry, api)?.url === link.href);
    };
    const show = (entry: FileEntry | undefined) => {
      const view = entry ? previewRef.current?.(entry) : null;
      if (!entry || !view) return false;
      previewPath.current = entry.path;
      setBrowserInert(true);
      setPreviewing({ entry, view });
      return true;
    };
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[data-action="expand"]');
      // Only the link's own navigation is cancelled: the click still reaches
      // Eureka, which closes the tile menu it came from.
      if (link && show(entryForLink(link))) event.preventDefault();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isSpace(event) || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return;
      const target = event.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;
      const link = target.closest<HTMLAnchorElement>('a[data-action="expand"]');
      const row = !link && target.matches('tr[data-path]') ? target : null;
      const entry = link ? entryForLink(link) : row ? entryAt(row.dataset.path) : undefined;
      if (!show(entry)) return;
      // Eureka would select the row on Space and open a tab on Alt+Space.
      event.preventDefault();
      event.stopPropagation();
    };
    root.addEventListener('click', onClick, true);
    root.addEventListener('keydown', onKeyDown, true);
    return () => {
      root.removeEventListener('click', onClick, true);
      root.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, phase, api, hasPreview]);

  const choosePreviewed = () => {
    const picked = previewing ? toPicked(previewing.entry, api) : null;
    closePreview();
    if (picked) chooseRef.current(picked);
  };

  // Escape belongs to Eureka first. Radix hears the key before anything
  // inside the dialog and closes on it unless the event is default-prevented,
  // so one press would close the whole picker from inside Eureka's keyboard
  // shortcuts dialog. Eureka's `dismiss()` (3.0.0-alpha.25) closes its own
  // innermost layer (a dialog, the row menu, filter text being typed, checked
  // items) and says whether there was one; only then is the picker kept open.
  const keepOpenOnEscape = (event: KeyboardEvent) => {
    const el = hostRef.current as (HTMLElement & { dismiss?: () => boolean }) | null;
    if (el && typeof el.dismiss === 'function' && el.dismiss()) event.preventDefault();
  };

  return (
    <Modal open={open} onClose={onClose} title={title} fullScreen onEscapeKeyDown={keepOpenOnEscape}>
      {/* Full screen: a file listing needs the room, on a phone most of all. */}
      <div ref={frameRef} className="flex flex-col flex-1 min-h-0" data-requires-js>
        <style>{HOST_CSS}</style>
        <div className="flex items-center justify-between gap-4 px-4 py-3 border-b border-[var(--color-border-card)]">
          {/* The Modal already renders the title as the dialog's heading for
              assistive tech; this is its visible copy. */}
          <p className="text-lg font-semibold" aria-hidden="true">{title}</p>
          <button type="button" onClick={onClose} className="btn-secondary text-sm">
            Close
          </button>
        </div>
        {/* Mounted empty, filled afterwards, so the text is announced. The
            role stays put: a region that changes role as its text arrives
            is not reliably announced. */}
        <p
          role="status"
          className={message ? 'px-4 py-2 text-sm text-[var(--color-text-secondary)]' : 'sr-only'}
        >
          {message}
        </p>
        <p role="status" className="sr-only">
          {spoken.text}
          {spoken.turn % 2 ? '\u00a0' : ''}
        </p>
        <div
          ref={rootRef}
          className="eureka-root pantry-eureka flex-1 min-h-0 overflow-auto"
          data-compact-list={compactList ? '' : undefined}
        >
          {phase !== 'error' &&
            assetsRoot &&
            createElement(
              TAG,
              {
              ref: hostRef,
              api,
              assets: assetsRoot,
              'storage-prefix': storagePrefix,
              ...(mode ? { mode } : {}),
              ...(path ? { path } : {}),
              ...(treeOpen ? { 'tree-open': '' } : {}),
              ...(rememberLocation ? {} : { 'no-remember-location': '' }),
              'no-choose-multiple': '',
              'no-uploads': '',
              'no-dnd': '',
              'no-rename': '',
              'no-delete': '',
              'no-move': '',
              'no-crop': '',
              'no-download': '',
              'no-fullscreen': '',
              'no-welcome': '',
              },
              // Options with no attribute go in Eureka's JSON config child.
              sort
                ? createElement('script', {
                    type: 'application/json',
                    'data-eureka-config': '',
                    dangerouslySetInnerHTML: { __html: JSON.stringify({ sort }).replace(/</g, '\\u003c') },
                  })
                : null,
            )}
        </div>
      </div>
      {/* The quick preview: a second dialog over the browser. Radix stacks
          them, so Escape and a click on the dimmed backdrop close only this
          one, and the browser behind is inert and hidden from assistive tech
          meanwhile. */}
      <Modal
        open={!!previewing}
        onClose={closePreview}
        title={previewing?.view.title ?? ''}
        wide
        dismissOnBackdrop
        returnFocusTo={previewReturn}
      >
        {previewing && (
          <>
            {/* The buttons sit the same distance from the panel's edge as from
                its top and bottom; a wider gap at the side read as a stray margin. */}
            <div className="flex items-center justify-between gap-4 pl-4 pr-2 py-2 border-b border-[var(--color-border-card)]">
              <p className="text-lg font-semibold" aria-hidden="true">{previewing.view.title}</p>
              <button type="button" onClick={closePreview} className="btn-secondary text-sm">
                Close
              </button>
            </div>
            {/* A tab stop of its own, so the keyboard can scroll it. */}
            <div
              className="flex-1 min-h-0 overflow-auto"
              tabIndex={0}
              role="group"
              aria-label={`${previewing.view.title}, preview`}
            >
              {previewing.view.body}
            </div>
            <div className="flex justify-end gap-3 pl-4 pr-2 py-2 border-t border-[var(--color-border-card)]">
              <button type="button" onClick={choosePreviewed} className="btn-primary text-sm">
                {previewing.view.chooseLabel ?? 'Choose'}
              </button>
            </div>
          </>
        )}
      </Modal>
    </Modal>
  );
}
