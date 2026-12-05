# Binary protocol (v2)

Every message is a binary frame encrypted with **ChaCha20-Poly1305** (RFC 8439). The full
specification is in `backend/src/protocol/protocol.ts`, the firmware implementation in
`firmware/protocol.cpp`.

| Field | Size | Notes |
| :--- | :--- | :--- |
| Header | 1 B | version (4 bits) + kind: HELLO, TELEMETRY, ACK, COMMAND, COMMAND_RESULT, FW_*, UPDATE_CHECK |
| Device | 8 B / 1-2 B / 0 | HELLO: IMEI; TELEMETRY, COMMAND_RESULT and UPDATE_CHECK: id (varint); ACK, COMMAND and FW_OFFER: none (the connection identifies it) |
| Counter | 4 B | never repeated with the same key (reserved in blocks in NVS) |
| Timestamp | 4 B | UNIX seconds of the first point |
| Payload | variable | encrypted, header used as AAD (authenticated) |
| Tag | 8 B | truncated Poly1305 (forgery probability 2⁻⁶⁴) |

In the TELEMETRY payload points are encoded as **differences from the previous point**
(zigzag varints): coordinates at 1e-5 degrees (~1 m), altitude in meters, pressure in tenths
of hPa, temperature in tenths of °C, speed in km/h. Then, when present, satellites, signal
power (dBm), car battery voltage, events (movement, car lifted, power cut, low battery),
serving cell, the *stale* flag and the optional fields. A full point costs ~22 bytes, the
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
| `FW_OFFER_SIGNED` (12) | server → tracker | the same, then u8 length + ECDSA P-256 signature (DER) of the SHA-256 |
| `FW_REQUEST` (7) | tracker → server | plain: offset (u32) and length (u16) of the window |
| `FW_CHUNK` (8) | server → tracker | plain: offset and 1 KB of the image |
| `FW_RESULT` (9) | tracker → server | plain: result of the installation |

The server sends both offers for the same image: the official images (with the public key of
`firmware/release/signing_key.h`) take only `FW_OFFER_SIGNED` and check the signature before
the download; older versions and personal builds ignore the unknown type and use
`FW_OFFER`. Sizes: ~59 bytes the plain offer, ~130 bytes the signed one, once per update
(see [Signed images](../firmware/signing.md)).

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

With the car parked the tracker sleeps: a command arrives at the next wake-up.

**Clock**: UTC time comes from the GNSS or, without a fix, from the authenticated timestamp of
ACKs and commands (forward only).

## Flow

1. **Registration**: at every start the tracker sends a HELLO encrypted with its key; the
   server derives the key from the IMEI, checks the tag and answers with an ACK with the id.
   The id is the one of the vehicle the tracker is installed in: when it's moved or removed
   the server closes the connection (code 4000) and the firmware adopts the new id from the
   next ACK.
2. **Telemetry**: GPS read every 5 seconds with **adaptive sampling** (10 m tolerance): every
   sample in bends, one every 30 seconds on straight roads; batched upload (`BATCH_SIZE` 3, or
   after 30 seconds).
3. **Offline queue**: without network points go to flash (LittleFS, 192 KB ≈ 4900 points) and
   when the network is back they leave in a few large frames.
4. **Without a fix**: points carry the last known position marked *stale* and the serving
   cell (`AT+CPSI?`), from which the server can estimate the position. While driving one
   every `CELL_FALLBACK_INTERVAL_SEC` (60 s) without a fix. With a fix the cell travels in one
   point every `CELL_WITH_FIX_INTERVAL_SEC` (30 min) and as soon as the country changes (checked
   once a minute): the server needs only the country, to download its cells of
   [OpenCelliD](../server/opencellid.md) before they are needed.

## Phones

Phones don't use this protocol: they send positions as JSON over HTTPS
(`POST /api/phones/positions`) with the upload token of the phone; every point can name the
vehicle of the user it's shared from (`vehicleId`).
