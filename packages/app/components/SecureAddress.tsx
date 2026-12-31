import { useEffect, useRef, useState } from 'react';

/** `GET /api/tailscale/status` (packages/server/src/tailscale.rs). */
type TailscaleStatus = { canChange: boolean } & (
  | { state: 'unavailable' | 'not_connected' | 'awaiting_auth' }
  | { state: 'connected_no_serve'; previous_url?: string; replaces_other: boolean }
  | { state: 'configured'; url: string }
);

async function call(path: string, init?: RequestInit): Promise<TailscaleStatus> {
  const res = await fetch(`/api/tailscale/${path}`, init);
  const json = (await res.json()) as TailscaleStatus & { error?: string };
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

/**
 * Settings → Secure address, on devices linked to Tailscale whose server can
 * turn HTTPS on: anything the Rust server serves directly, like the Pi image.
 * Everywhere else the endpoint is missing, and this renders nothing.
 *
 * Setup turns HTTPS on the first time. This is for afterwards: renaming the
 * device in Tailscale kills the address it had.
 */
export default function SecureAddress() {
  const [status, setStatus] = useState<TailscaleStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const link = useRef<HTMLAnchorElement>(null);
  const focusLink = useRef(false);

  useEffect(() => {
    call('status').then(setStatus).catch(() => { /* not served by the Rust server */ });
  }, []);

  // The button goes away once it has worked. Don't let focus go with it.
  useEffect(() => {
    if (!focusLink.current) return;
    focusLink.current = false;
    link.current?.focus();
  }, [status]);

  if (!status?.canChange) return null;
  if (status.state !== 'connected_no_serve' && status.state !== 'configured') return null;

  function enable() {
    if (busy) return;
    setBusy(true);
    setSaid('Turning on secure access…');
    call('enable-serve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      .then((next) => {
        const worked = next.state === 'configured';
        focusLink.current = worked && document.activeElement === button.current;
        setStatus(next);
        setSaid(worked ? 'Secure access is on.' : 'That didn’t work. Try again in a moment.');
      })
      .catch((e: Error) => setSaid(e.message))
      .finally(() => setBusy(false));
  }

  return (
    <section aria-labelledby="secure-address-heading" data-requires-js className="max-w-2xl mx-auto px-4 pt-10">
      <h2 id="secure-address-heading" className="text-xl font-bold mb-1">Secure address</h2>
      {status.state === 'configured' ? (
        <p className="text-sm text-[var(--color-text-secondary)] legible pretty">
          Open Pantry Host from your other Tailscale devices at{' '}
          <a ref={link} href={`${status.url}/#stage`} className="underline break-all">{status.url}</a>.
        </p>
      ) : (
        <>
          <p id="secure-address-note" className="text-sm text-[var(--color-text-secondary)] mb-4 legible pretty">
            {status.previous_url ? (
              <>
                This device has a new name in Tailscale, so its old address,{' '}
                <span className="break-all">{status.previous_url}</span>, no longer works. Turn secure access
                on again to get an address for the new name.
              </>
            ) : (
              'Turn on secure access to open Pantry Host over HTTPS from your other Tailscale devices. Scanning barcodes with a phone’s camera needs it.'
            )}
            {status.replaces_other && (
              <> Something else on this device uses its secure address now. Pantry Host will replace it.</>
            )}
          </p>
          <button
            ref={button}
            type="button"
            onClick={enable}
            aria-disabled={busy}
            aria-busy={busy}
            aria-describedby="secure-address-note"
            className="btn-primary"
          >
            {busy ? 'Working…' : 'Enable secure access'}
          </button>
        </>
      )}
      <p role="status" className="text-sm mt-3 min-h-5">{said}</p>
    </section>
  );
}
