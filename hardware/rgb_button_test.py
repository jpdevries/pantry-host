#!/usr/bin/env python3
"""RGB LED + momentary-switch smoke test for the Pi Zero W breadboard rig.

Wiring:
  GPIO17 --[R]--> red    anode  )
  GPIO27 --[R]--> green  anode  } common-cathode RGB LED, one resistor per leg
  GPIO22 --[R]--> blue   anode  )
  cathode ------> GND rail
  GPIO3  -------> switch -------> GND rail   (internal pull-up; also wake-from-halt)

Phase 1 cycles the colors so you can confirm each channel + mixing.
Phase 2 lights the LED white while the button is held, and counts presses.
"""
from gpiozero import RGBLED, Button
import time

# active_high=True (default) is correct for a common-cathode LED: HIGH = on.
# Verified leg order (single-pin test): GPIO17=red, GPIO22=green, GPIO27=blue.
led = RGBLED(red=17, green=22, blue=27)
# pull_up=True (default): the pin idles HIGH, pressed pulls it LOW.
btn = Button(3)

COLORS = [
    ("red",     (1, 0, 0)),
    ("green",   (0, 1, 0)),
    ("blue",    (0, 0, 1)),
    ("yellow",  (1, 1, 0)),
    ("cyan",    (0, 1, 1)),
    ("magenta", (1, 0, 1)),
    ("white",   (1, 1, 1)),
]

print("== color test ==")
for name, color in COLORS:
    print(f"  {name:8} {color}")
    led.color = color
    time.sleep(1.0)
led.off()
print("color test done.\n")

print("== button test == press the switch  (auto-stops after 30s, or Ctrl-C)")
presses = [0]

def on_press():
    presses[0] += 1
    print(f"  press #{presses[0]}")
    led.color = (1, 1, 1)

def on_release():
    print("  release")
    led.off()

btn.when_pressed = on_press
btn.when_released = on_release

print(f"  resting state: is_pressed={btn.is_pressed}  (should be False when untouched)")
t0 = time.time()
try:
    while time.time() - t0 < 30:
        time.sleep(0.1)
except KeyboardInterrupt:
    pass

print(f"\n{presses[0]} press(es) detected.")
led.close()
btn.close()
print("done.")
