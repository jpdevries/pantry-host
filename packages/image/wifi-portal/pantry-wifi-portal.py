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
import json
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


# A saved network gets this long to connect at boot before the portal opens.
JOIN_GRACE = int(os.environ.get("WIFI_PORTAL_JOIN_GRACE", "120"))
# While the portal is open only because the saved network was out of reach, try
# that network again this often. After a power cut the router can take longer to
# start than we do, and nobody should have to step in for that.
RETRY_EVERY = int(os.environ.get("WIFI_PORTAL_RETRY_EVERY", "300"))
# Trying again drops the hotspot, so hold off while someone is using the page,
# but not for ever: a phone can sit on the hotspot unattended.
RETRY_IDLE = int(os.environ.get("WIFI_PORTAL_RETRY_IDLE", "180"))
RETRY_MAX_WAIT = RETRY_EVERY * 3
# How long a network cable gets to be noticed at boot. Only on boards that have
# an Ethernet port; the others don't wait at all.
CABLE_GRACE = int(os.environ.get("WIFI_PORTAL_CABLE_GRACE", "15"))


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
    "last_visit": 0.0,  # time.monotonic() of the last page load or submit
}
SAVED_UNREACHABLE = (
    "Your pantry couldn\u2019t connect to its saved Wi-Fi. Choose a network below, "
    "or leave it be and it will keep trying."
)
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


def saved_client_networks():
    """Names of the *usable* non-AP WiFi client profiles: ones NM would carry the
    device online with (currently active, or autoconnect-enabled).

    Deliberately ignores a saved-but-autoconnect=no profile: connect_worker
    creates the client profile with autoconnect OFF and only flips it ON once
    the join is verified, so a profile left dormant by a killed/mid-flight
    connect can't suppress the portal here — it re-pops on the next boot."""
    proc = nm(["-t", "-f", "TYPE,NAME,AUTOCONNECT,ACTIVE", "connection", "show"])
    names = []
    if proc.returncode != 0:
        return names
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
        if name != AP_CON_NAME and "yes" in (autoconnect, active):
            names.append(name)
    return names


def online():
    """True once a WiFi or Ethernet device is connected. Reads the devices, not
    NM's overall state, so loopback or a VPN tunnel can't pass for a network."""
    proc = nm(["-t", "-f", "TYPE,STATE", "device"], timeout=10)
    return any(
        line in ("wifi:connected", "ethernet:connected")
        for line in proc.stdout.splitlines()
    )


def ethernet_states():
    """NM's state for each Ethernet device; empty on a board without a port."""
    proc = nm(["-t", "-f", "TYPE,STATE", "device"], timeout=10)
    return [
        line.partition(":")[2]
        for line in proc.stdout.splitlines()
        if line.startswith("ethernet:")
    ]


def cable_plugged_in():
    """NM calls an Ethernet device without a cable "unavailable"."""
    return any(s not in ("unavailable", "unmanaged") for s in ethernet_states())


def cable_online():
    return "connected" in ethernet_states()


def wait_until(check, seconds, delay=2):
    deadline = time.monotonic() + seconds
    while not stop.is_set():
        if check():
            return True
        if time.monotonic() >= deadline:
            return False
        stop.wait(delay)
    return False


def radio_ready():
    """True once NM can use the radio. The stock kernel loads the WiFi driver
    late, and an AP raised before then just fails."""
    proc = nm(["-t", "-f", "DEVICE,STATE", "device"], timeout=10)
    for line in proc.stdout.splitlines():
        device, _, dev_state = line.partition(":")
        if device == AP_IFACE:
            return dev_state not in ("unavailable", "unmanaged")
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
    headless device), and saved_client_networks() ignores it (so the portal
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


def retry_saved_networks():
    """Drop the AP and try each saved network. Returns True if one connected;
    otherwise the AP is back up, with a fresh list of what is in range."""
    with _lock:
        if state["in_flight"]:
            return False
        state["in_flight"] = True
        state["phase"] = "rescanning"
    log("trying the saved network again")
    nm(["connection", "down", AP_CON_NAME], check=False)
    nets = scan_networks()
    for name in saved_client_networks():
        up = nm(["--wait", "45", "connection", "up", name], timeout=70)
        if up.returncode == 0 and wait_until(online, 5, 1):
            log(f"back online with {name!r} — handing off to pantry-server")
            remove_captive_dns()
            stop.set()
            return True
    raise_ap(ap_ssid)
    with _lock:
        state["networks"] = nets
        state["phase"] = "failed"
        state["message"] = SAVED_UNREACHABLE
        state["in_flight"] = False
    return False


def retry_loop():
    """Run until the portal is done, retrying the saved network now and then."""
    opened = time.monotonic()
    while not stop.wait(min(5, RETRY_EVERY)):
        now = time.monotonic()
        with _lock:
            idle = now - state["last_visit"]
        waited = now - opened
        if waited < RETRY_EVERY or (idle < RETRY_IDLE and waited < RETRY_MAX_WAIT):
            continue
        if retry_saved_networks():
            return
        opened = time.monotonic()


def cable_loop():
    """Close the portal once a cable puts the device online: someone who plugs
    one in has no reason to visit the page."""
    while not stop.wait(5):
        if not cable_online():
            continue
        with _lock:
            if state["in_flight"]:
                continue
            state["in_flight"] = True
        log("online by cable; closing the portal")
        nm(["connection", "down", AP_CON_NAME], check=False)
        remove_captive_dns()
        stop.set()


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
# Inline SVG glyphs (no network at portal time, so nothing can be fetched —
# every icon is hand-inlined). Thin/light stroke to match the Font Awesome Light
# house style. Defined as single-quoted Python strings so the double-quoted SVG
# attributes pass through untouched.
SVG_WIFI = (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" '
    'stroke-linecap="round" aria-hidden="true">'
    '<path d="M2.6 8.4a15 15 0 0 1 18.8 0"/>'
    '<path d="M5.7 12a11 11 0 0 1 12.6 0"/>'
    '<path d="M8.8 15.5a6.4 6.4 0 0 1 6.4 0"/>'
    '<circle cx="12" cy="18.9" r="1.35" fill="currentColor" stroke="none"/></svg>'
)
SVG_CHECK = (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" '
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    '<path d="M5 12.6l4.4 4.4L19 7.4"/></svg>'
)


def device_hostname():
    """The device's configured hostname (customize.sh writes /etc/hostname;
    default 'pantry'). Drives the post-handoff URL the user opens in their real
    browser — `http://<hostname>.local/`."""
    try:
        with open("/etc/hostname") as f:
            name = f.read().strip().split()[0]
            if name:
                return name
    except (OSError, IndexError):
        pass
    return "pantry"


def handoff_url():
    return f"http://{device_hostname()}.local/"


# Design tokens mirror packages/installer-ui (the in-app setup wizard this portal
# hands off to) and packages/marketing: zinc-monochrome, near-black accent in
# light / near-white in dark, Avenir-led system sans, Iowan serif for display.
# All self-contained — no @import, no web fonts, no color-mix() (older captive
# webviews choke on it; pre-resolved rgba is used for the focus glow instead).
PAGE_CSS = """
  *,*::before,*::after{box-sizing:border-box}
  [hidden]{display:none!important}
  :root{
    color-scheme:light dark;
    --bg:#f4f4f5;--card:#fff;--border:#e4e4e7;--text:#09090b;--muted:#52525b;
    --accent:#18181b;--accent-hover:#09090b;--subtle:#e4e4e7;--ring:#18181b;
    --ring-glow:rgba(24,24,27,.16);--good:#15803d;
    --radius:.7rem;--radius-lg:1.15rem;
    --shadow:0 1px 2px rgba(9,9,11,.05),0 14px 34px -18px rgba(9,9,11,.28);
    --font-sans:-apple-system,BlinkMacSystemFont,"avenir next",avenir,"segoe ui","helvetica neue",Cantarell,Ubuntu,roboto,noto,helvetica,arial,sans-serif;
    --font-serif:"Iowan Old Style","Apple Garamond",Baskerville,"Times New Roman","Droid Serif",Times,"Source Serif Pro",serif;
    --font-mono:Menlo,Consolas,Monaco,"Liberation Mono","Lucida Console",monospace;
  }
  @media (prefers-color-scheme:dark){:root{
    --bg:#09090b;--card:#18181b;--border:#27272a;--text:#fafafa;--muted:#a1a1aa;
    --accent:#fafafa;--accent-hover:#fff;--subtle:#27272a;--ring:#fafafa;
    --ring-glow:rgba(250,250,250,.22);--good:#4ade80;
    --shadow:0 1px 2px rgba(0,0,0,.5),0 20px 44px -20px rgba(0,0,0,.85);
  }}
  html,body{height:100%}
  body{margin:0;font-family:var(--font-sans);color:var(--text);background:var(--bg);
    background-image:radial-gradient(var(--border) 1px,transparent 1.4px);
    background-size:24px 24px;background-position:center;line-height:1.5;
    -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;
    padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
  .shell{min-height:100%;display:flex;flex-direction:column}
  .topbar{display:flex;align-items:center;gap:.7rem;padding:1.05rem 1.25rem}
  .brand{font-weight:700;letter-spacing:-.02em;font-size:.95rem}
  .eyebrow{font-size:.7rem;text-transform:uppercase;letter-spacing:.14em;color:var(--muted);padding-top:.12rem}
  .steps{margin-left:auto;display:flex;gap:.32rem}
  .steps i{display:block;width:1.45rem;height:.26rem;border-radius:99px;background:var(--subtle);transition:background .4s}
  body[data-step="1"] .steps i:nth-child(-n+1),
  body[data-step="2"] .steps i:nth-child(-n+2),
  body[data-step="3"] .steps i:nth-child(-n+3){background:var(--accent)}
  .stage{flex:1;display:flex;align-items:center;justify-content:center;padding:.6rem 1.1rem 2.6rem}
  .card{width:100%;max-width:30rem;background:var(--card);border:1px solid var(--border);
    border-radius:var(--radius-lg);box-shadow:var(--shadow);padding:1.7rem 1.55rem 1.5rem}
  .view{animation:rise .45s cubic-bezier(.2,.7,.2,1) both}
  .view:focus,.title:focus{outline:none}
  @keyframes rise{from{opacity:0;transform:translateY(9px)}to{opacity:1;transform:none}}
  .title{font-family:var(--font-serif);font-weight:600;letter-spacing:-.01em;font-size:1.55rem;line-height:1.16;margin:.15rem 0 .4rem}
  .sub{margin:0 0 1.2rem;color:var(--muted)}
  .mono{font-family:var(--font-mono);font-size:.92em;word-break:break-word}
  b{font-weight:600}

  .signal{position:relative;width:108px;height:108px;margin:.1rem auto 1.15rem;display:grid;place-items:center}
  .signal .ring{position:absolute;width:100%;height:100%;border-radius:50%;border:1.6px solid var(--accent);opacity:0}
  .signal.is-live .ring{animation:ping 2.6s cubic-bezier(.2,.6,.3,1) infinite}
  .signal.is-live .ring:nth-child(2){animation-delay:.85s}
  .signal.is-live .ring:nth-child(3){animation-delay:1.7s}
  @keyframes ping{0%{transform:scale(.26);opacity:.55}70%{opacity:0}100%{transform:scale(1);opacity:0}}
  .signal .core{width:56px;height:56px;border-radius:50%;background:var(--accent);color:var(--card);
    display:grid;place-items:center;box-shadow:0 8px 20px -8px rgba(9,9,11,.5)}
  .signal .core svg{width:27px;height:27px}
  .signal .core.ok{background:var(--good);color:#fff}
  .signal.is-ready{animation:pop .5s cubic-bezier(.2,.8,.2,1.1) both}
  @keyframes pop{from{transform:scale(.7);opacity:0}to{transform:scale(1);opacity:1}}
  .signal.sm{width:auto;height:auto;margin:.1rem 0 1.1rem;place-items:start}
  .signal.sm .core{width:50px;height:50px;border-radius:16px}
  .signal.sm .core svg{width:25px;height:25px}

  .field{margin-bottom:.95rem}
  label{display:block;font-weight:600;font-size:.82rem;margin:0 0 .42rem}
  select,input[type=text],input[type=password]{width:100%;padding:.74rem .85rem;font-size:1rem;font-family:inherit;
    color:var(--text);background:var(--bg);border:1px solid var(--border);border-radius:var(--radius);
    outline:none;transition:border-color .15s,box-shadow .15s}
  input[type=text],input[type=password]{-webkit-appearance:none;appearance:none}
  select:focus,input:focus{border-color:var(--ring);box-shadow:0 0 0 3px var(--ring-glow)}

  .combo{position:relative}
  .combo-control{display:flex;align-items:center;gap:.55rem;padding:.62rem .65rem .62rem .8rem;
    background:var(--bg);border:1px solid var(--border);border-radius:var(--radius);cursor:text;
    transition:border-color .15s,box-shadow .15s}
  .combo-control:focus-within{border-color:var(--ring);box-shadow:0 0 0 3px var(--ring-glow)}
  .combo-control .lead{flex:0 0 auto;color:var(--muted);display:grid;place-items:center}
  .combo-control .lead svg{width:22px;height:22px}
  .combo-control input{flex:1;min-width:0;border:0;background:transparent;padding:.12rem 0;font-size:1rem;color:var(--text)}
  .combo-control input:focus{box-shadow:none}
  .combo-clear{border:0;background:transparent;color:var(--muted);cursor:pointer;padding:.25rem;font-size:.95rem;line-height:1;display:none}
  .combo.has-value .combo-clear{display:grid;place-items:center}
  .combo-control .chev{flex:0 0 auto;color:var(--muted);display:grid;place-items:center;transition:transform .2s}
  .combo.is-open .chev{transform:rotate(180deg)}
  .combo-list{position:absolute;z-index:30;left:0;right:0;top:calc(100% + .35rem);background:var(--card);
    border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);
    max-height:16.5rem;overflow:auto;padding:.3rem;margin:0;list-style:none;display:none}
  .combo.is-open .combo-list{display:block;animation:rise .16s ease both}
  .opt{display:flex;align-items:center;gap:.65rem;padding:.55rem .6rem;border-radius:calc(var(--radius) - .25rem);cursor:pointer}
  .opt .wifi{flex:0 0 auto;color:var(--text)}
  .opt .name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .opt .sig{font-size:.72rem;color:var(--muted);font-variant-numeric:tabular-nums;flex:0 0 auto}
  .opt .lock{color:var(--muted);flex:0 0 auto;display:inline-flex}
  .opt[aria-selected=true],.opt:hover{background:var(--subtle)}
  .opt.special{color:var(--muted);font-weight:500;border-top:1px solid var(--border);margin-top:.25rem;border-radius:0}
  .opt.special .plus{display:grid;place-items:center;width:22px;height:22px;border:1px dashed var(--border);border-radius:7px;flex:0 0 auto}
  .combo-empty{padding:.6rem;color:var(--muted);font-size:.88rem}

  .open-note{display:flex;align-items:center;gap:.55rem;font-size:.87rem;color:var(--muted);
    background:var(--bg);border:1px dashed var(--border);border-radius:var(--radius);padding:.65rem .75rem;margin-bottom:.95rem}
  .open-note .oi{display:inline-flex;color:var(--muted)}
  .open-note .oi svg{width:20px;height:20px}

  .pw{position:relative}
  .pw input{padding-right:2.7rem}
  .pw .toggle{position:absolute;right:.45rem;bottom:.45rem;border:0;background:transparent;color:var(--muted);
    cursor:pointer;padding:.35rem;display:none;place-items:center;border-radius:.4rem}
  html.js-on .pw .toggle{display:grid}
  .pw .toggle:hover{color:var(--text)}
  .pw .toggle svg{width:18px;height:18px}

  .btn{width:100%;display:inline-flex;align-items:center;justify-content:center;gap:.4rem;font:inherit;
    font-weight:600;font-size:1rem;padding:.84rem 1rem;border-radius:var(--radius);border:1px solid transparent;
    cursor:pointer;text-decoration:none;transition:background .15s,color .15s,border-color .15s,opacity .15s}
  .btn-row{margin-top:1.3rem}
  .btn-primary{background:var(--accent);color:var(--card)}
  .btn-primary:hover{background:var(--accent-hover)}
  .btn-primary:disabled{opacity:.4;cursor:not-allowed}
  .btn-ghost{background:transparent;color:var(--muted);border-color:var(--border);margin-top:.6rem}
  .btn-ghost:hover{background:var(--subtle);color:var(--text)}
  .btn .arw{transition:transform .2s}
  .btn:hover .arw{transform:translateX(3px)}

  .progress{height:.42rem;background:var(--subtle);border-radius:99px;overflow:hidden;margin:.3rem 0 1rem}
  .progress>span{display:block;height:100%;width:8%;background:var(--accent);border-radius:99px;transition:width .35s ease}

  .banner{display:flex;gap:.55rem;padding:.7rem .8rem;border-radius:var(--radius);font-size:.9rem;margin:0 0 1.1rem;align-items:flex-start}
  .banner.err{background:#fef2f2;color:#b42318;border:1px solid #fecaca}
  .banner.err span:first-child{font-weight:700}
  @media (prefers-color-scheme:dark){.banner.err{background:#2a1414;color:#fca5a5;border-color:#7f1d1d}}
  .note{font-size:.8rem;color:var(--muted);margin:.9rem 0 0}
  .callout{background:var(--bg);border:1px solid var(--border);border-radius:var(--radius);padding:.75rem .85rem;margin-top:1.1rem;font-size:.83rem;color:var(--muted)}

  .enhanced{display:none}
  html.js-on .enhanced{display:block}
  html.js-on .nojs{display:none}

  @media (prefers-reduced-motion:reduce){
    .view,.combo-list,.signal.is-ready{animation:none}
    .signal.is-live .ring{animation-duration:4s}
  }
"""


# Progressive-enhancement layer. The server-rendered <form> works with JS off
# (it POSTs and the daemon renders the connecting page). With JS on, this script
# upgrades the page into a single-document, multi-step flow: a filterable
# typeahead of scanned networks (real inline wifi/lock glyphs), a reveal-on-
# demand hidden-network field, a client-side "joining…" loader (the AP — and so
# this socket — drops the moment we switch the single radio, so the post-connect
# UX *must* live client-side), and a "connected" confirmation that hands off to
# the device's real browser URL. All vanilla, no deps.
#
# Authoring rule for this string: JS string literals are double-quoted and the
# HTML/SVG fragments inside them use single-quoted attributes, so the Python
# triple-single-quoted wrapper is never threatened.
PAGE_JS = '''
(function () {
  var P = window.__PORTAL__ || { networks: [], apSsid: "PantryHost", handoff: "http://pantry.local/", host: "pantry.local" };
  var d = document, body = d.body;
  function el(id) { return d.getElementById(id); }
  var progTimer = null, readyTimer = null;

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function isOpen(sec) { return !sec || sec === "open" || sec === "--"; }

  function wifiSVG(sig) {
    function o(min) { return sig >= min ? "1" : ".22"; }
    return "<svg class='wifi' width='22' height='22' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-linecap='round' aria-hidden='true'>"
      + "<path d='M3.5 8.7a13 13 0 0 1 17 0' stroke-width='1.7' stroke-opacity='" + o(67) + "'/>"
      + "<path d='M6.3 12a9 9 0 0 1 11.4 0' stroke-width='1.7' stroke-opacity='" + o(34) + "'/>"
      + "<path d='M9 15.2a4.7 4.7 0 0 1 6 0' stroke-width='1.7' stroke-opacity='" + o(1) + "'/>"
      + "<circle cx='12' cy='18.4' r='1.25' fill='currentColor' stroke='none'/></svg>";
  }
  var LOCK = "<svg class='lock' width='13' height='13' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.9' stroke-linecap='round' stroke-linejoin='round' aria-hidden='true'><rect x='5' y='10.5' width='14' height='9.5' rx='2'/><path d='M7.8 10.5V7.6a4.2 4.2 0 0 1 8.4 0v2.9'/></svg>";
  var CHEV = "<svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M6 9l6 6 6-6'/></svg>";
  var EYE = "<svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'><path d='M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z'/><circle cx='12' cy='12' r='2.6'/></svg>";
  var EYEOFF = "<svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'><path d='M3 3l18 18'/><path d='M10.6 6.2A9.8 9.8 0 0 1 12 5.5c6.4 0 10 6.5 10 6.5a17 17 0 0 1-3.3 4M6.5 7.8A17 17 0 0 0 2 12s3.6 6.5 10 6.5a9.6 9.6 0 0 0 3.9-.8'/></svg>";

  // ---- step views ----
  var VIEWS = ["v-form", "v-connecting", "v-ready", "v-rescan"];
  function show(id, step) {
    for (var i = 0; i < VIEWS.length; i++) { var n = el(VIEWS[i]); if (n) n.hidden = (VIEWS[i] !== id); }
    if (step) body.setAttribute("data-step", String(step));
    try { window.scrollTo(0, 0); } catch (e) {}
    var h = el(id) && el(id).querySelector(".title");
    if (h) { try { h.focus({ preventScroll: true }); } catch (e) { try { h.focus(); } catch (_) {} } }
  }
  function fillSSID(s) {
    var nodes = d.querySelectorAll("[data-ssid]");
    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = s;
  }

  // ---- typeahead combobox ----
  function buildCombo() {
    var mount = el("combo-mount");
    if (!mount) return;
    var manual = el("net-manual");        // server reads ssid = manual || selected; we drive this one
    var pskField = el("psk-field");
    var customField = el("custom-field");
    var customInput = el("custom-ssid");
    var openNote = el("open-note");
    var connectBtn = el("connect-btn");
    var nets = (P.networks || []).slice();

    mount.innerHTML =
      "<div class='combo'>"
      + "<div class='combo-control'>"
      +   "<span class='lead'>" + wifiSVG(100) + "</span>"
      +   "<input type='text' id='combo-input' role='combobox' aria-expanded='false' autocomplete='off' autocapitalize='off' autocorrect='off' spellcheck='false' placeholder='Search for your network' aria-label='Network' aria-autocomplete='list' aria-controls='combo-list'>"
      +   "<button type='button' class='combo-clear' aria-label='Clear selection'>&#10005;</button>"
      +   "<span class='chev' aria-hidden='true'>" + CHEV + "</span>"
      + "</div>"
      + "<ul class='combo-list' id='combo-list' role='listbox' aria-label='Networks' tabindex='-1'></ul>"
      + "</div>";

    var combo = mount.querySelector(".combo");
    var control = mount.querySelector(".combo-control");
    var input = el("combo-input");
    var listEl = el("combo-list");
    var clearBtn = mount.querySelector(".combo-clear");

    var sel = { ssid: null, security: null, custom: false };
    var filtered = [];
    var active = -1;

    function setPasswordVisible(vis) {
      pskField.hidden = !vis;
      openNote.hidden = vis;
    }
    function updateValidity() {
      var ok = sel.custom ? (customInput.value.trim().length > 0) : !!sel.ssid;
      connectBtn.disabled = !ok;
    }
    // The input is the combobox: it holds focus, so it has to carry the
    // expanded state and the active option for a screen reader to hear them.
    function setOpen(open) {
      combo.classList[open ? "add" : "remove"]("is-open");
      input.setAttribute("aria-expanded", open ? "true" : "false");
      input.removeAttribute("aria-activedescendant");
      active = -1;
    }
    function isListOpen() { return combo.classList.contains("is-open"); }
    function openList() { setOpen(true); render(input.value); }
    function closeList() { setOpen(false); }

    function chooseNet(n) {
      if (!n) return;
      sel = { ssid: n.ssid, security: n.security, custom: false };
      combo.classList.add("has-value");
      input.value = n.ssid;
      manual.value = n.ssid;
      customField.hidden = true;
      customInput.value = "";
      setPasswordVisible(!isOpen(n.security));
      closeList();
      updateValidity();
      // On to the next thing to do: the password, or Connect if there is none.
      try { (isOpen(n.security) ? connectBtn : el("net-psk")).focus(); } catch (e) {}
    }
    function chooseHidden(prefill) {        // the "Join a hidden network…" path (req #4)
      sel = { ssid: null, security: null, custom: true };
      combo.classList.remove("has-value");
      input.value = "";
      customField.hidden = false;           // free-text field is revealed ONLY here
      customInput.value = prefill || "";
      manual.value = customInput.value.trim();
      setPasswordVisible(true);
      closeList();
      updateValidity();
      try { customInput.focus(); } catch (e) {}
    }
    function clearSel() {
      sel = { ssid: null, security: null, custom: false };
      combo.classList.remove("has-value");
      input.value = ""; manual.value = "";
      customField.hidden = true; customInput.value = "";
      setPasswordVisible(true);
      updateValidity();
      try { input.focus(); } catch (e) {}
      render("");
    }

    function render(q) {
      q = (q || "").trim().toLowerCase();
      filtered = nets.filter(function (n) { return !q || n.ssid.toLowerCase().indexOf(q) >= 0; });
      var rows = filtered.map(function (n, i) {
        return "<li class='opt' role='option' id='opt-" + i + "' data-i='" + i + "' aria-selected='false'>"
          + wifiSVG(n.signal)
          + "<span class='name'>" + esc(n.ssid) + "</span>"
          + "<span class='sig'>" + (n.signal | 0) + "%</span>"
          + "<span class='lock'>" + (isOpen(n.security) ? "" : LOCK) + "</span></li>";
      }).join("");
      var typed = input.value.trim();
      var label = typed ? "Use \\u201c" + esc(typed) + "\\u201d as a hidden network" : "Join a hidden network\\u2026";
      var special = "<li class='opt special' role='option' id='opt-hidden' data-hidden='1' aria-selected='false'>"
        + "<span class='plus'>+</span><span class='name'>" + label + "</span></li>";
      var empty = (filtered.length === 0 && q) ? "<li class='combo-empty'>No networks match \\u201c" + esc(q) + "\\u201d.</li>" : "";
      listEl.innerHTML = rows + empty + special;
      active = -1;
      bindRows();
    }
    function bindRows() {
      var items = listEl.querySelectorAll(".opt");
      for (var i = 0; i < items.length; i++) {
        (function (it) {
          it.addEventListener("mousedown", function (ev) {
            ev.preventDefault();   // keep focus; commit the choice
            if (it.getAttribute("data-hidden")) chooseHidden(input.value.trim());
            else chooseNet(filtered[+it.getAttribute("data-i")]);
          });
        })(items[i]);
      }
    }
    function items() { return listEl.querySelectorAll(".opt"); }
    function move(dir) {
      var its = items(); if (!its.length) return;
      active = (active + dir + its.length) % its.length;
      for (var i = 0; i < its.length; i++) its[i].setAttribute("aria-selected", i === active ? "true" : "false");
      var act = its[active];
      if (act) { act.scrollIntoView({ block: "nearest" }); input.setAttribute("aria-activedescendant", act.id); }
    }
    function commit() {
      var its = items();
      if (active >= 0 && active < its.length) {
        var it = its[active];
        if (it.getAttribute("data-hidden")) chooseHidden(input.value.trim());
        else chooseNet(filtered[+it.getAttribute("data-i")]);
        return true;
      }
      if (filtered.length) { chooseNet(filtered[0]); return true; }
      if (input.value.trim()) { chooseHidden(input.value.trim()); return true; }
      return false;
    }

    control.addEventListener("click", function (e) { if (e.target !== clearBtn && !clearBtn.contains(e.target)) input.focus(); });
    input.addEventListener("focus", openList);
    input.addEventListener("input", function () {
      sel = { ssid: null, security: null, custom: false };
      combo.classList.remove("has-value");
      setOpen(true);
      manual.value = "";              // a free-typed value only counts once committed
      render(input.value);
      updateValidity();
    });
    input.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") { e.preventDefault(); if (!isListOpen()) openList(); move(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
      else if (e.key === "Enter") { if (isListOpen() && commit()) e.preventDefault(); }
      else if (e.key === "Escape") { closeList(); }
    });
    clearBtn.addEventListener("mousedown", function (e) { e.preventDefault(); });
    clearBtn.addEventListener("click", clearSel);
    combo.addEventListener("focusout", function (e) { if (!combo.contains(e.relatedTarget)) closeList(); });
    customInput.addEventListener("input", function () { manual.value = customInput.value.trim(); updateValidity(); });
    d.addEventListener("click", function (e) { if (!combo.contains(e.target)) closeList(); });

    updateValidity();
  }

  // ---- connect / loading flow ----
  function startProgress() {
    var bar = el("prog"); if (!bar) return;
    var w = 8; bar.style.width = "8%";
    clearInterval(progTimer);
    progTimer = setInterval(function () {
      w += (96 - w) * 0.06 + 0.6; if (w > 96) w = 96;
      bar.style.width = w.toFixed(1) + "%";
    }, 320);
  }
  function toReady() {
    clearInterval(progTimer);
    var bar = el("prog"); if (bar) bar.style.width = "100%";
    setTimeout(function () { show("v-ready", 3); }, 380);
  }
  function doConnect(ssid, psk) {
    fillSSID(ssid);
    show("v-connecting", 2);
    startProgress();
    // The AP (hence this socket) drops a beat after the server accepts the POST,
    // so the result is unobservable from here — fire and forget, then advance
    // optimistically. A failed join re-raises the AP and the user retries via
    // "Pick a different network" (a fresh GET / shows the server's error).
    try {
      fetch("/connect", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "network=&ssid=" + encodeURIComponent(ssid) + "&psk=" + encodeURIComponent(psk || "")
      }).catch(function () {});
    } catch (e) {}
    clearTimeout(readyTimer);
    readyTimer = setTimeout(toReady, 11000);
  }

  function bindClick(id, fn) { var n = el(id); if (n) n.addEventListener("click", fn); }

  function wire() {
    buildCombo();

    var form = el("net-form");
    if (form) form.addEventListener("submit", function (e) {
      e.preventDefault();
      var manual = el("net-manual"), psk = el("net-psk");
      var ssid = (manual.value || "").trim();
      if (!ssid) return;
      doConnect(ssid, psk ? psk.value : "");
    });

    var rescan = el("rescan-form");
    if (rescan) rescan.addEventListener("submit", function (e) {
      e.preventDefault();
      show("v-rescan", 1);
      try { fetch("/rescan", { method: "POST" }).catch(function () {}); } catch (e2) {}
    });

    bindClick("conn-retry", function () { location.href = "/"; });
    bindClick("ready-change", function () { location.href = "/"; });
    bindClick("rescan-reload", function () { location.href = "/"; });

    var pwToggle = el("pw-toggle");
    if (pwToggle) {
      pwToggle.innerHTML = EYE;
      pwToggle.addEventListener("click", function () {
        var i = el("net-psk");
        var showing = i.type !== "password";
        i.type = showing ? "password" : "text";
        pwToggle.innerHTML = showing ? EYE : EYEOFF;
        pwToggle.setAttribute("aria-label", showing ? "Show password" : "Hide password");
        try { i.focus(); } catch (e) {}
      });
    }
  }

  if (d.readyState === "loading") d.addEventListener("DOMContentLoaded", wire);
  else wire();
})();
'''


def _page(title, body, head="", step=1):
    return (
        "<!doctype html><html lang=en><head><meta charset=utf-8>"
        '<meta name=viewport content="width=device-width, initial-scale=1, viewport-fit=cover">'
        '<meta name=color-scheme content="light dark">'
        f"<title>{html.escape(title)}</title>"
        f"<style>{PAGE_CSS}</style>{head}</head>"
        f'<body data-step="{step}"><div class=shell>'
        '<header class=topbar>'
        '<span class=brand>Pantry Host</span>'
        '<span class=eyebrow>Setup</span>'
        '<span class=steps aria-hidden=true><i></i><i></i><i></i></span>'
        '</header>'
        f'<main class=stage>{body}</main>'
        '</div></body></html>'
    )


def render_portal(error=None):
    with _lock:
        nets = list(state["networks"])
        failed = state["message"] if state["phase"] == "failed" else None
    msg = error or failed
    ap = html.escape(ap_ssid or "PantryHost")
    hu = html.escape(handoff_url(), quote=True)
    host = html.escape(device_hostname() + ".local")

    # No-JS native fallback options. The enhanced typeahead reads the same list
    # from window.__PORTAL__ below and ignores these.
    options = ['<option value="">Choose a network…</option>']
    for n in nets:
        lock_mark = "" if n["security"] in ("", "open", "--") else " 🔒"
        label = f"{n['ssid']} ({n['signal']}%){lock_mark}"
        options.append(
            f'<option value="{html.escape(n["ssid"], quote=True)}">{html.escape(label)}</option>'
        )
    opts = "".join(options)

    err_html = (
        f'<div class="banner err"><span aria-hidden="true">!</span>'
        f'<span>{html.escape(msg)}</span></div>'
    ) if msg else ""

    data = {
        "networks": nets,
        "apSsid": ap_ssid or "PantryHost",
        "handoff": handoff_url(),
        "host": device_hostname() + ".local",
    }
    # </ split so an SSID can never close this inline <script> early.
    data_json = json.dumps(data).replace("</", "<\\/")

    body = f'''<div class="card">
  <section class="view" id="v-form">
    <div class="signal sm"><span class="core">{SVG_WIFI}</span></div>
    <h1 class="title" tabindex="-1">Connect to Wi-Fi</h1>
    <p class="sub">Choose the Wi-Fi your phones and computers use. On a guest network, they usually can’t open your pantry.</p>
    {err_html}
    <form id="net-form" method="POST" action="/connect" novalidate>
      <div class="field enhanced">
        <label for="combo-input">Network</label>
        <div id="combo-mount"></div>
      </div>
      <div class="field enhanced" id="custom-field" hidden>
        <label for="custom-ssid">Network name</label>
        <input type="text" id="custom-ssid" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Type the exact name">
      </div>
      <div class="nojs">
        <div class="field">
          <label for="net-select">Network</label>
          <select id="net-select" name="network">{opts}</select>
        </div>
        <div class="field">
          <label for="net-manual">…or a hidden network</label>
          <input type="text" id="net-manual" name="ssid" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Network name (if not listed)">
        </div>
      </div>
      <div class="open-note enhanced" id="open-note" hidden><span class="oi">{SVG_WIFI}</span><span>Open network — no password needed.</span></div>
      <div class="field pw" id="psk-field">
        <label for="net-psk">Password</label>
        <input type="password" id="net-psk" name="psk" autocomplete="current-password" placeholder="Network password">
        <button type="button" class="toggle" id="pw-toggle" aria-label="Show password"></button>
      </div>
      <button type="submit" class="btn btn-primary btn-row" id="connect-btn">Connect</button>
    </form>
    <form id="rescan-form" method="POST" action="/rescan"><button type="submit" class="btn btn-ghost">Rescan for networks</button></form>
  </section>

  <section class="view" id="v-connecting" hidden>
    <div class="signal is-live"><span class="ring"></span><span class="ring"></span><span class="ring"></span><span class="core">{SVG_WIFI}</span></div>
    <h1 class="title" tabindex="-1">Joining <span class="mono" data-ssid>your network</span>…</h1>
    <p class="sub">Your pantry is hopping onto <span class="mono" data-ssid>your network</span>. The <b class="mono">{ap}</b> network disappears for a few seconds — that’s expected.</p>
    <div class="progress"><span id="prog"></span></div>
    <p class="note">Hang tight — this usually takes well under a minute.</p>
    <button type="button" class="btn btn-ghost" id="conn-retry">Pick a different network</button>
  </section>

  <section class="view" id="v-ready" hidden>
    <div class="signal is-ready"><span class="core ok">{SVG_CHECK}</span></div>
    <h1 class="title" tabindex="-1">You’re connected</h1>
    <p class="sub">Your pantry is online via <span class="mono" data-ssid>your network</span>. Finish setting it up in your browser.</p>
    <a class="btn btn-primary btn-row" id="handoff" href="{hu}" target="_blank" rel="noopener">Open Pantry Host&nbsp;<span class="arw" aria-hidden="true">→</span></a>
    <p class="note">Make sure your phone is back on <span class="mono" data-ssid>your network</span>, then open <b class="mono">{host}</b>.</p>
    <button type="button" class="btn btn-ghost" id="ready-change">Use a different network</button>
    <div class="callout">Don’t see your pantry yet? Rejoin <b class="mono">{ap}</b> and reload to try again.</div>
  </section>

  <section class="view" id="v-rescan" hidden>
    <div class="signal is-live"><span class="ring"></span><span class="ring"></span><span class="ring"></span><span class="core">{SVG_WIFI}</span></div>
    <h1 class="title" tabindex="-1">Looking for networks…</h1>
    <p class="sub">The <b class="mono">{ap}</b> network blinks off while your pantry scans. Rejoin it, then reload to see the refreshed list.</p>
    <button type="button" class="btn btn-primary" id="rescan-reload">Reload</button>
  </section>
</div>
<script>window.__PORTAL__={data_json};</script>
<script>{PAGE_JS}</script>'''

    head = '<script>document.documentElement.className="js-on"</script>'
    return _page("Pantry Host · Wi-Fi setup", body, head=head, step=1)


def render_connecting(ssid):
    """No-JS fallback after a form POST. JS clients never see this (they run the
    client-side flow); plain browsers land here, so it carries the handoff URL
    and retry guidance itself."""
    ap = html.escape(ap_ssid or "PantryHost")
    hu = html.escape(handoff_url(), quote=True)
    host = html.escape(device_hostname() + ".local")
    s = html.escape(ssid)
    body = (
        '<div class="card"><section class="view">'
        '<div class="signal is-live"><span class="ring"></span><span class="ring"></span>'
        f'<span class="ring"></span><span class="core">{SVG_WIFI}</span></div>'
        f'<h1 class="title">Joining <span class="mono">{s}</span>…</h1>'
        f'<p class="sub">Your pantry is hopping onto <span class="mono">{s}</span>. '
        f'The <b class="mono">{ap}</b> network disappears for a few seconds — that’s expected.</p>'
        f'<a class="btn btn-primary btn-row" href="{hu}" target="_blank" rel="noopener">Open Pantry Host →</a>'
        f'<p class="note">Once you’re back on <span class="mono">{s}</span>, open '
        f'<b class="mono">{host}</b> to finish setup.</p>'
        f'<div class="callout">Not connecting? Rejoin <b class="mono">{ap}</b> and reload to try again.</div>'
        '</section></div>'
    )
    return _page("Connecting…", body, step=2)


def render_rescanning():
    ap = html.escape(ap_ssid or "PantryHost")
    body = (
        '<div class="card"><section class="view">'
        '<div class="signal is-live"><span class="ring"></span><span class="ring"></span>'
        f'<span class="ring"></span><span class="core">{SVG_WIFI}</span></div>'
        '<h1 class="title">Looking for networks…</h1>'
        f'<p class="sub">The <b class="mono">{ap}</b> network blinks off for a few seconds while '
        'your pantry scans. Rejoin it and reload this page to see the refreshed list.</p>'
        '<a class="btn btn-primary" href="/">Reload</a>'
        '</section></div>'
    )
    return _page("Rescanning…", body, step=1)


# --- HTTP handler --------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass  # quiet — the daemon logs the events that matter itself

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/":
            self._visited()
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
        self._visited()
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

    def _visited(self):
        with _lock:
            state["last_visit"] = time.monotonic()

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

    # A device with a saved network only needs the portal if that network is out
    # of reach: a new router, a changed password, a different house.
    saved = saved_client_networks()
    if saved:
        log(f"saved WiFi network present ({saved[0]!r}); waiting for it to connect")
        if wait_until(online, JOIN_GRACE):
            log("online; no portal needed")
            return 0
        if stop.is_set():
            return 0
        log(f"not online after {JOIN_GRACE}s — bringing up the captive portal")
        with _lock:
            state["phase"] = "failed"
            state["message"] = SAVED_UNREACHABLE
    else:
        if ethernet_states() and wait_until(cable_plugged_in, CABLE_GRACE):
            log("network cable plugged in; waiting for it to connect")
            if wait_until(cable_online, JOIN_GRACE):
                log("online by cable; no portal needed")
                return 0
        if stop.is_set():
            return 0
        log("no saved WiFi network — bringing up the captive portal")

    if not wait_until(radio_ready, 60):
        log(f"{AP_IFACE} is not ready; trying anyway")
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

    if saved:
        threading.Thread(target=retry_loop, daemon=True).start()
    if ethernet_states():
        threading.Thread(target=cable_loop, daemon=True).start()

    stop.wait()  # set by a worker on success, or by SIGTERM/SIGINT
    log("stopping portal HTTP server")
    httpd.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
