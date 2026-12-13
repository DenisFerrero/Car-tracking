# Siren of the car alarm notifications (Android channel "car_alarm"): writes
# android/app/src/main/res/raw/car_alarm.wav. Drawn here, never edited by hand.
#   python tool/car_alarm_sound.py
#
# Two minutes long: the system plays the sound of a notification once, so the siren stops by
# itself after two minutes and the notification stays. Opening, silencing or the end of the
# alarm (a push that replaces the notification) stop it earlier.
# 8 kHz, 8 bit, mono (about 1 MB): plenty for a phone speaker, small in the APK.
import math, os, struct, wave

RATE = 8000
SECONDS = 120
# A cycle: a rising and falling sweep, then a short pause, so it doesn't sound like any
# other notification nor like the sirens of the emergency services
SWEEP = 1.6
PAUSE = 0.4
LOW, HIGH = 700.0, 1500.0
VOLUME = 0.9

here = os.path.dirname(os.path.abspath(__file__))
out = os.path.join(here, "..", "android", "app", "src", "main", "res", "raw", "car_alarm.wav")

frames = bytearray()
phase = 0.0
cycle = SWEEP + PAUSE
for n in range(RATE * SECONDS):
    t = n / RATE
    at = t % cycle
    if at < SWEEP:
        # Up for the first half, down for the second (a triangle in frequency)
        half = SWEEP / 2
        x = at / half if at < half else (SWEEP - at) / half
        frequency = LOW + (HIGH - LOW) * x
        phase += 2 * math.pi * frequency / RATE
        # Sine with its third harmonic: louder on small speakers than a pure tone
        sample = math.sin(phase) + 0.35 * math.sin(3 * phase)
        # Short fades at the edges of the sweep: no clicks
        edge = min(at, SWEEP - at) / 0.02
        sample *= min(1.0, edge) / 1.35
    else:
        sample = 0.0
        phase = 0.0
    # The first second fades in: the phone may be close to the ear
    sample *= VOLUME * min(1.0, t / 1.0)
    frames.append(max(0, min(255, int(round(128 + 127 * sample)))))

with wave.open(out, "wb") as file:
    file.setnchannels(1)
    file.setsampwidth(1)
    file.setframerate(RATE)
    file.writeframes(bytes(frames))
print(f"{os.path.normpath(out)}: {len(frames) / RATE:.0f} s, {os.path.getsize(out) // 1024} KB")
