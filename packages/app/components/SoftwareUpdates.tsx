import { useEffect, useRef, useState } from 'react';
import RelativeTime from '@pantry-host/shared/components/RelativeTime';

/** `GET /api/update/status` (packages/server/src/update.rs). */
interface UpdateStatus {
  supported: boolean;
  canChange: boolean;
  version: string;
  auto: boolean;
  state: 'idle' | 'checking' | 'up_to_date' | 'available' | 'downloading' | 'installing' | 'failed';
  /** The version being offered or installed. */
  next?: string;
  /** Why it failed. */
  message?: string;
  last: { outcome: 'installed' | 'refused' | 'rolled_back'; version: string | null; message: string; at: number } | null;
}

const BUSY: UpdateStatus['state'][] = ['checking', 'downloading', 'installing'];

async function call(path: string, body?: unknown): Promise<UpdateStatus> {
  const res = await fetch(`/api/update/${path}`, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as UpdateStatus & { error?: string };
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

function installingText(version?: string): string {
  return `Installing ${version}. Pantry Host will be away for a moment. Keep it plugged in.`;
}

function describe(s: UpdateStatus): string {
  switch (s.state) {
    case 'checking': return 'Looking for a new version…';
    case 'up_to_date': return 'You have the latest version.';
    case 'available': return `Pantry Host ${s.next} is available.`;
    case 'downloading': return `Downloading ${s.next}. On a small Pi this can take a few minutes.`;
    case 'installing': return installingText(s.next);
    case 'failed': return s.message ?? 'That didn’t work.';
    default: return '';
  }
}

/**
 * Settings → Software updates, on devices that can replace their own server:
 * the Pi image. Everywhere else the endpoint is missing or says
 * `supported: false`, and this renders nothing.
 */
export default function SoftwareUpdates() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [said, setSaid] = useState('');
  const [reload, setReload] = useState(false);
  /** The version this page was loaded from, to notice when it changes. */
  const loadedFrom = useRef('');
  /** An install is out of our hands until root reports how it went. */
  const [waiting, setWaiting] = useState(false);
  /** When the report we already had was written, to recognise the new one. */
  const reportBefore = useRef(0);
  const idlePolls = useRef(0);
  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;

  function wait(from: UpdateStatus) {
    reportBefore.current = from.last?.at ?? 0;
    idlePolls.current = 0;
    setWaiting(true);
  }

  function show(next: UpdateStatus) {
    setStatus(next);
    if (next.version !== loadedFrom.current) {
      setWaiting(false);
      setReload(true);
      setSaid(`Updated to ${next.version}.`);
    } else if (next.state === 'downloading' || next.state === 'installing') {
      wait(next);
      setSaid(describe(next));
    } else if (waitingRef.current && next.state === 'idle') {
      // Back on the old version: turned down, or put back. The server answers
      // a moment before the report is written, so give it up to a minute.
      const reported = !!next.last && next.last.at !== reportBefore.current;
      if (!reported && ++idlePolls.current < 20) return;
      setWaiting(false);
      setSaid(reported ? next.last!.message : 'The update didn’t finish.');
    } else if (waitingRef.current && next.state === 'checking') {
      // The server looks once more before it installs. Keep what press() said:
      // it may be gone by the next poll.
    } else {
      if (!BUSY.includes(next.state)) setWaiting(false);
      setSaid(describe(next));
    }
  }

  useEffect(() => {
    call('status')
      .then((s) => {
        loadedFrom.current = s.version;
        setStatus(s);
        if (BUSY.includes(s.state)) show(s);
      })
      .catch(() => { /* not a device that updates itself */ });
  }, []);

  const busy = !!status && !reload && (waiting || BUSY.includes(status.state));
  useEffect(() => {
    if (!busy) return;
    // The server stops partway through, so an unanswered poll is expected.
    const timer = setInterval(() => { call('status').then(show).catch(() => {}); }, 3000);
    return () => clearInterval(timer);
  }, [busy]);

  if (!status?.supported || !status.canChange) return null;

  const offered = status.state === 'available' ? status.next : undefined;

  function press() {
    if (busy) return;
    if (reload) { window.location.reload(); return; }
    // From the press on: "installing" can come and go between two polls.
    if (offered) { wait(status!); setSaid(installingText(offered)); }
    call(offered ? 'install' : 'check', {}).then(show).catch((e: Error) => { setWaiting(false); setSaid(e.message); });
  }

  function setAuto(on: boolean) {
    const before = status!;
    setStatus({ ...before, auto: on });
    call('auto', { on })
      .then((s) => { setStatus(s); setSaid(on ? 'Automatic updates are on.' : 'Automatic updates are off.'); })
      .catch((e: Error) => { setStatus(before); setSaid(e.message); });
  }

  return (
    <section aria-labelledby="updates-heading" data-requires-js className="max-w-2xl mx-auto px-4 pt-10">
      <h2 id="updates-heading" className="text-xl font-bold mb-1">Software updates</h2>
      <p className="text-sm text-[var(--color-text-secondary)] mb-4">
        This is Pantry Host {status.version}.
        {status.last && !waiting && !reload && (
          <> Last update <RelativeTime iso={new Date(status.last.at * 1000).toISOString()} />: {status.last.message}</>
        )}
      </p>
      <label className="flex items-center gap-2 cursor-pointer text-sm">
        <input
          type="checkbox"
          checked={status.auto}
          onChange={(e) => setAuto(e.target.checked)}
          aria-describedby="updates-auto-note"
          className="w-4 h-4 accent-[var(--color-accent)]"
        />
        Install updates automatically
      </label>
      <p id="updates-auto-note" className="text-xs text-[var(--color-text-secondary)] mt-1 mb-4 legible pretty">
        Once a day this device looks on GitHub for a new version. If one doesn’t start, the old one is put back.
      </p>
      {/* One button that changes its job, so focus has nowhere to get lost. */}
      <button type="button" onClick={press} aria-disabled={busy} aria-busy={busy} className={offered || reload ? 'btn-primary' : 'btn-secondary'}>
        {reload ? 'Reload this page' : busy ? 'Working…' : offered ? `Install ${offered}` : 'Check for updates'}
      </button>
      <p role="status" className="text-sm mt-3 min-h-5">{said}</p>
    </section>
  );
}
