# `packages/image` — flashable Pantry Host SD-card image

Builds a Raspberry Pi OS Lite image with `pantry-server`, Tailscale, and WiFi.
`dd` the result onto a microSD card, plug it into a Pi Zero W, and power on.

> **Scope:** the original Pi Zero W (ARMv6, 512 MB) is the default. A Pi 3
> image that also runs [HomeBox](#homebox-optional) uses the same ARMv6 server.
> `--target pi5` builds a 64-bit image for a [Pi 5](#raspberry-pi-5).
>
> **Two WiFi modes:** bake credentials into `.env.image` (gitignored) for a
> fast direct-join, or leave them blank to ship a **first-boot captive portal**
> — the device raises a `PantryHost-XXXX` AP and the user picks their network
> in a browser. See [First boot](#first-boot).

## Prereqs

- Docker (Desktop on macOS, or Engine on Linux). `--privileged` containers
  must be allowed.
- `curl`, `xz`, `shasum` on the host.
- About 8 GB free disk. The Pi OS Lite image expands to ~3 GB and we keep a
  staging copy + a compressed output.

## One-time setup

```bash
cp packages/image/.env.image.example packages/image/.env.image
$EDITOR packages/image/.env.image
```

The one thing you *must* set is a way in — `USER_PASSWORD` and/or
`SSH_AUTHORIZED_KEYS`. Everything else has a default:

| Var                  | Why                                              |
|----------------------|--------------------------------------------------|
| `USER_PASSWORD`      | Initial user password (gets hashed at build)     |
| `SSH_AUTHORIZED_KEYS`| Set instead of (or with) a password              |
| `WIFI_SSID`          | Network to bake in — **blank ⇒ captive portal**  |
| `SEED_WIFI_SSID`     | First network for a gift: joins by itself, and the owner can still change it (pair with `SEED_WIFI_PSK`, leave `WIFI_SSID` blank) |
| `WIFI_PSK`           | WPA2 password for that network                   |
| `WIFI_COUNTRY`       | 2-letter regulatory domain (default `US`)        |

Leave `WIFI_SSID`/`WIFI_PSK` blank to ship the first-boot captive portal
instead of baking a network in (see [First boot](#first-boot)). `HOSTNAME`
defaults to `pantry` (reachable at `pantry.local` over mDNS); `USERNAME`
(default `pi`) is the account you log in with. The server runs as a different
one, see [Who can do what](#who-can-do-what).

Pick a real `USER_PASSWORD`. The example file's `raspberry` is the first guess
anyone would make, and whoever logs in with it can use `sudo`.

On a Mac, `./build.sh --wifi-from-keychain "Network Name"` saves that network
the same way `SEED_WIFI_SSID` does, but reads its password from Keychain, so it
never goes in a file you edit or on the command line. The Mac must have joined
the network before, and macOS may ask you to approve the read. The finished
image and card still contain the password (NetworkManager needs it), so treat
both as private.

## Build

```bash
cd packages/image
./build.sh
```

The first run will:

1. Cross-compile `pantry-server` for `arm-unknown-linux-gnueabihf` via the
   existing `packages/server/scripts/build-pi.sh armv6` pipeline. This is
   slow the first time (~5 minutes on an M-series Mac), nearly instant
   thereafter.
2. Cross-compile a stripped ARMv6 **custom kernel** from `raspberrypi/linux`
   in its own container (`Dockerfile.kernel`). The source tree + ccache are
   cached in `work/cache/`, so the first build is slow (clone + full compile)
   and later builds are incremental. See **Custom kernel** below.
3. Download Raspberry Pi OS Lite (32-bit, armhf, Bookworm) into
   `work/cache/`. Cached across runs.
4. Download the latest stable Tailscale `armhf` `.deb` from
   `pkgs.tailscale.com`. Cached across runs.
5. Spin up a privileged Linux container, loop-mount the Pi OS image,
   inject `pantry-server` + Tailscale (via `chroot` + `qemu-user-static`) +
   the custom kernel, and bake in all system config (hostname, WiFi, timezone,
   keyboard, user account) offline, then unmount.
6. Compress and checksum the result into
   `dist/pantry-host-pi-zero-w-YYYYMMDD-HHMMSS.img.xz`.

Re-runs reuse the cached Pi OS image automatically — it's only downloaded when
missing; pass `--force-pi-os` to re-fetch a fresh copy. The `pantry-server`
binary is rebuilt each run unless you pass `--skip-binary` to reuse
`packages/server/dist/pi/pantry-server-armv6`. The custom kernel rebuilds
incrementally each run; pass `--skip-kernel` to reuse the cached artifacts,
`--force-kernel` to fetch + rebuild from scratch, or `--no-kernel` to ship the
stock Pi OS kernel instead.

### Flags

```
--target T       zero-w (default) or pi5.
--skip-binary    Reuse packages/server/dist/pi/pantry-server-<arch> if present.
--skip-pi-os     Require the cached Pi OS image; never download.
--force-pi-os    Re-download the Pi OS image even if a cached copy exists.
--no-kernel      Ship the stock Pi OS kernel (skip the custom kernel + inject).
--skip-kernel    Require the cached custom kernel; never (re)build it.
--force-kernel   Git-fetch the ref and fully rebuild the custom kernel.
--no-compress    Leave the raw .img next to .img.xz (faster dd, larger file).
--no-shrink      Skip the rootfs shrink; ship the full ~2.4 GB image.
--with-homebox F Add HomeBox (F is the program homebox/build-homebox.sh makes).
                 Pi 2 or newer; implies --no-kernel.
--with-bots F    Add the Telegram bots (F is the package bots/build-bots.sh makes).
                 Needs --target pi5.
```

## Flash

The companion `flash.sh` does the whole dance for you — it lists each
candidate disk with its size and free space (so you can pick out the SD
card), verifies the image checksum, unmounts the disk, and `dd`s the image
onto it (raw device on macOS for speed):

```bash
cd packages/image
./flash.sh                 # newest dist/*.img(.xz), then choose a disk
./flash.sh path/to.img.xz  # flash a specific image
./flash.sh --all           # also list internal/fixed disks (careful)
```

It defaults to external/removable disks only and makes you type the chosen
disk identifier (e.g. `disk6`) to confirm before erasing it. Handles both
`.img` and `.img.xz` inputs. Run `./flash.sh --help` for all flags.

If you'd rather flash by hand, `build.sh` also prints the exact `dd`
invocation when it finishes. The generic form on macOS:

```bash
diskutil list                                # find your SD card (e.g. /dev/disk6)
diskutil unmountDisk /dev/disk6
xzcat dist/pantry-host-pi-zero-w-*.img.xz \
  | sudo dd of=/dev/rdisk6 bs=4M status=progress conv=fsync
sync && diskutil eject /dev/disk6
```

> Use `/dev/rdiskN` (raw device) on macOS — `/dev/diskN` is 10–20× slower.
> Be **certain** of the device number; `dd` will happily overwrite your
> internal drive.

On Linux:

```bash
lsblk                                        # find your SD card
sudo umount /dev/sdX*                        # if anything auto-mounted
xzcat dist/pantry-host-pi-zero-w-*.img.xz \
  | sudo dd of=/dev/sdX bs=4M status=progress conv=fsync
sync
```

## First boot

Plug the card in, power on. There's **no first-boot configuration pass and no
reboot** for the system config — hostname, timezone, keyboard, and the user
account are all baked in at build time, so the Pi boots **once**, straight into
the normal multi-user target. What happens with WiFi depends on the mode you
built. The regulatory domain is set on both paths via the
`cfg80211.ieee80211_regdom` kernel param appended to `cmdline.txt`.

**Baked WiFi** (`WIFI_SSID` set). The card joins your network the instant the
interface appears: `customize.sh` masks NetworkManager and wires a lightweight
`wpa_supplicant@wlan0` + `dhclient@wlan0` stack that associates ~20s earlier
than NM's late, heavy startup on the single ARMv6 core. Nothing to do — it's
online by the time `pantry-server` is up.

**Captive portal** (`WIFI_SSID` blank). NetworkManager stays enabled and a
oneshot — `pantry-wifi-portal.service` — runs first (ordered
`Before=pantry-server.service`, so it owns port 80 while it runs):

1. **Network already saved?** The portal waits up to two minutes for it to
   connect, then exits and pantry-server starts. If it can't connect (new
   router, changed password, different house), the portal opens, and retries the
   saved network every few minutes in case the router was only slow to start.
2. **Otherwise** it raises an open `PantryHost-XXXX` AP (NM shared mode → DHCP
   + DNS on `10.42.0.1`) and serves a sign-in page. Join the AP from a phone or
   laptop; the OS "Sign in to network" sheet pops (captive DNS sends every
   lookup to the portal). Pick your network, enter the password, and the device
   switches the single radio AP→client, saves the connection (so future boots
   auto-join), and frees port 80. A wrong password deletes the half-saved
   profile and re-raises the AP so you can retry. WiFi is also viewable and
   reconfigurable later from the in-app installer's WiFi step.

Once WiFi is up (either mode):

3. `pantry-server.service` starts — enabled offline via its
   `multi-user.target.wants` symlink. `pantry-server`
   listens on port `80` (standard HTTP) and serves both the GraphQL API and
   the embedded Rex SPA; the systemd drop-in
   (`pantry-server.service.d/pi-image.conf`) grants `CAP_NET_BIND_SERVICE`
   so it binds port 80 without running as root. It runs as its own locked-down
   user (see [Who can do what](#who-can-do-what)). `tailscaled` does **not**
   start at boot — it's deferred until the installer's Tailscale step needs
   it (see **Boot-time tuning** below).
4. SSH comes up (the `/boot/firmware/ssh` marker plus an explicit
   `ssh.service` wants-symlink). Only a single **ed25519** host key is
   generated: `customize.sh` rewrites Pi OS's shared
   `regenerate_ssh_host_keys` script to emit ed25519 only, dropping the
   RSA-3072 keygen that otherwise burns ~30s. It runs inline via
   `regenerate_ssh_host_keys.service` (ordered `Before=ssh.service`), which
   self-disables after the first boot.

`customize.sh` also strips Pi OS's
`init=/usr/lib/raspberrypi-sys-mods/firstboot` from `cmdline.txt` — stock
`firstboot` ends in an unconditional `reboot -f`, so the card was silently
paying a full extra cold-boot cycle. Without it the Pi boots straight into
multi-user. Combined with the headless `config.txt` trim and decoupling
`pantry-server` from `network-online.target` (see **Boot-time tuning** below),
power-on to `http://pantry.local` is **~20–30s**. That's the practical floor
for this board: WiFi association plus the ARMv6 kernel/systemd bring-up
dominate and aren't software-tunable much below ~20s. Then:

```bash
# Find the Pi
ping pantry.local                            # or check your router's DHCP table
ssh pi@pantry.local                          # password from .env.image

# In a browser
open http://pantry.local
```

The first time you load the SPA, the in-app installer flow steps through
Tailscale auth and any other one-time configuration. Because `tailscaled` is
deferred off boot, the server asks its privileged helper to start `tailscaled`,
run `tailscale up`, and enable `tailscaled` once auth succeeds, so the tunnel
restores on every later boot. `tailscale status` works for anyone on the Pi;
changing things (`tailscale logout`, `tailscale set`) takes `sudo`.

## Who can do what

These images go to other people, so a bug in the server shouldn't hand someone
the whole device. There are three accounts:

| Account | What it is | Root? |
|---|---|---|
| `pantry-server` | Runs the server. No password, no login, no extra groups. Can write only to `/var/lib/pantry-host`. | No. It has no `sudo` rights, and `NoNewPrivileges` stops `sudo` and every other setuid program from working for it. |
| `pi` (or your `USERNAME`) | The person who logs in over SSH. | With `sudo` and their password. |
| `root` | Runs the helper below, the captive portal and the status LED, all from `/usr/local/lib/pantry-host`, which only root can write to. | Yes |

**Key-only images** (`USER_PASSWORD` blank) have no password for `sudo` to ask
for, so there the login user keeps passwordless `sudo`: whoever holds the SSH
key is root. The server gains nothing from that, since it's a different account.
To ask for a password after all, log in and run:

```bash
sudo passwd "$USER"
sudo rm "/etc/sudoers.d/010_$USER-nopasswd"
```

**The privileged helper.** Changing WiFi and linking Tailscale need root. For
those the server connects to `/run/pantry-helper.sock`, which only it can open,
and systemd starts one root process for that request
(`pantry-server --privileged-helper`). It accepts five requests and nothing
else: list networks, join a network, link Tailscale, serve the app over
HTTPS on the tailnet, and install the update the server has downloaded. The server supplies a network name and password, a device
name or a port number. It can't supply a command, an option or a file path. The
code is `packages/server/src/privileged.rs`, and each request is logged, without
passwords, in `journalctl -u 'pantry-helper@*'`.

That last one only starts `pantry-update.service`, which decides for itself
whether the download is a genuine, newer release ([how](../server/README.md#automatic-updates-pi-image)).

A compromised server could still do what those requests do: move the Pi to
another WiFi network, or start a Tailscale login that an attacker completes. It
can't read saved WiFi passwords, and nothing here gives it a way to become root.

**If you change this:** `NoNewPrivileges` and `CapabilityBoundingSet` in
`pi-image.conf` break `sudo`, so don't add a `sudo` call to the server; add a
request to the helper. Don't make `pantry-server` the Tailscale operator either:
an operator can turn on Tailscale SSH, which is as good as root. The build stops
if a file root runs could be changed by anyone else.

## Looking after a Pi

```bash
# Back up the recipes and photos (no sudo needed)
scp -r pi@pantry.local:/var/lib/pantry-host ./pantry-backup

# Install a signed release over SSH (made with packages/server/scripts/release-pi.sh)
packages/server/scripts/update-pi-by-hand.sh pi@pantry.local packages/server/dist/release/v0.10.2
```

Or let it look after itself: the last step of setup has this ticked, and it can be
changed under Settings → Software updates.

Renaming the Pi in Tailscale stops its `https://` address working. Open
`http://pantry.local/settings` and press **Enable secure access** under Secure
address to get one for the new name.

**Pis flashed from an older image** keep the old layout (server in
`~/server`, running as the login user with passwordless `sudo`), and a newer
binary still works there. To get the new one, reflash. Copy
`~/server/pantry.db*` and `~/app/public/uploads` off first. Afterwards, with
`pantry-server` stopped, put them in `/var/lib/pantry-host` (the photos in
`uploads/`) and run
`sudo chown -R pantry-server:pantry-server /var/lib/pantry-host`.

## Raspberry Pi 5

```bash
cp packages/image/.env.image.example packages/image/.env.image.pi5
# edit it: set a password or SSH key, and PI_OS_URL=""
./packages/image/build.sh --target pi5 --env-file packages/image/.env.image.pi5
```

The result is `dist/pantry-host-pi5-….img.xz`. It differs from the Zero W image:

- **64-bit throughout.** The Pi OS version is pinned in `build.sh`, together with
  its checksum. It stays on Bookworm, which is what `customize.sh` is written for.
- **Close to stock Pi OS.** The custom kernel, status LED and most of the
  [boot-time tuning](#boot-time-tuning) are for the Zero W. A Pi 5 keeps its
  stock kernel, initramfs, `config.txt`, display output and bootloader updates.
- **2 GB of extra room** in the image. The Pi still grows it to the whole card on
  first boot.
- **Memory limits work.** `cgroup_enable=memory` goes on the kernel command line.
  Without it, systemd ignores `MemoryMax=` on a Pi.

**On a cable:** the WiFi setup hotspot doesn't open when a network cable gets the
Pi online at boot, and it closes if you plug one in later. This applies to every
board with an Ethernet port.

Releases carry only the ARMv6 server so far, so a Pi 5 finds no automatic
updates.

## HomeBox (optional)

`--with-homebox` adds [HomeBox](https://homebox.software), a home inventory app,
beside Pantry Host. It's off by default, and an image built without it has
nothing of it. A Zero W can't run it, because the build is for ARMv7 (Pi 2 or
newer) or, with `--arch arm64`, for a Pi 5.

```bash
# Build HomeBox from a checkout of it (needs Go, Node and corepack)
./homebox/build-homebox.sh ~/src/homebox
./build.sh --with-homebox work/homebox/homebox-armv7   # → dist/pantry-host-homebox-pi3-….img.xz

# The same for a Pi 5
./homebox/build-homebox.sh --arch arm64 ~/src/homebox
./build.sh --target pi5 --with-homebox work/homebox/homebox-arm64   # → dist/pantry-host-homebox-pi5-….img.xz
```

HomeBox answers at `http://pantry.local:7745`. It runs as its own `homebox`
account, which has no login and no `sudo` and can write only to
`/var/lib/homebox` (database, attachments, and a secret each card makes for
itself on first start). Like Pantry Host, it waits for the WiFi setup hotspot to
close, because that hotspot has no password.

**Signing up.** The first person to open it creates an account, and so can
anyone else on the same network until you turn that off:

```bash
ssh -t pi@pantry.local 'echo HBOX_OPTIONS_ALLOW_REGISTRATION=false | sudo tee /etc/homebox.env && sudo systemctl restart homebox'
```

Any other [HomeBox setting](https://homebox.software/en/quick-start/configure/) can go in
that file too, one per line.

**Scanning barcodes with a camera** needs HTTPS, which this address doesn't
have. Typing the number in works.

**Backups.** The owner can make one in the browser: Collection → Tools → Backup &
Restore. To copy everything off instead:

```bash
ssh -t pi@pantry.local 'sudo systemctl stop homebox; sudo tar -C /var/lib -czf homebox-backup.tgz homebox; sudo chown pi homebox-backup.tgz; sudo systemctl start homebox'
scp pi@pantry.local:homebox-backup.tgz .
```

**Updates.** Nothing updates HomeBox by itself: Settings → Software updates
covers only Pantry Host. Back up first: a newer HomeBox can change its database in ways an older one
can't undo. Then build the new version and:

```bash
scp work/homebox/homebox-armv7 pi@pantry.local:homebox-new
ssh -t pi@pantry.local 'sudo install -m 0755 homebox-new /usr/local/lib/homebox/homebox && rm homebox-new && sudo systemctl restart homebox'
```

**If it doesn't start:** `sudo journalctl -u homebox`. It logs only warnings and
errors. If memory runs out, the kernel stops HomeBox before Pantry Host.

## Telegram bots (optional, Pi 5)

`--with-bots` adds a Telegram bot that answers questions about your pantry and
recipes and makes changes when you ask. It's off by default.

```bash
./bots/build-bots.sh                                          # → work/bots/bots-arm64.tar
./build.sh --target pi5 --with-bots work/bots/bots-arm64.tar
```

A second bot can look after HomeBox. Its MCP server, `homebox-mcp`, is in a private
repo, so this needs a clone of it, and an image that has HomeBox:

```bash
./bots/build-bots.sh --homebox-mcp ~/src/homebox-mcp
./build.sh --target pi5 --with-homebox work/homebox/homebox-arm64 --with-bots work/bots/bots-arm64.tar
```

Each bot stays off until you enter its keys on the Pi. The image contains none:

```bash
sudo pantry-bot-setup            # the Pantry bot
sudo pantry-bot-setup homebox    # the HomeBox bot
```

It asks for a bot token from @BotFather, an Anthropic API key, and the Telegram
user IDs that may use the bot. Everyone else gets no answer. Each bot needs its own
token, and a token works on one machine at a time, so stop the bot anywhere else
first. The HomeBox bot also needs a HomeBox API key, from your profile page there.

| Service | Runs as | What it can reach |
|---|---|---|
| `hermes-pantry` ([Hermes](https://github.com/NousResearch/hermes-agent)) | `hermes-pantry` | Telegram, Anthropic, and `pantry-mcp` |
| `pantry-mcp` (`packages/mcp`) | `pantry-mcp` | Pantry Host. Listens on 127.0.0.1:5001 |
| `hermes-homebox` | `hermes-homebox` | Telegram, Anthropic, and `homebox-mcp` |
| `homebox-mcp` | `hermes-homebox` | HomeBox, and the photos sent to the bot. Listens on 127.0.0.1:5002 |

Both MCP servers ask for a key that each card makes for itself.

**Siri:** a relay per bot (`pantry-siri` on 127.0.0.1:3004, `homebox-siri` on
127.0.0.1:3005) lets a Siri shortcut ask it a question: `POST {"text": "…"}`,
answered with `{"response": "…"}`. They start with the bots. The relays have no
password, so only this Pi can reach them until `sudo pantry-siri-setup` shares them
over HTTPS with your own Tailscale devices, and prints the address for each shortcut.

What a bot may do is the list of tools in `bots/hermes-pantry.yaml` or
`bots/hermes-homebox.yaml`. The Pantry bot has no tool that deletes recipes, menus,
cookware or kitchens, and the HomeBox bot has none that deletes anything. The file is
copied over the bot's own settings on every start, and the bot can't write to it. The
keys are in `/etc/pantry-bots`, which only root can read.

Logs: `sudo journalctl -u hermes-pantry -u pantry-mcp` (or `-u hermes-homebox -u
homebox-mcp`). Nothing updates the bots automatically.

## What's baked into the image

```
/usr/local/lib/pantry-host/pantry-server      (Rust binary: the server, and the root helper)
/usr/local/bin/pantry-server                  (symlink to above)
/etc/systemd/system/pantry-server.service     (from packages/server/scripts/)
/etc/systemd/system/pantry-server.service.d/pi-image.conf
                                              (own user, port 80, sandboxing, data paths)
/etc/systemd/system/pantry-helper.socket, pantry-helper@.service
                                              (root helper for WiFi + Tailscale changes)
/var/lib/pantry-host/                         (created on first start: pantry.db, uploads/, settings)
/usr/sbin/tailscaled, /usr/bin/tailscale      (apt-installed Tailscale)
/etc/hostname, /etc/hosts                     (hostname)
# baked-WiFi path (WIFI_SSID set): direct-join, NetworkManager masked
/etc/wpa_supplicant/wpa_supplicant-wlan0.conf (WiFi creds; wpa_supplicant@wlan0 + dhclient@)
# captive-portal path (WIFI_SSID blank): NetworkManager left enabled
/usr/local/lib/pantry-host/pantry-wifi-portal.py
                                              (captive-portal daemon — AP + sign-in page)
/etc/systemd/system/pantry-wifi-portal.service (oneshot, Before=pantry-server.service)
/etc/systemd/system/pantry-server.service.d/wifi-portal.conf  (After=/Wants= the portal)
/etc/NetworkManager/dnsmasq-shared.d/         (captive DNS dropped here at runtime)
/etc/localtime, /etc/timezone, /etc/default/keyboard  (locale)
/boot/firmware/cmdline.txt                    (+ cfg80211.ieee80211_regdom=<country>)
/boot/firmware/kernel-pantry.img              (stripped ARMv6 custom kernel; stock kernel.img kept)
/lib/modules/<release>-pantry-v6/             (custom-kernel modules)
/boot/firmware/config.txt                     (kernel=kernel-pantry.img, auto_initramfs=0, headless)
/etc/modprobe.d/pantry-headless.conf          (blacklist audio/camera/v4l2/drm)
/boot/firmware/overlays/pantry-status-led.dtbo (RGB status LED as kernel gpio-leds; optional)
/usr/local/lib/pantry-host/pantry-status-led.py
                                              (status-LED daemon — ready/error/shutdown + power button)
/etc/systemd/system/pantry-status-led.service (from hardware/; dtoverlay=pantry-status-led in config.txt)
# --with-homebox only
/usr/local/lib/homebox/homebox, homebox-start (HomeBox, and the script that starts it)
/etc/systemd/system/homebox.service           (own user, port 7745, sandboxing, data paths)
```

### Status LED (optional hardware)

If a breadboard RGB LED (common cathode; **GPIO17=R, GPIO22=G, GPIO27=B**, one
resistor per leg) and a momentary **power button on GPIO3** are wired per the
repo's top-level `hardware/` dir, the build bakes in a status indicator:

- **Boot:** blue blinks from ~1-2s — kernel-driven via the `leds-gpio` overlay
  (blue's `default-trigger=timer`), at **zero CPU cost**, before any userspace.
- **Ready:** solid green once `pantry-server` answers on :80.
- **Error:** blinking red if the server never comes up within 45s (dead-man's switch).
- **Shutdown:** a steady green pulse (kernel `timer` trigger, so it survives the
  daemon exiting) until power is cut. Holding the button **1.2s** = clean poweroff.

`gpio-leds` are on/off only (no PWM fade) — the "pulses" are even blinks. It's
**harmless on a stock Pi** with nothing wired (drives bare pins; GPIO3 idles high
on its onboard pull-up), and the whole feature is skipped if `hardware/` is absent.

Everything else is stock Raspberry Pi OS Lite (Bookworm, 32-bit armhf). The
custom kernel is built from `raspberrypi/linux` and skipped with `--no-kernel`
(see **Custom kernel** below).

## Boot-time tuning

`customize.sh` bakes several boot speedups offline (all reversible by editing
the script). They take a stock ~30–45s first boot down to a sub-30s single
boot, the custom kernel being the biggest lever:

- **Stripped custom kernel.** WiFi (`brcmfmac` + SDIO) and the root storage
  drivers (`mmc`/`sdhost`/`ext4`) are compiled *into* the kernel (`=y`) instead
  of loaded as modules by udev. On the single ARMv6 core, stock `brcmfmac`
  isn't `modprobe`d until ~25s into boot; built-in it initializes during kernel
  boot (~3–4s), so WiFi associates ~20s sooner — and WiFi association is the
  reachability gate. The kernel is also stripped of everything a headless box
  never uses (DRM/vc4, sound, camera/V4L2, USB gadget, tracing) and LZ4-packed
  for a faster decompress. See **Custom kernel** below; `--no-kernel` ships
  stock instead.
- **No initramfs.** `auto_initramfs=0` in `config.txt` skips the ~10 MB
  initramfs decompress on every boot. The root drivers are built into both the
  stock and the custom kernel, so the initramfs has nothing to do. (Validated
  stable on-device over many hours.)
- **No first-boot reboot.** Stock Pi OS boots through
  `init=/usr/lib/raspberrypi-sys-mods/firstboot`, which regenerates SSH keys,
  randomizes the partuuid, then `reboot -f`s — a whole extra cold-boot cycle.
  The keygen is already handled by `regenerate_ssh_host_keys.service` and a
  per-device partuuid is moot for a single-board appliance, so the firstboot
  init is stripped from `cmdline.txt`. No rootfs resize is lost — this Bookworm
  `firstboot` doesn't resize, and the image ships at its built size rather than
  expanding to fill the card.
- **`pantry-server` no longer waits for the network.** Its unit depends on
  `network.target`, not `network-online.target`, and
  `NetworkManager-wait-online.service` is masked — so boot isn't serialized
  behind a DHCP lease (10–30s on WiFi). The server binds `0.0.0.0:80` the
  moment it starts; clients reach it as soon as WiFi associates.
- **Headless `config.txt`.** The KMS graphics stack (`vc4-kms-v3d`,
  `max_framebuffers=2`), audio, and the camera/display auto-probes are
  disabled; `disable_splash=1`, `boot_delay=0`, and `dtoverlay=disable-bt` are
  added. The legacy framebuffer still backs the stock `getty` login on tty1.
  Audio/camera/V4L2/DRM modules are also blacklisted via
  `/etc/modprobe.d/pantry-headless.conf` (a no-op on the custom kernel, which
  compiles them out, but it keeps the stock kernel from coldplugging them).
- **Masked services.** `ModemManager`, `triggerhappy`, `rpi-eeprom-update`,
  `bluetooth`/`hciuart`, `e2scrub`, the apt / man-db / dpkg-backup timers,
  `console-setup` + `keyboard-setup` (no display/keyboard — `console-setup` is
  the dominant *first*-boot win at ~70s of one-time font/keymap compile;
  `keyboard-setup` is ~3s but sits on the sysinit critical path, so masking it
  pulls in WiFi/time-to-web), `udisks2` (removable-media automount; a heavy
  first-boot CPU competitor), and `dphys-swapfile` are masked. **Kept on
  purpose:** `avahi-daemon` (it answers `pantry.local`). Note: there's **no
  swap** — `dphys-swapfile` was dropped in the boot-time pass. A large image
  upload could OOM on 512 MB; the server mitigates with `IMAGE_CONCURRENCY=1`
  and `ENABLE_IMAGE_PROCESSING=false`. Unmask `dphys-swapfile` if you hit
  OOM-kills. (A previous build also tailed the server log onto tty1 via
  `pantry-console.service`; that was removed — a continuous `journalctl
  --follow` steals the one core, and the box is headless.)
- **Tailscale deferred off boot.** `tailscaled` (~8s on a Zero W, and on the
  `multi-user.target` critical chain) is installed but *not* enabled at boot —
  it's pure overhead until the device is linked. The installer's Tailscale step
  starts it on demand and enables it for future boots only after a successful
  link (see **First boot** above). On a measured Zero W this drops total boot
  from ~35s to ~30s with **no** change to time-to-web (tailscaled activated
  ~8s *after* the SPA was already reachable).

Single-digit boot isn't reachable on a Zero W over WiFi — that needs a faster
board (Zero 2 W) or wired Ethernet (Pi 3/4). Profile any further tuning
on-device with `systemd-analyze blame` and `systemd-analyze critical-chain`.

## Custom kernel

The image boots a stripped ARMv6 kernel built from the
[`raspberrypi/linux`](https://github.com/raspberrypi/linux) fork (so the
RPi-specific `sdhost`/`brcmfmac`/device-tree support is retained) rather than
Pi OS's stock kernel. The point is **time-to-WiFi**: building `brcmfmac` and the
root storage drivers in (`=y`) initializes them during kernel boot instead of
via a ~25s-late udev `modprobe`, pulling WiFi association ~20s earlier on the
single core. Everything a headless server never touches is stripped (DRM/vc4,
sound, camera/V4L2, USB gadget, RAID/MD, tracing, KASLR), and the image is
LZ4-packed for a faster decompress. Netfilter/`tun`/conntrack (Tailscale),
IPv6, FUSE, and **rfkill** are deliberately kept — rfkill in particular is
load-bearing for the NetworkManager WiFi-unblock path.

### How it's built

```
packages/image/kernel/
├── pantry-armv6.config   # Kconfig fragment (built-in vs strip list)
├── build-kernel.sh       # clone/config/build/stage, runs in the container
└── deploy-live.sh        # push a built kernel to a live Pi for testing
packages/image/Dockerfile.kernel   # cross-compile toolchain (separate from the customizer)
```

`build.sh`'s kernel stage builds `Dockerfile.kernel`, then runs
`build-kernel.sh` inside it: it shallow-clones `raspberrypi/linux` into
`work/cache/linux`, merges `pantry-armv6.config` over `bcm2835_defconfig`,
`make olddefconfig`, and builds `zImage` + dtbs + modules. The source tree and
a ccache live in `work/cache/`, so the first build is slow (clone + full
compile) and later builds are incremental. Artifacts stage to
`work/cache/kernel-out/` (`kernel-pantry.img`, a `kmod/` module tree, and a
`kernelrelease` file). `customize.sh` then copies the kernel in as
`kernel-pantry.img`, drops the modules under `/lib/modules/<release>`, runs
`depmod`, sets `kernel=kernel-pantry.img` in `config.txt`, and `apt-mark hold`s
the kernel/firmware packages. **The stock `kernel.img` is left in place as a
fallback.**

### Testing on a live Pi (rollback-safe)

Before baking a new kernel into the image, validate it on a running device:

```bash
cd packages/image
./build.sh --skip-binary --skip-pi-os    # build just the kernel into work/cache/kernel-out/
./kernel/deploy-live.sh pi@pantry.local  # copy kernel + modules, set config.txt (backs up to .bak)
ssh pi@pantry.local 'sudo reboot'
# wait a couple of minutes (a new kernel's first boot is slower than later ones)
./verify.sh pantry.local                 # measure time-to-HTTP; confirm < 30s
```

If the board doesn't come back, SD-mount the card on another machine and
restore `config.txt.bak` (it points back at the stock `kernel.img`) — no
re-flash needed.

### Maintenance

The product ships as a built image, so a "kernel update" is just a rebuild from
RPi's stable branch at image-rebuild time — there's no on-device kernel package
to track. `apt-mark hold` keeps `apt upgrade` from clobbering the setup. Match
`KERNEL_REF` (default `rpi-6.12.y`, set in `build-kernel.sh`) to the device's
running `uname -r` major.minor when bumping. If `bcm2835_defconfig` ever stops
satisfying a needed `=y` driver, rebase the fragment on `bcmrpi_defconfig`
(RPi's downstream ARMv6 config) — `build-kernel.sh` warns at configure time if
a load-bearing symbol didn't land as built-in.

## Troubleshooting

- **WiFi doesn't come up (baked path):** `systemctl status wpa_supplicant@wlan0`
  + `journalctl -u dhclient@wlan0`, and check the regulatory domain with
  `iw reg get` (should match `WIFI_COUNTRY`). The creds live in
  `/etc/wpa_supplicant/wpa_supplicant-wlan0.conf` (`0600`, root). NetworkManager
  is masked on this path.
- **Captive portal doesn't appear (no-creds path):** `journalctl -u
  pantry-wifi-portal` for the daemon log. The AP needs `dnsmasq-base` for
  DHCP/DNS (the build installs it) and a real `iw reg get` domain to beacon. If
  the device has a saved WiFi network, the portal opens only when that network
  hasn't connected within two minutes of boot — `nmcli connection show` to
  inspect; delete the saved profile to force the portal back.
- **pantry-server log:** `journalctl -u pantry-server` (or `-f` to tail).
- **Changing WiFi or linking Tailscale fails in the app:** `systemctl status
  pantry-helper.socket` should say `active (listening)`. Each request logs to
  `journalctl -u 'pantry-helper@*'`.
- **`docker run` returns "operation not permitted":** Docker Desktop on
  macOS needs the *Allow privileged containers* setting (Settings →
  Advanced) toggled on. Linux engines need to run `build.sh` as a user in
  the `docker` group.
- **`losetup: cannot find free loop device`:** rare on macOS; restarting
  Docker Desktop usually clears it.
- **Build takes forever inside the container:** the Tailscale dpkg install
  runs through QEMU emulation (host arch ≠ armhf). It's a one-time cost
  per image build and typically wraps in 2–3 minutes.

## Why ARMv6 and not Pi Zero 2 W?

The Pi Zero W (BCM2835, ARMv6 + VFPv2) is the floor. If we can run on it,
every newer Pi runs on it. The Pi 5 has its own `--target`; other boards can get
one the same way — the cross-compile infrastructure in
`packages/server/scripts/build-pi.sh` already produces `armv7` and `arm64`
binaries.
