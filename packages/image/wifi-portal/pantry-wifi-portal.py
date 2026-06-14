#!/usr/bin/env python3
"""pantry-wifi-portal — first-boot captive portal that gathers WiFi credentials.

Only ships on the *no-credentials* image (the friends-&-family build). When the
build bakes WIFI_SSID in, customize.sh wires the fast wpa_supplicant path and
masks NetworkManager instead, and this daemon is never installed — it needs NM
running to drive the AP + shared-mode DHCP/DNS.

Lifecycle (one shot, then exits — the unit is Type=oneshot, ordered
Before=pantry-server.service so :80 is ours alone while we run):

  1. Fast gate. `nmcli radio wifi on` (idempotent), then look for a saved/active
     non-AP WiFi client profile. If one exists the device is already provisioned
     → exit 0 immediately and let NM autoconnect in parallel. No boot penalty for
     a configured device; the AP is only raised when there is genuinely no
     usable network.
  2. Scan-before-raise. Rescan and cache the SSID list now — a concurrent scan
     while *hosting* the AP is unreliable on brcmfmac (single radio), so we offer
     a cached list plus an explicit drop-rescan and manual-SSID entry in the UI.
  3. Captive DNS. Drop address=/#/10.42.0.1 into NM's dnsmasq-shared.d so every
     lookup resolves to us and the OS "Sign in to network" sheet pops.
  4. Raise the AP. An OPEN, shared-mode AP named PantryHost-<serial4>. NM's
     ipv4.method=shared stands up DHCP + DNS on 10.42.0.1.
  5. Serve the portal on 0.0.0.0:80. The user picks a network + enters the
     password; we switch the single radio AP→client on a background thread
     (respond first, switch after — the browser socket drops when the AP does),
     verify via nmcli's exit code, and on success free :80 and exit 0 so systemd
     starts pantry-server on the freshly-joined LAN.

Must run as root (writes /etc/NetworkManager, drives nmcli). Python 3 stdlib
only — no pip deps, mirroring pantry-status-led.py.
"""
import html
import os
import signal
import subprocess
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("WIFI_PORTAL_PORT", "80"))
AP_IFACE = os.environ.get("WIFI_PORTAL_IFACE", "wlan0")
AP_CON_NAME = "PantryHostAP"
AP_GATEWAY = "10.42.0.1"
DNSMASQ_SHARED_DIR = "/etc/NetworkManager/dnsmasq-shared.d"
CAPTIVE_DNS_FILE = os.path.join(DNSMASQ_SHARED_DIR, "pantry-captive.conf")


def log(msg):
    print(f"[wifi-portal] {msg}", flush=True)


# --- shared state --------------------------------------------------------
_lock = threading.Lock()
stop = threading.Event()
# phase: form | connecting | rescanning | failed | done
state = {
    "phase": "form",
    "in_flight": False,
    "ssid": None,
    "message": None,
    "networks": [],
}
ap_ssid = None  # PantryHost-<serial4>; set in main(), read by the workers


# --- nmcli helpers -------------------------------------------------------
def nm(args, check=False, timeout=60):
    """Run `nmcli <args>` and return the CompletedProcess. Never raises on a
    non-zero exit unless check=True — most call sites branch on returncode."""
    cmd = ["nmcli"] + args
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        log(f"nmcli {' '.join(args[:3])}… timed out after {timeout}s")
        return subprocess.CompletedProcess(cmd, 124, "", "timeout")
    except OSError as e:
        log(f"nmcli not runnable: {e}")
        return subprocess.CompletedProcess(cmd, 127, "", str(e))
    if check and proc.returncode != 0:
        raise RuntimeError(f"nmcli {' '.join(args)} failed: {proc.stderr.strip()}")
    return proc


def _unescape(field):
    """Undo nmcli -t terse escaping (`\\:` → `:`, `\\\\` → `\\`)."""
    return field.replace("\\:", ":").replace("\\\\", "\\")


def has_saved_client_network():
    """True iff a *usable* non-AP WiFi client profile exists — one that will
    actually carry the device online (currently active, or autoconnect-enabled).

    Deliberately ignores a saved-but-autoconnect=no profile: connect_worker
    creates the client profile with autoconnect OFF and only flips it ON once
    the join is verified, so a profile left dormant by a killed/mid-flight
    connect can't suppress the portal here — it re-pops on the next boot."""
    proc = nm(["-t", "-f", "TYPE,NAME,AUTOCONNECT,ACTIVE", "connection", "show"])
    if proc.returncode != 0:
        return False
    for line in proc.stdout.splitlines():
        # TYPE (first, no special chars) : NAME (may contain escaped colons) :
        # AUTOCONNECT (yes/no) : ACTIVE (yes/no). Peel the bracketing fields off
        # so an SSID with a colon survives.
        ctype, _, rest = line.partition(":")
        if ctype != "802-11-wireless":
            continue
        rest, _, active = rest.rpartition(":")
        name_esc, _, autoconnect = rest.rpartition(":")
        name = _unescape(name_esc)
        if name == AP_CON_NAME:
            continue
        if autoconnect == "yes" or active == "yes":
            log(f"usable saved WiFi network present ({name!r}) — skipping portal")
            return True
    return False


def general_connected(retries=5, delay=0.6):
    """True once NM reports a 'connected' STATE. Retried briefly: right after
    `connection up` returns 0, STATE can momentarily read 'connecting' or
    'connected (site only)' before it settles, and we don't want that transient
    to trip the destructive failure path."""
    for _ in range(retries):
        proc = nm(["-t", "-f", "STATE", "general"], timeout=10)
        if proc.stdout.strip().startswith("connected"):
            return True
        time.sleep(delay)
    return False


def scan_networks():
    """Rescan and return a de-duplicated, signal-sorted list of visible SSIDs."""
    nm(["device", "wifi", "rescan"], timeout=30)
    proc = nm(["-t", "-f", "SSID,SIGNAL,SECURITY", "device", "wifi", "list"], timeout=20)
    best = {}
    for line in proc.stdout.splitlines():
        if not line:
            continue
        # SECURITY + SIGNAL never contain colons; peel them off the right so an
        # SSID with a (escaped) colon survives intact.
        rest, _, security = line.rpartition(":")
        ssid_esc, _, signal_str = rest.rpartition(":")
        ssid = _unescape(ssid_esc)
        if not ssid:
            continue  # empty SSID = hidden network; offer manual entry instead
        try:
            sig = int(signal_str)
        except ValueError:
            sig = 0
        if ssid not in best or sig > best[ssid]["signal"]:
            best[ssid] = {"ssid": ssid, "signal": sig, "security": security or "open"}
    nets = sorted(best.values(), key=lambda n: n["signal"], reverse=True)
    log(f"cached {len(nets)} network(s)")
    return nets


def device_suffix():
    """Last 4 of the Pi serial (or wlan0 MAC) — a stable per-device AP suffix."""
    try:
        with open("/proc/cpuinfo") as f:
            for line in f:
                if line.startswith("Serial"):
                    serial = line.split(":", 1)[1].strip()
                    if serial:
                        return serial[-4:].upper()
    except OSError:
        pass
    try:
        with open(f"/sys/class/net/{AP_IFACE}/address") as f:
            mac = f.read().strip().replace(":", "")
            if mac:
                return mac[-4:].upper()
    except OSError:
        pass
    return "0000"


def write_captive_dns():
    try:
        os.makedirs(DNSMASQ_SHARED_DIR, exist_ok=True)
        with open(CAPTIVE_DNS_FILE, "w") as f:
            f.write(f"address=/#/{AP_GATEWAY}\n")
    except OSError as e:
        log(f"could not write captive DNS {CAPTIVE_DNS_FILE}: {e}")


def remove_captive_dns():
    try:
        os.remove(CAPTIVE_DNS_FILE)
    except OSError:
        pass


def raise_ap(ssid):
    """Stand up an OPEN, shared-mode AP on wlan0.

    Built explicitly (mode ap + ipv4.method shared + no security) rather than
    via `nmcli device wifi hotspot`, whose helper auto-generates a WPA2 password
    — useless for a headless captive portal a user has to *join* with no creds.
    Shared mode gives DHCP + DNS on 10.42.0.1 and reads the captive DNS file
    above. autoconnect=no so a reboot never re-raises it; ipv6 disabled (the
    single 2.4 GHz radio is v4-only here). powersave=2 (disabled) works around a
    brcmfmac quirk that enables PS even in AP mode (dmesg:
    "brcmf_cfg80211_set_power_mgmt: power save enabled" on wlan0) — PS on a
    SoftAP hurts discoverability/responsiveness (a likely reason scans missed the
    AP). SCOPED TO THIS AP CONNECTION ONLY: the in-app reconfigure path's
    pantry-<ssid> client profiles (packages/server/src/wifi.rs) are left at the
    NM default so a client may still power-save."""
    nm(["connection", "delete", AP_CON_NAME])  # idempotent reset (no-op first time)
    add = nm([
        "connection", "add", "type", "wifi", "ifname", AP_IFACE,
        "con-name", AP_CON_NAME, "autoconnect", "no", "ssid", ssid,
        "mode", "ap",
        "802-11-wireless.band", "bg",
        "802-11-wireless.powersave", "2",  # 2 = disable PS (AP-only, see above)
        "ipv4.method", "shared",
        "ipv6.method", "disabled",
    ])
    if add.returncode != 0:
        log(f"AP add failed: {add.stderr.strip()}")
        return False
    up = nm(["connection", "up", AP_CON_NAME], timeout=45)
    if up.returncode != 0:
        log(f"AP up failed: {up.stderr.strip()}")
        return False
    log(f"AP up: SSID {ssid!r} on {AP_IFACE} ({AP_GATEWAY})")
    return True


# --- background workers --------------------------------------------------
def connect_worker(ssid, psk):
    """Switch the single radio AP→client. Runs off the request thread; the 1s
    grace lets the 'connecting' page reach the browser before the AP (and thus
    the browser's socket) drops.

    The client profile is built with autoconnect OFF and only flipped ON once
    the join is *verified*. This is the strand-proofing: if this daemon is
    killed mid-flight (SIGTERM/reboot — it's a daemon thread, abruptly torn down
    at interpreter exit), the worst it can leave behind is a dormant
    autoconnect=no profile. NM won't auto-join that (so a bad PSK can't strand a
    headless device), and has_saved_client_network() ignores it (so the portal
    re-pops next boot). Only a fully-verified network gets autoconnect=yes."""
    time.sleep(1.0)
    nm(["connection", "down", AP_CON_NAME], check=False)

    profile = f"pantry-{ssid}"
    # Clear any stale same-named profile, then build ours fresh with autoconnect
    # OFF and explicit security so it's deterministic to clean up.
    nm(["connection", "delete", profile], check=False)
    add = [
        "connection", "add", "type", "wifi", "ifname", AP_IFACE,
        "con-name", profile, "ssid", ssid, "autoconnect", "no",
    ]
    if psk:
        add += ["wifi-sec.key-mgmt", "wpa-psk", "wifi-sec.psk", psk]
    if nm(add).returncode != 0:
        _connect_failed(profile, ssid, "Could not create the network profile.")
        return

    up = nm(["--wait", "45", "connection", "up", profile], timeout=70)
    if up.returncode == 0 and general_connected():
        log(f"joined {ssid!r} — handing off to pantry-server")
        # Verified good: let it auto-join on every future boot.
        nm(["connection", "modify", profile, "connection.autoconnect", "yes"])
        remove_captive_dns()
        with _lock:
            state["phase"] = "done"
            state["in_flight"] = False
            state["message"] = None
        stop.set()  # main() shuts the HTTP server down and exits 0
        return

    msg = (up.stderr or "").strip() or "Could not join that network. Check the password and try again."
    _connect_failed(profile, ssid, msg)


def _connect_failed(profile, ssid, msg):
    """Roll back a failed/aborted join: drop the unverified profile (so nothing
    dormant lingers) and re-raise the portal AP so the user can retry."""
    log(f"join {ssid!r} failed: {msg}")
    nm(["connection", "delete", profile], check=False)
    raise_ap(ap_ssid)
    with _lock:
        state["phase"] = "failed"
        state["message"] = msg
        state["ssid"] = ssid
        state["in_flight"] = False


def rescan_worker():
    """Explicit drop-AP → rescan → re-raise. Rare; the cached list covers the
    common case. Drops the AP (and the requester's socket), so the user rejoins
    PantryHost-… and reloads once the network reappears."""
    time.sleep(1.0)
    nm(["connection", "down", AP_CON_NAME], check=False)
    nets = scan_networks()
    raise_ap(ap_ssid)
    with _lock:
        state["networks"] = nets
        state["phase"] = "form"
        state["in_flight"] = False


# --- portal HTML ---------------------------------------------------------
PAGE_CSS = """
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
         margin: 0; padding: 2rem 1.25rem; line-height: 1.5;
         background: #faf8f5; color: #1c1a17; }
  @media (prefers-color-scheme: dark) { body { background: #16140f; color: #f3efe7; } }
  .card { max-width: 28rem; margin: 0 auto; }
  h1 { font-size: 1.5rem; margin: 0 0 .25rem; }
  p.sub { margin: 0 0 1.5rem; opacity: .7; }
  label { display: block; font-weight: 600; margin: 1rem 0 .35rem; font-size: .9rem; }
  select, input { width: 100%; padding: .7rem .8rem; font-size: 1rem; border-radius: .5rem;
                  border: 1px solid #00000022; background: #ffffff; color: inherit; }
  @media (prefers-color-scheme: dark) { select, input { background: #221f18; border-color: #ffffff22; } }
  button { width: 100%; margin-top: 1.5rem; padding: .8rem; font-size: 1rem; font-weight: 600;
           border: 0; border-radius: .5rem; background: #c2410c; color: #fff; cursor: pointer; }
  button.secondary { margin-top: .75rem; background: transparent; color: inherit;
                     border: 1px solid #00000033; }
  @media (prefers-color-scheme: dark) { button.secondary { border-color: #ffffff33; } }
  .err { margin: 1rem 0 0; padding: .7rem .8rem; border-radius: .5rem;
         background: #c2410c1a; color: #c2410c; font-size: .9rem; }
  .hint { font-size: .8rem; opacity: .6; margin-top: .35rem; }
"""


def _page(title, body):
    return (
        "<!doctype html><html lang=en><head><meta charset=utf-8>"
        '<meta name=viewport content="width=device-width, initial-scale=1">'
        f"<title>{html.escape(title)}</title><style>{PAGE_CSS}</style></head>"
        f"<body><div class=card>{body}</div></body></html>"
    )


def render_portal(error=None):
    with _lock:
        nets = list(state["networks"])
        failed = state["message"] if state["phase"] == "failed" else None
    msg = error or failed

    options = ['<option value="">— choose a network —</option>']
    for n in nets:
        lock_mark = "" if n["security"] in ("", "open", "--") else " 🔒"
        label = f"{n['ssid']} ({n['signal']}%){lock_mark}"
        options.append(
            f'<option value="{html.escape(n["ssid"], quote=True)}">{html.escape(label)}</option>'
        )

    err_html = f'<p class="err">{html.escape(msg)}</p>' if msg else ""
    body = (
        "<h1>Connect Pantry Host to WiFi</h1>"
        '<p class="sub">Pick your home network so your pantry can get online.</p>'
        f"{err_html}"
        '<form method="POST" action="/connect">'
        '<label for="network">Network</label>'
        f'<select id="network" name="network">{"".join(options)}</select>'
        '<label for="ssid">…or type a network name</label>'
        '<input id="ssid" name="ssid" autocomplete="off" autocapitalize="off" '
        'autocorrect="off" spellcheck="false" placeholder="Hidden or not listed">'
        '<p class="hint">Leave blank to use the network chosen above.</p>'
        '<label for="psk">Password</label>'
        '<input id="psk" name="psk" type="password" autocomplete="off" '
        'placeholder="Leave blank for an open network">'
        "<button type=submit>Connect</button>"
        "</form>"
        '<form method="POST" action="/rescan">'
        '<button type=submit class="secondary">Rescan for networks</button>'
        "</form>"
    )
    return _page("Pantry Host WiFi setup", body)


def render_connecting(ssid):
    body = (
        f"<h1>Connecting to {html.escape(ssid)}…</h1>"
        '<p class="sub">The <strong>PantryHost-…</strong> network will disappear now. '
        "Rejoin your home WiFi, then open "
        '<strong>http://pantry.local</strong> in a browser.</p>'
        "<p>If it doesn't connect, rejoin <strong>PantryHost-…</strong> and "
        "this page will let you try again.</p>"
    )
    return _page("Connecting…", body)


def render_rescanning():
    body = (
        "<h1>Rescanning…</h1>"
        '<p class="sub">The <strong>PantryHost-…</strong> network will blink off '
        "for a few seconds. Rejoin it and reload this page to see the refreshed "
        "list.</p>"
    )
    return _page("Rescanning…", body)


# --- HTTP handler --------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass  # quiet — the daemon logs the events that matter itself

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/":
            self._send_html(200, render_portal())
        else:
            # Everything else — OS captive-probe URLs (Apple /hotspot-detect.html,
            # Android /generate_204, Windows /ncsi.txt, …) and stray requests —
            # gets a 302 to the portal. A non-expected response to those probes
            # is exactly what makes the OS "Sign in to network" sheet appear, so
            # the blanket redirect is intentional (no per-path special-casing).
            self._redirect(f"http://{AP_GATEWAY}/")

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        params = urllib.parse.parse_qs(self._read_body())
        if path == "/connect":
            self._handle_connect(params)
        elif path == "/rescan":
            self._handle_rescan()
        else:
            self._redirect(f"http://{AP_GATEWAY}/")

    def _handle_connect(self, params):
        manual = params.get("ssid", [""])[0].strip()
        selected = params.get("network", [""])[0].strip()
        ssid = manual or selected
        psk = params.get("psk", [""])[0]
        if not ssid:
            self._send_html(200, render_portal(error="Pick a network or type its name."))
            return
        with _lock:
            if state["in_flight"]:
                # A connect or rescan is already running; reflect the real phase
                # rather than always claiming "connecting".
                if state["phase"] == "rescanning":
                    self._send_html(200, render_rescanning())
                else:
                    self._send_html(200, render_connecting(state.get("ssid") or ssid))
                return
            state["in_flight"] = True
            state["phase"] = "connecting"
            state["ssid"] = ssid
            state["message"] = None
        self._send_html(200, render_connecting(ssid))
        self._flush()
        threading.Thread(target=connect_worker, args=(ssid, psk), daemon=True).start()

    def _handle_rescan(self):
        with _lock:
            if state["in_flight"]:
                self._send_html(200, render_connecting(state.get("ssid") or ""))
                return
            state["in_flight"] = True
            state["phase"] = "rescanning"
        self._send_html(200, render_rescanning())
        self._flush()
        threading.Thread(target=rescan_worker, daemon=True).start()

    # -- low-level response helpers --
    def _read_body(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
        except (TypeError, ValueError):
            length = 0
        if length <= 0:
            return ""
        try:
            return self.rfile.read(length).decode("utf-8", "replace")
        except OSError:
            return ""

    def _send_html(self, code, body):
        data = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except OSError:
            pass

    def _redirect(self, location):
        body = (
            "<!doctype html><html><head>"
            f'<meta http-equiv="refresh" content="0; url={html.escape(location, quote=True)}">'
            f'</head><body><a href="{html.escape(location, quote=True)}">'
            "Sign in to Pantry Host WiFi</a></body></html>"
        ).encode("utf-8")
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except OSError:
            pass

    def _flush(self):
        try:
            self.wfile.flush()
        except OSError:
            pass


def handle_signal(signum, _frame):
    log(f"signal {signal.Signals(signum).name} -> stopping")
    stop.set()


def main():
    global ap_ssid
    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    # Defensive: make sure the radio is unblocked before we look for networks.
    nm(["radio", "wifi", "on"], check=False)

    # Fast gate — a provisioned device never pays the portal cost.
    if has_saved_client_network():
        log("device already provisioned; exiting so NM can autoconnect")
        return 0

    log("no saved WiFi network — bringing up the captive portal")
    with _lock:
        state["networks"] = scan_networks()
    write_captive_dns()

    ap_ssid = f"PantryHost-{device_suffix()}"
    if not raise_ap(ap_ssid):
        # Couldn't beacon (regulatory domain, driver). Exit so pantry-server
        # still comes up — the user can SSH in or reconfigure later.
        log("could not raise AP — exiting; pantry-server will start")
        return 1

    httpd = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    suffix = "" if PORT == 80 else f":{PORT}"
    log(f"portal ready — join {ap_ssid!r}, browse to http://{AP_GATEWAY}{suffix}/")

    stop.wait()  # set by connect_worker on success, or by SIGTERM/SIGINT
    log("stopping portal HTTP server")
    httpd.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
