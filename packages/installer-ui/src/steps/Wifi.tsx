import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import WizardShell from '@/components/WizardShell';
import { api, type WifiNetwork, type WifiState } from '@/lib/api';

const POLL_INTERVAL_MS = 2000;

export default function Wifi() {
  const navigate = useNavigate();
  const [state, setState] = useState<WifiState | null>(null);
  const [networks, setNetworks] = useState<WifiNetwork[]>([]);
  const [selected, setSelected] = useState('');
  const [manual, setManual] = useState('');
  const [psk, setPsk] = useState('');
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Read out by the status region below. Set only by something the user did
  // (a scan, a connect), so landing on the step announces nothing.
  const [announcement, setAnnouncement] = useState('');
  // After setup this page is still served, as the place to change networks, so
  // it offers a way out instead of the rest of the wizard.
  const [setupDone, setSetupDone] = useState(false);

  useEffect(() => {
    api
      .getSetupStatus()
      .then((s) => setSetupDone(s.complete))
      .catch(() => {
        // Unknown: keep the wizard's own buttons.
      });
  }, []);

  // Initial fetch, then keep polling only while a connect is mid-flight.
  // Changing networks over the same WiFi link can drop this very page, so the
  // terminal transition may not always arrive — the poll is best-effort.
  useEffect(() => {
    let cancelled = false;
    async function poll() {
      try {
        const s = await api.getWifiStatus();
        if (cancelled) return;
        setState(s);
        if (s.state === 'connecting') setTimeout(poll, POLL_INTERVAL_MS);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : 'Failed to read WiFi status');
      }
    }
    poll();
    return () => {
      cancelled = true;
    };
  }, []);

  // Re-arm polling after a connect kick (the mount effect's loop has already
  // settled by then), so the connecting → connected/failed transition is seen.
  function pollOnce() {
    api
      .getWifiStatus()
      .then((s) => {
        setState(s);
        setAnnouncement(describe(s));
        if (s.state === 'connecting') setTimeout(pollOnce, POLL_INTERVAL_MS);
      })
      .catch(() => {
        // Transient (often the link dropping mid-switch) — a later interaction retries.
      });
  }

  async function scan() {
    setScanning(true);
    setError(null);
    try {
      const res = await api.scanWifi();
      setNetworks(res.networks);
      setAnnouncement(
        res.networks.length === 1 ? '1 network found.' : `${res.networks.length} networks found.`,
      );
      // Keep the dropdown selection valid: if the prior pick vanished (or none
      // was chosen yet), default to the strongest network.
      setSelected((cur) =>
        cur && res.networks.some((n) => n.ssid === cur) ? cur : (res.networks[0]?.ssid ?? ''),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Scan failed');
    } finally {
      setScanning(false);
    }
  }

  async function connect(e: React.FormEvent) {
    e.preventDefault();
    const ssid = (manual.trim() || selected).trim();
    if (!ssid) {
      setError('Pick a network or type its name.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const s = await api.connectWifi(ssid, psk);
      setState(s);
      setAnnouncement(describe(s));
      setPsk('');
      pollOnce();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start WiFi connect');
    } finally {
      setBusy(false);
    }
  }

  const back = { label: 'Back', onClick: () => navigate('/') };
  const next = { label: 'Continue', onClick: () => navigate('/tailscale') };
  const done = {
    label: 'Done',
    onClick: () => {
      window.location.href = '/';
    },
  };

  if (!state) {
    return (
      <WizardShell
        stepIndex={2}
        totalSteps={5}
        title="WiFi"
        back={back}
        primary={{ label: 'Continue', onClick: next.onClick, disabled: true }}
      >
        <p className="text-[var(--color-text-secondary)]">Checking…</p>
      </WizardShell>
    );
  }

  return (
    <WizardShell
      stepIndex={2}
      totalSteps={5}
      title="WiFi"
      back={setupDone ? undefined : back}
      skip={setupDone ? undefined : { label: 'Skip for now', onClick: next.onClick }}
      primary={
        setupDone
          ? done
          : { label: busy ? 'Working…' : 'Continue', onClick: next.onClick, disabled: busy }
      }
    >
      <p className="text-lg text-[var(--color-text-secondary)] mb-6">
        You're already online — that's how this page loaded. You can confirm which network your
        pantry is on here, or switch it to a different one.
      </p>

      {state.state === 'unavailable' && (
        <Panel tone="info">
          <h2 className="font-semibold text-[var(--color-text-primary)] mb-1">
            WiFi is managed outside the app on this device.
          </h2>
          <p className="text-sm text-[var(--color-text-secondary)]">
            This image has its WiFi baked in (or NetworkManager isn't running), so there's nothing
            to change here. {state.reason}
          </p>
        </Panel>
      )}

      {state.state === 'connecting' && (
        <Panel tone="info">
          <h2 className="font-semibold text-[var(--color-text-primary)] mb-1">
            Connecting to <span className="font-mono text-sm">{state.ssid}</span>…
          </h2>
          <p className="text-sm text-[var(--color-text-secondary)]">
            Switching networks can briefly drop this page. If it stops responding, reconnect to your
            pantry and reload — it'll be on the new network.
          </p>
        </Panel>
      )}

      {state.state === 'connected' && (
        <Panel tone="success">
          <h2 className="font-semibold text-[var(--color-text-primary)] mb-1">
            Connected to <span className="font-mono text-sm">{state.ssid}</span>
          </h2>
          <p className="text-sm text-[var(--color-text-secondary)]">
            Connectivity: {state.connectivity}
            {typeof state.signal === 'number' ? ` · signal ${state.signal}%` : ''}
          </p>
        </Panel>
      )}

      {state.state === 'failed' && (
        <Panel>
          <h2 className="font-semibold text-[var(--color-text-primary)] mb-1">
            Couldn't join{state.ssid ? ' ' : ''}
            {state.ssid && <span className="font-mono text-sm">{state.ssid}</span>}
          </h2>
          <p className="text-sm text-[var(--color-text-secondary)]">{state.reason}</p>
          <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
            Double-check the password and try again below.
          </p>
        </Panel>
      )}

      {state.state !== 'unavailable' && (
        <Panel>
          <div className="flex items-center justify-between gap-3 mb-3">
            <h2 className="font-semibold text-[var(--color-text-primary)]">
              {state.state === 'connected' ? 'Switch to a different network' : 'Choose a network'}
            </h2>
            <button type="button" className="btn-secondary" onClick={scan} disabled={scanning}>
              {scanning ? 'Scanning…' : 'Scan'}
            </button>
          </div>
          <form onSubmit={connect} className="flex flex-col gap-3">
            <label className="sr-only" htmlFor="wifi-network">
              Network
            </label>
            <select
              id="wifi-network"
              value={selected}
              onChange={(e) => setSelected(e.target.value)}
              disabled={busy || networks.length === 0}
              className="rounded border border-[var(--color-border-card)] bg-[var(--color-bg-body)] px-3 py-2 text-[var(--color-text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)]"
            >
              {networks.length === 0 ? (
                <option value="">Tap Scan to list networks…</option>
              ) : (
                networks.map((n) => (
                  <option key={n.ssid} value={n.ssid}>
                    {n.ssid} ({n.signal}%){n.security === 'open' ? '' : ' 🔒'}
                  </option>
                ))
              )}
            </select>
            <label className="sr-only" htmlFor="wifi-manual">
              Network name
            </label>
            <input
              id="wifi-manual"
              type="text"
              value={manual}
              onChange={(e) => setManual(e.target.value)}
              placeholder="…or type a network name (hidden / not listed)"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              disabled={busy}
              className="rounded border border-[var(--color-border-card)] bg-[var(--color-bg-body)] px-3 py-2 text-[var(--color-text-primary)] placeholder:text-[var(--color-text-secondary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)]"
            />
            <label className="sr-only" htmlFor="wifi-psk">
              Password
            </label>
            <input
              id="wifi-psk"
              type="password"
              value={psk}
              onChange={(e) => setPsk(e.target.value)}
              placeholder="Password (leave blank for an open network)"
              // Browsers ignore "off" here and may offer to make up a new password.
              autoComplete="current-password"
              disabled={busy}
              className="rounded border border-[var(--color-border-card)] bg-[var(--color-bg-body)] px-3 py-2 text-[var(--color-text-primary)] placeholder:text-[var(--color-text-secondary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)]"
            />
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? 'Connecting…' : 'Connect'}
            </button>
          </form>
          <p className="mt-3 text-xs text-[var(--color-text-secondary)]">
            Pick the network your phones and computers use. On a guest network, they usually can't
            open your pantry.
          </p>
          <p className="mt-2 text-xs text-[var(--color-text-secondary)]">
            Switching networks may disconnect this page. After it connects, reach your pantry at{' '}
            <span className="font-mono">http://pantry.local</span>.
          </p>
        </Panel>
      )}

      {/* Both live regions stay mounted: one that appears already holding its
          text is not reliably announced. */}
      <p role="alert" className="mt-4 text-sm text-[var(--color-danger,#dc2626)]">
        {error}
      </p>
      <p role="status" className="sr-only">
        {announcement}
      </p>
    </WizardShell>
  );
}

function describe(s: WifiState): string {
  switch (s.state) {
    case 'connecting':
      return `Connecting to ${s.ssid}…`;
    case 'connected':
      return `Connected to ${s.ssid}.`;
    case 'failed':
      return `Couldn't join ${s.ssid ?? 'the network'}. ${s.reason}`;
    case 'disconnected':
      return 'Not connected to WiFi.';
    case 'unavailable':
      return 'WiFi is managed outside the app on this device.';
  }
}

function Panel({
  children,
  tone = 'default',
}: {
  children: React.ReactNode;
  tone?: 'default' | 'info' | 'success';
}) {
  const border =
    tone === 'success' ? 'border-[var(--color-accent)]' : 'border-[var(--color-border-card)]';
  return (
    <div className={`mb-4 rounded-lg border ${border} bg-[var(--color-bg-card)] px-5 py-4`}>
      {children}
    </div>
  );
}
