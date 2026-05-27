#!/usr/bin/env python3
"""pantry-status-led — flip the kernel-driven RGB status LED per pantry-server's lifecycle.

The RGB LED is exposed by the pantry-status-led device-tree overlay as three
gpio-leds: /sys/class/leds/pantry:{red,green,blue}. The BLUE led's default
trigger is "timer", so the kernel blinks it from early boot — before this
daemon even runs, at zero CPU cost. That IS the "booting" signal. (gpio-leds
are on/off only — no PWM fade — so pulses are even blinks via kernel triggers.)

This daemon manages the post-boot states by writing /sys/class/leds:

  ready     solid green                    HTTP answers on STATUS_LED_PORT
  error     blink red (kernel timer trig)  dead-man's switch: not ready within
                                           STATUS_LED_TIMEOUT seconds since boot
  shutdown  green pulse (kernel heartbeat) on SIGTERM, or button held HOLD_SECS:
                                           two green ack-blinks, then green pulses
                                           until power is cut. The pulse is a
                                           kernel trigger, so it survives this
                                           daemon exiting and userspace tearing
                                           down — visible right up to poweroff.

The button (GPIO3, hardware pull-up) is a power button: hold it HOLD_SECS to
request a clean poweroff. LEDs are on/off only (gpio-leds, no PWM); blink/pulse
are offloaded to the kernel "timer"/"heartbeat" triggers, so they cost nothing.
Must run as root to write /sys/class/leds and to poweroff.
"""
import os
import signal
import socket
import subprocess
import threading
import time

LED_DIR = "/sys/class/leds"
RED, GREEN, BLUE = "pantry:red", "pantry:green", "pantry:blue"

PORT = int(os.environ.get("STATUS_LED_PORT", "80"))
READY_TIMEOUT = float(os.environ.get("STATUS_LED_TIMEOUT", "45"))
HOLD_SECS = float(os.environ.get("STATUS_LED_HOLD_SECS", "1.2"))
SHUTDOWN_CMD = os.environ.get("STATUS_LED_SHUTDOWN_CMD", "poweroff").split()
POLL = 0.5


def log(msg):
    print(f"[status-led] {msg}", flush=True)


def _w(led, attr, val):
    try:
        with open(f"{LED_DIR}/{led}/{attr}", "w") as f:
            f.write(str(val))
    except OSError as e:
        log(f"write {led}/{attr}={val} failed: {e}")


def solid(led, on):
    _w(led, "trigger", "none")
    _w(led, "brightness", "1" if on else "0")


def blink(led, on_ms, off_ms):
    _w(led, "trigger", "timer")  # creates delay_on / delay_off
    _w(led, "delay_on", on_ms)
    _w(led, "delay_off", off_ms)


def pulse(led):
    # Slow, steady kernel blink. gpio-leds can't PWM-fade, so this is an even
    # on/off (not the aggressive heartbeat double-thump). Kernel-driven, so it
    # persists after we exit — carries the green pulse through shutdown teardown.
    _w(led, "trigger", "timer")
    _w(led, "delay_on", 1000)
    _w(led, "delay_off", 1000)


# --- state ---------------------------------------------------------------
_lock = threading.Lock()
base = "boot"  # boot | ready | error
powering_down = False
stop = threading.Event()


def render():
    """Apply the LED state for `base` under lock. No-op once powering down — the
    shutdown sequence owns the LED from then on."""
    with _lock:
        if powering_down:
            return
        if base == "boot":  # hand blue back to the kernel heartbeat
            solid(RED, False)
            solid(GREEN, False)
            pulse(BLUE)
        elif base == "ready":
            solid(RED, False)
            solid(BLUE, False)
            solid(GREEN, True)
        elif base == "error":
            solid(GREEN, False)
            solid(BLUE, False)
            blink(RED, 350, 350)


def set_base(new):
    global base
    if base != new:
        base = new
        log(f"state -> {new}")
        render()


def powering_down_pulse(ack_blinks):
    """Switch the LED to 'powering down': optional green ack-blinks, then a green
    pulse the kernel keeps running until power is cut."""
    global powering_down
    with _lock:
        if powering_down:
            return
        powering_down = True
    solid(RED, False)
    solid(BLUE, False)
    _w(GREEN, "trigger", "none")
    for _ in range(ack_blinks):  # acknowledge the signal was received
        _w(GREEN, "brightness", "1"); time.sleep(0.18)
        _w(GREEN, "brightness", "0"); time.sleep(0.18)
    pulse(GREEN)  # left running by the kernel through the rest of shutdown


def boottime():
    return time.clock_gettime(time.CLOCK_BOOTTIME)


def server_ready():
    """True iff something speaks HTTP on PORT."""
    try:
        with socket.create_connection(("127.0.0.1", PORT), timeout=2.0) as s:
            s.sendall(b"GET / HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            return s.recv(16).startswith(b"HTTP/")
    except OSError:
        return False


def button_loop(handle, line):
    """Power button: a continuous press of HOLD_SECS requests a clean poweroff."""
    import lgpio
    pressed_since = None
    fired = False
    while not stop.is_set():
        down = lgpio.gpio_read(handle, line) == 0  # active low
        now = time.monotonic()
        if down:
            if pressed_since is None:
                pressed_since = now
                fired = False
            elif not fired and (now - pressed_since) >= HOLD_SECS:
                fired = True
                log(f"button held {HOLD_SECS}s -> {' '.join(SHUTDOWN_CMD)}")
                powering_down_pulse(ack_blinks=2)
                subprocess.Popen(SHUTDOWN_CMD)
                stop.set()
        else:
            pressed_since = None
        stop.wait(0.03)


def handle_signal(signum, _frame):
    log(f"signal {signal.Signals(signum).name} -> shutdown")
    stop.set()


def main():
    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    # Button (best-effort — LED status still works if GPIO3 can't be claimed).
    handle = None
    try:
        import lgpio
        handle = lgpio.gpiochip_open(0)
        lgpio.gpio_claim_input(handle, 3, lgpio.SET_PULL_UP)
        threading.Thread(target=button_loop, args=(handle, 3), daemon=True).start()
    except Exception as e:  # noqa: BLE001
        log(f"button unavailable: {e}")

    log(f"start: port={PORT} ready_timeout={READY_TIMEOUT}s hold={HOLD_SECS}s")
    ever_ready = False
    # Resolve the initial state before touching the LED, to avoid a flicker off
    # the kernel heartbeat on a daemon (re)start while the server is already up.
    if server_ready():
        ever_ready = True
        set_base("ready")
    else:
        render()  # reassert blue heartbeat

    while not stop.is_set():
        if server_ready():
            ever_ready = True
            set_base("ready")
        elif not ever_ready and boottime() >= READY_TIMEOUT:
            set_base("error")
        stop.wait(POLL)

    # Powering down: if the button path already set the green pulse, leave it;
    # otherwise this is a service stop / reboot signal — show the same pulse.
    if not powering_down:
        powering_down_pulse(ack_blinks=0)
    if handle is not None:
        try:
            import lgpio
            lgpio.gpiochip_close(handle)
        except Exception:  # noqa: BLE001
            pass
    log("exited")


if __name__ == "__main__":
    main()
