# Binary protocol (v2)

Every message is a binary frame encrypted with **ChaCha20-Poly1305** (RFC 8439). The full
specification is in `backend/src/protocol/protocol.ts`, the firmware implementation in
`firmware/protocol.cpp`.

| Field | Size | Notes |
| :--- | :--- | :--- |
| Header | 1 B | version (4 bits) + kind: HELLO, TELEMETRY, ACK, TELEMETRY_ACK, COMMAND, COMMAND_RESULT, FW_*, UPDATE_CHECK |
| Device | 8 B / 1-2 B / 0 | HELLO: IMEI; TELEMETRY, COMMAND_RESULT and UPDATE_CHECK: id (varint); ACK, TELEMETRY_ACK, COMMAND and FW_OFFER: none (the connection identifies it) |
| Counter | 4 B | never repeated with the same key (reserved in blocks in NVS) |
| Timestamp | 4 B | UNIX seconds: of the first point in telemetry, the server time in the frames of the server |
| Payload | variable | encrypted, header used as AAD (authenticated) |
| Tag | 8 B | truncated Poly1305 (forgery probability 2⁻⁶⁴) |

In the TELEMETRY payload points are encoded as **differences from the previous point**
(zigzag varints): coordinates at 1e-5 degrees (~1 m), altitude in meters, pressure in tenths
of hPa, temperature in tenths of °C, speed in km/h. Then, when present, satellites, signal
power (dBm), car battery voltage, events (movement, car lifted, power cut, low battery, start
and end of the alarm of the car's own anti-theft, crash `0x40`, harsh manoeuvre `0x80` with
the sample before it recorded too), serving cell, the *stale* flag and the
optional fields. A full point costs ~22 bytes, the
following ones ~8-10 bytes.

## Channel

One WebSocket per tracker on `/tracker`, one frame per binary message. Every connection starts
with the HELLO (within 10 s), the server answers with the ACK and then sends the pending
commands; then come telemetry, command results and the daily update request (`UPDATE_CHECK`,
no payload). Keepalive with WebSocket pings (`KEEP_ALIVE_SEC`, 60 s when
the server is silent); the server closes connections silent for 3 minutes. The tracker may
close (1000) right after its last frame: the server still saves every frame already received.
At shutdown the server closes with 1001 and saves those received until then; with a full queue
it stops reading (TCP backpressure) instead of dropping frames.

## Telemetry confirmation

The server confirms the TELEMETRY frames with a `TELEMETRY_ACK` (type 13, encrypted like the
ACK, 19 bytes) carrying the counter of the last frame handled: that frame and the previous ones
of the same connection are in the database, or discarded for good because invalid (points
outside the time window, unknown format). The tracker keeps the points in its queue (in RAM
while connected, in flash without network and before the deep sleep) until the confirmation,
and on the next connection sends again those not confirmed: a repeated point hits the
`(device_id, time)` primary key, isn't saved twice and is confirmed again, without counting as
a failed attempt.

- **When**: after the database write and when no other frame is queued. Right away for the
  first frame of the connection and for parking, heartbeat and alarm points (the tracker waits
  for it before sleeping); while the car moves at most every 50 seconds (the points stay in RAM; less than the
  60 seconds of the keepalive, so the confirmation also keeps the connection alive without pings);
  in any case every 8 frames (draining of the offline queue).
- **Window**: the tracker sends at most 16 frames without a confirmation. A frame not
  confirmed within 90 s closes the connection (a dead network that still looks open) and the
  points leave again on the next one.
- **Engine off**: the tracker waits for the confirmation of the last batch, with the parking
  position, at most 30 s, then closes; what is left without a confirmation goes to flash.
- **Errors**: if the server can't save a frame (database, authentication) it sends no more
  confirmations on that connection and closes it (1011): the tracker connects again and sends
  the points again. What follows the write (alarm notifications, areas, parking proposal)
  doesn't block the confirmation: an error goes to the log and doesn't stop the alarms of the
  next points. The areas go on from the last point they checked, so a frame sent again
  (already saved) is evaluated too.

**One point per second**: the tracker doesn't send two points with the same second, the second one
moves to the next. If they arrive anyway (older firmware) the server keeps the first one and adds
to it the events and the engine off of the other: a siren in the same second of a shock alerts
all the same, once. The events to notify are saved **with the point**, before the confirmation: a
stop of the server between the save and the notification doesn't lose them.

## Optional fields

New data of the trackers goes in the **optional fields** of the point (bit `EXT_FIELDS` =
`0x20` of the extension byte), without changing the version of the protocol:

| Field | Size | Notes |
| :--- | :--- | :--- |
| Count | varint | how many fields follow, at most 16 |
| Id | varint | `FIELD_*`, never reused for another meaning |
| Length | varint | bytes of the value, at most 64 |
| Value | variable | its format depends on the id |

A server that doesn't know an id skips its value: a tracker updated before the server loses
nothing. The bits of the extension byte instead are fixed: an unknown one has no length and
stops the decoding of the frame. No field is defined yet; the firmware sends none (the first
one will change the format of the offline queue as well). Type 11 was `EXTRA` (JSON of
another board), removed: never reuse it.

## Firmware updates

| Frame | Direction | Content |
| :--- | :--- | :--- |
| `FW_OFFER` (6) | server → tracker | size (u32), SHA-256 of the image, version; encrypted like a COMMAND |
| `FW_OFFER_SIGNED` (12) | server → tracker | the same, then u8 length + ECDSA P-256 signature (DER) of the manifest: variant, version and SHA-256 |
| `FW_REQUEST` (7) | tracker → server | plain: offset (u32) and length (u16) of the window |
| `FW_CHUNK` (8) | server → tracker | plain: offset and 1 KB of the image |
| `FW_RESULT` (9) | tracker → server | plain: result (0 installed, 1 SHA-256 mismatch, 2 write, 3 too big, 4 timeout, 5 refused) |

The server sends both offers for the same image: the official images (with the public key of
`firmware/release/signing_key.h`) take only `FW_OFFER_SIGNED` and check the signature before
the download, over the manifest `car-tracking-firmware\n<variant>\n<version>\n<SHA-256 hex>\n`
rebuilt with their own variant and the version of the offer (`firmware/sign.sh`); personal
builds without the key ignore the unknown type and use `FW_OFFER`. All of them take only
versions newer than the installed one: a refused offer gets `FW_RESULT` 5 and the update ends.
An `FW_CHUNK` without data (the offset only, 4 bytes) says the update was cancelled or its image
deleted: the tracker stops at once, without staying awake to wait; earlier firmware ignores it.
Sizes: ~59 bytes the plain offer, ~130 bytes the signed one, once per update (see
[Signed images](../firmware/signing.md)).

## Commands to the tracker

Commands wait in the database. As soon as the tracker is connected and got the ACK, the
backend sends a COMMAND frame with all the pending commands; the tracker applies them only
once (growing counter saved in NVS) and answers with COMMAND_RESULT. A new command replaces the
pending ones of the same kind; durations are relative to the time of the frame.

| Command | Parameter | Effect |
| :--- | :--- | :--- |
| `LIVE` | seconds (0 = stop) | Every sample is recorded and sent at once |
| `ANTITHEFT` | seconds (0 = re-arm) | Alarms suspended (e.g. car at the mechanic) |
| `LOCATE` | - | One position as soon as possible (expires after an hour) |
| `THEFT` | seconds (0 = end) | Stolen car: positions more often, also while parked; the anti-theft pause is ignored |

With the car parked the tracker sleeps: a command arrives at the next wake-up.

`THEFT` goes only to a tracker whose HELLO says it knows the command (bit `0x40`): an older firmware would
refuse the whole frame, and gets `LIVE` instead. It lasts 7 days and the server renews it 2 days before
its end. A tracker left without power forgets it: bit `0x80` of the HELLO says whether it is active, and
the server sends it again when it's missing, or turns it off when the theft is closed.

**Clock**: UTC time comes from the GNSS or, without a fix, from the authenticated timestamp of
the frames of the server. Any frame moves it only forward (an old frame replayed can't move it
back); the answers to a frame of the current connection are fresh and move it back too when it
is ahead by more than 30 s: the ACK carries the counter of the HELLO it answers, the
`TELEMETRY_ACK` the one of a frame waiting for its confirmation. So a clock running fast in deep
sleep without GNSS (underground car park) is corrected at every connection, before the points
end up more than 10 minutes in the future and the server drops them.

## Flow

1. **Registration**: at every start the tracker sends a HELLO encrypted with its key
   (manufacturer, model and revision of the modem, firmware version and, in a final varint, the
   hardware options: bit `0x01` = car's own anti-theft wired, `0x02` = power cut detection,
   `0x04` = battery voltage, `0x08` = ignition active low, `0x10` = options saved in the tracker,
   `0x20` = external GNSS, `0x40` = knows the `THEFT` command, `0x80` = `THEFT` active; older firmware doesn't send it, or sends only the first one). To a tracker
   with an option not saved, or an external GNSS, the server doesn't offer the official images, which
   would drop them; the server derives the key from the IMEI, checks the tag and answers with an ACK with the id and
   the counter of the HELLO (an ACK of another connection is ignored).
   The id is the one of the vehicle the tracker is installed in: when it's moved or removed
   the server closes the connection (code 4000) and the firmware adopts the new id from the
   next ACK.
2. **Telemetry**: GPS read every 5 seconds with **adaptive sampling** (10 m tolerance): every
   sample in bends, one every 30 seconds on straight roads; batched upload (`BATCH_SIZE` 3, or
   after 30 seconds).
3. **Offline queue**: without network points go to flash (LittleFS, 192 KB ≈ 4900 points) and
   when the network is back they leave in a few large frames; they leave the queue only with the
   confirmation of the server.
4. **Without a fix**: points carry the last known position marked *stale* and the serving
   cell (`AT+CPSI?`), from which the server can estimate the position. While driving one
   every `CELL_FALLBACK_INTERVAL_SEC` (60 s) without a fix. With a fix the cell travels in one
   point every `CELL_WITH_FIX_INTERVAL_SEC` (30 min) and as soon as the country changes (checked
   once a minute): the server needs only the country, to download its cells of
   [OpenCelliD](../server/opencellid.md) before they are needed.

## Phones

Phones don't use this protocol: they send positions as JSON over HTTPS
(`POST /api/phones/positions`) with the upload token of the phone; every point can name the
vehicle of the user it's shared from (`vehicleId`). When the phone leaves the car it
recognized, `parked` (`vehicleId` and time) comes with the last batch: the server suggests the
parking.
