/**
 * Search box for the Bluesky feed pages. Typing filters the cards already
 * loaded (the page does that with `value`); submitting searches every shared
 * record on the feed server. Only a submit sends the text anywhere, and the
 * hint under the box says so.
 */
import { useRef } from 'react';
import type { FeedSearch } from '../search/feed-search';

interface FeedSearchFormProps {
  /** Id of the input; the hint and suggestions derive theirs from it. */
  id: string;
  /** What is searched, singular and plural. */
  noun: { one: string; many: string };
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  feedSearch: Pick<FeedSearch<unknown>, 'status' | 'total' | 'isShowing' | 'search'>;
  suggestions?: string[];
}

export default function FeedSearchForm({
  id, noun, placeholder, value, onChange, feedSearch, suggestions,
}: FeedSearchFormProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { status, total } = feedSearch;
  const showing = feedSearch.isShowing(value);
  const query = value.trim();

  let message = '';
  if (status === 'searching') message = 'Searching…';
  else if (status === 'error') message = `Search isn’t available right now. Typing still filters the ${noun.many} loaded below.`;
  else if (showing) {
    message = total === 0
      ? `No shared ${noun.many} match “${query}”.`
      : total === 1
        ? `1 shared ${noun.one} matches “${query}”.`
        : `${total} shared ${noun.many} match “${query}”, best match first.`;
  }

  return (
    <form
      role="search"
      data-requires-js
      className="mb-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (query) feedSearch.search(value);
        else inputRef.current?.focus();
      }}
    >
      <label htmlFor={id} className="text-xs font-bold uppercase tracking-wider text-[var(--color-text-secondary)] mb-1 block">Search</label>
      <div className="flex flex-wrap gap-2">
        <input
          ref={inputRef}
          id={id}
          type="search"
          enterKeyHint="search"
          list={suggestions ? `${id}-suggestions` : undefined}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-describedby={`${id}-hint`}
          className="field-input flex-1 min-w-48"
        />
        <button type="submit" aria-busy={status === 'searching'} aria-describedby={`${id}-hint`} className="btn-primary">
          Search Bluesky
        </button>
      </div>
      {suggestions && (
        <datalist id={`${id}-suggestions`}>
          {suggestions.map((s) => <option key={s} value={s} />)}
        </datalist>
      )}
      <p id={`${id}-hint`} className="text-xs text-[var(--color-text-secondary)] mt-2">
        Typing filters the {noun.many} loaded below. Search Bluesky looks through every shared {noun.one}
        {noun.one === 'recipe' ? ', ingredients included,' : ''} by sending your search to feed.pantryhost.app.
      </p>
      <div className="flex flex-wrap items-center gap-x-3 text-sm">
        {/* Mounted empty, so screen readers announce the text when it arrives. */}
        <p role="status" className={message ? 'mt-3' : ''}>{message}</p>
        {showing && status === 'idle' && (
          <button
            type="button"
            onClick={() => { onChange(''); inputRef.current?.focus(); }}
            className="mt-3 underline hover:no-underline cursor-pointer"
          >
            Back to the feed
          </button>
        )}
      </div>
    </form>
  );
}
