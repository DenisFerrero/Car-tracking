# Firmware

Arduino firmware for the ESP32 (`firmware/`): GNSS with adaptive sampling, batched upload over
an encrypted WebSocket, offline queue in flash, anti-theft, deep sleep, remote updates. The
board is chosen with `BOARD` in `firmware/configurations.h` (see the
[catalog](../devices/index.md)).

## Configuration

| File | Content |
| :--- | :--- |
| `firmware/configurations.h` | Board, server, sampling, sensors, options (versioned) |
| `firmware/config_defaults.h` | Default value of every option |
| `firmware/secrets.h` | Tracker key, WiFi, APN, PIN (from `secrets.example.h`, excluded from git) |
| `firmware/release/` | Configuration of the official images (no credentials) |

Main options: `SERVER_HOST` (= `DOMAIN`), `CONNECTION_MODE` (SIM, WiFi, WiFi + SIM),
`BATCH_SIZE`, `THRESHOLD_DISTANCE`, `IGNITION_ACTIVE_LEVEL`, `VEHICLE_VOLTAGE_SENSE`,
`POWER_GOOD_SENSE`, `ALARM_INPUT_SENSE` (output of the car's own anti-theft, see the
[power board](../devices/carrier-board.md#8-input-of-the-cars-own-anti-theft-optional)),
`GNSS_SOURCE`, `AUTO_UPDATE`.

## Provisioning

Every tracker has its own key, derived from `CRYPTO_MASTER_KEY` and its IMEI (printed on the
module or shown on the serial port at startup):

```sh
docker compose exec backend node scripts/provision.ts 863820040182648 --label /tmp/label.svg
```

```text
IMEI:          863820040182648
Pairing code:  7KQ2-M9XA
QR code:       CT1:863820040182648:7KQ2M9XA

firmware/secrets.h:
#define DEVICE_KEY "3f9a..."
```

1. Copy `firmware/secrets.example.h` to `firmware/secrets.h` and fill in `DEVICE_KEY` and the
   APN. Nothing needs registering on the server: the backend derives the key from the IMEI
   again.
2. Adjust `firmware/configurations.h` (board, `SERVER_HOST`, port 443, sampling) and flash the
   board.
3. Print the label (`--label`, SVG with QR code, IMEI and code) and stick it on the tracker.
4. The user opens **Devices → Add**: the guided procedure reads the QR (or IMEI and code by
   hand), asks for the vehicle (a new one, with name and color, or one of theirs without a
   tracker) and waits for the first connection. The code proves physical possession: knowing
   just the IMEI isn't enough. The full procedure, from the hardware to the car, is in
   [New tracker](../devices/new-device.md).

At the first start the firmware saves the key and the network settings (server, WiFi, APN,
PIN) in NVS: images without credentials take them from there.

A **SIM PIN** refused once is never sent again, so the SIM doesn't end up asking for its PUK: the
serial shows `SIM_PIN refused by the SIM`. Correct `SIM_PIN` and flash over USB (or remove the PIN
of the SIM with a phone); with a single attempt left the tracker doesn't try at all: enter the
right PIN in a phone first.

## Remote updates (OTA)

### From the GitHub releases

With `GITHUB_REPO=<owner>/<repository>` the backend reads the latest release every 6 hours.
The `firmware-<variant>.bin` images attached by the pipeline join the available updates
(checked against the SHA-256 computed by GitHub), with the signature
`firmware-<variant>.bin.sig` (see [Signed images](signing.md)), and the owners of the
trackers of that variant get the *New firmware* notification. Immediate check:
`POST /api/admin/releases/check` (administrator).

The server keeps the 3 newest versions of each variant and those with an update in progress;
the older ones (about 1.5 MB each in every backup of the database) are deleted by themselves
every hour: a tracker only installs versions newer than its own.

The official images are built with `SERVER_HOST ""` and without key, WiFi or APN
(`firmware/release/`): they use the settings saved in NVS by the first installation. The first
installation is therefore over USB with a personal build of the same variant
(`FIRMWARE_VARIANT "lilygo-sim"` or `"lilygo-wifi-sim"`).

### Hardware options

The official images are built without options, but use the ones **saved in the tracker**: at every
start a personal build (with `SERVER_HOST`) writes to the NVS the level of the ignition
(`IGNITION_ACTIVE_LEVEL`), `VEHICLE_VOLTAGE_SENSE`, `POWER_GOOD_SENSE`, `ALARM_INPUT_SENSE`, their
pins, the divider, the calibration and the thresholds of the battery, the shortest pulse and the end
of the siren. The serial shows `Hardware options saved in the tracker`. To change them flash over USB
a personal build with the new values. The other settings of `configurations.h` (sampling, heartbeat,
anti-theft thresholds…) aren't saved: an official image uses the default ones.

!!! warning "Trackers with options and firmware up to 1.0.0-rc.1"
    That firmware doesn't save the options and tells the server only the siren. The **first** update
    goes over USB, with a personal build of the new version and your options: from then on the
    official images are fine. An official image installed before would drop the siren and the power
    cut and, with an ignition active low, **every trip**.

The tracker tells its options when it connects, and whether they are saved. When they aren't, or with
an external GNSS (`GNSS_SOURCE_EXTERNAL`, which the official images don't read), the server doesn't
offer it the official images and the app shows *Custom build*: to update it, build the new version
with your options and [upload it by hand](#by-hand-without-github) or over USB.

### Automatic updates

Builds with `AUTO_UPDATE 1` (the official images) send once a day, after the ACK, an
`UPDATE_CHECK` frame (~100 B, ~3 KB a month). Unless the owner turned them off (*Settings →
Automatic updates*) the server offers the latest version of the variant and the tracker
installs it on its own (~1.3 MB of SIM per update). An image that already failed on that
tracker isn't offered again; when only the network was missing (timeout) it is, another day, up
to 5 times. It can always be asked for by hand.

**Custom firmware**: keeps `AUTO_UPDATE 0` and never asks for updates, so a modified version
isn't replaced by the official one; manual installation stays possible.

### By hand, without GitHub

1. Build with an all-zero `DEVICE_KEY`, the new `FIRMWARE_VERSION` and the `FIRMWARE_VARIANT`
   of the trackers, with a partition scheme with two OTA slots. With `SERVER_HOST` set the image
   also rewrites the saved [hardware options](#hardware-options): build it with the ones of the
   trackers.
2. Upload it to the server:
   ```sh
   docker compose exec -T backend sh -c 'cat > /tmp/fw.bin' < build/firmware.ino.bin
   docker compose exec backend node scripts/firmware.ts /tmp/fw.bin 2.4.0 default "Notes"
   ```
3. The owner opens the tracker *Settings* → *Install*.

A tracker with an official image takes only images signed with the release key for its
variant and that version ([Signed images](signing.md)): an image built by hand reaches it only
with its signature (`firmware/sign.sh`), otherwise it's installed over USB. Every tracker
installs only versions newer than its own.

### How it works

On connection the tracker gets the offer (authenticated with its key; on the official images
also signed by the release pipeline for that variant and version, checked before the download;
refused if the version isn't newer, state *refused*), downloads the image in 1 KB
blocks, checks the SHA-256, writes it to the free slot and restarts. The new firmware becomes
final only at the first ACK of the server, to which it connects right away: after 6 failed
connections, in about an hour, it goes back by itself to the previous version (state *not
applied*). The download lasts at most `OTA_MAX_SEC` (15 minutes) per cycle and, if the connection
drops, resumes from where it got to. The siren, a shock, a power cut or the ignition interrupt it:
the alarm or the trip first, then the update starts again. An anti-theft pause goes on after the
restart too.

## Power management and anti-theft

| Event | Behavior |
| :--- | :--- |
| Ignition on | Sampling every 5 s, batched upload, offline queue without network (the network is looked for in short steps, without holes in the track) |
| Ignition off (after 5 s) | Parking position and queue, confirmed by the server (at most 30 s), then deep sleep |
| Every 4 hours | Wake-up, standby position (heartbeat), back to deep sleep |
| Movement (LIS3DH) | Alarm: tracking for 60 s, extended while the car moves (max 15 min) |
| Car lifted | Tilt beyond 4° from the parked one (tow truck, jack) |
| Power cut | With the [power board](../devices/carrier-board.md): alarm and tracking on battery |
| Car carried away | Past the 15 minutes of the alarm, when it's more than 500 m from its parking and still moving: a point every 30 s, until 10 minutes standing still or 6 hours (`TOW_*` in `configurations.h`) |
| Anti-theft paused | `ANTITHEFT` command: no alarm until it expires |
| Stolen car | `THEFT` command: an upload at least every 15 s while moving, a wake-up every 15 minutes while parked (30 without the supply of the car), no anti-theft pause, 5 minutes of wait after an alarm instead of 10, no firmware update (`THEFT_*` in `configurations.h`) |

- Movement detection arms 3 minutes after the ignition goes off and pauses for 10 minutes
  after an alarm, to limit data on false alarms.
- **Alarm without a network or server**: it stays in the queue and the tracker wakes up to deliver
  it after 1, 2, 5, 15 and 30 minutes, then with the heartbeat; at most 10 attempts between two
  heartbeats, for the battery and the SIM. With WiFi and SIM, a WiFi that is connected but
  doesn't reach the server gives way to the SIM for 10 minutes. An alarm tries the SIM first: away
  from home it doesn't wait for the WiFi.
- **Queue full** (weeks without a network): the room of the points already confirmed is freed first,
  then the oldest half is dropped.
- **Wrong time of the GNSS** (more than 5 minutes from the known one): believed only when it lasts
  at least 10 seconds, the points meanwhile are dropped.
- Car lifted or power cut **during** an alarm: they alert too. A power cut during the anti-theft
  pause alerts at the end of the pause, if it's still cut.
- An alarm without any position or time since the tracker has power (an underground garage, just
  installed) waits: the tracker sleeps and tries again with the same growing waits, then with the
  heartbeats, and sends it with the first point. A new alarm is tried at once.
- When the modem restarts by itself during a trip (voltage drop) or doesn't start, the tracker
  notices after a minute without a position and turns modem and GNSS on again; without an answer it
  tries every 5 minutes.
- Without a GPS fix heartbeats and alarms use the last known position, marked *stale*, with
  the serving cell.

## TLS

The tracker connects over `wss://` on port 443 and verifies the certificate with the root CAs
of `firmware/certificates.h` (Let's Encrypt, Google Trust Services, SSL.com). When the modem
doesn't accept the file the tracker uses the one of the boot before or doesn't connect (tried again
at every connection): it never goes on without checking the server. The file is
regenerated with `npm run ca-bundle` (`backend` folder).
