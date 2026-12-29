# SIM data usage

Values computed on the real frames (encoded with the encoder of the backend, which has the same
format as the firmware) and on the timings of the firmware. They count everything the SIM
sends and receives:

- for every frame of the tracker: masked WebSocket (6 B), TLS 1.2 record (29 B), TCP/IP (40 B)
  and the TCP ACK of the server (40 B), **115 B** on top of the frame;
- for every frame of the server: 111 B on top of the frame (the WebSocket of the server has no
  mask).

They are estimates, not measures on the modem: the carrier may count a few bytes more (TCP
options, retransmissions with poor coverage).

## Size of an upload

| Configuration | Frame | On the wire | Per driving hour |
| :--- | :---: | :---: | :---: |
| **`BATCH_SIZE 1`** (one frame per point) | 35 B | 150 B | ~119 KB |
| **`BATCH_SIZE 3`** (default) | 56 B | 171 B | **~50 KB** |
| **`BATCH_SIZE 6`** | 87 B | 202 B | ~34 KB |
| Confirmation of the server (`TELEMETRY_ACK`) | 20 B | 131 B | included above |

The driving hour is the worst case: a point every 5 seconds, when the adaptive sampling records
every sample (city, winding roads). On straight roads it records a point every 30 seconds and an
hour costs ~29 KB even with `BATCH_SIZE 3`. The confirmations are included: one every 50
seconds (every 8 frames with `BATCH_SIZE 1`), and they keep the connection alive instead of the
ping.

## Connections

Every connection costs **~6.7 KB**, almost all for TLS:

- TLS handshake ~5 KB, mostly the certificate chain of Let's Encrypt (RSA);
- DNS and TCP opening ~0.3 KB;
- switch to WebSocket ~0.6 KB;
- HELLO and ACK ~0.3 KB;
- closing ~0.5 KB.

The tracker connects at every ignition, at every heartbeat (every 4 hours), at every alarm and
when the network comes back. An attempt that fails before TLS costs a few hundred bytes.

## Usage profiles

- **A. Commuter**: 41 driving hours a month, 4 ignitions a day (120 a month)
- **B. Professional**: 84 driving hours a month, 6 ignitions a day (180)
- **C. Fleet / Taxi**: 208 driving hours a month (8 hours a day, 26 days), 20 ignitions a day
  (520)

Driving, with a point every 5 seconds:

| Profile | `BATCH_SIZE 1` | `BATCH_SIZE 3` | `BATCH_SIZE 6` |
| :--- | :---: | :---: | :---: |
| **A. Commuter** | 4.9 MB | **2.1 MB** | 1.4 MB |
| **B. Professional** | 10.0 MB | **4.2 MB** | 2.8 MB |
| **C. Fleet** | 24.8 MB | **10.5 MB** | 7.0 MB |

On top of these values:

| Item | Monthly usage |
| :--- | :---: |
| Ignitions (connection, parking point and its confirmation, ~6.9 KB) | ~0.8 MB (A) – 1.2 MB (B) – 3.6 MB (C) |
| Heartbeat every 4 hours (connection, point with the cell, confirmation, a ping while waiting for the fix, ~7.3 KB) | ~1.3 MB |
| Cell in the points with a fix (10 B, every 30 minutes of driving and when the country changes) | ~6 KB |
| Reconnections with poor coverage, 10 a day | ~2 MB |
| Alarms: ~8.7 KB each (connection, 7 points in 60 seconds, a confirmation per point). Worst case: a false alarm at the end of every pause (10 minutes) for the whole month, about 3,750 | up to ~33 MB |
| Alarms of the car's own anti-theft (`ALARM_INPUT_SENSE`, optional): ~10-15 KB each (connection, a point every 10 seconds while it sounds and for 60 seconds after, the end point), up to ~40 KB if it sounds for 15 minutes. No byte more without alarms: start and end travel in the events byte, the HELLO grows by 1 byte | ~0.1 MB with 10 alarms |
| Car carried away after an alarm: a point with its confirmation every 30 seconds, ~34 KB per hour, 6 hours at most | ~0.2 MB each |
| **Stolen car** (`THEFT`), parked: a connection every 15 minutes, ~29 KB per hour (half on the backup battery alone) | ~21 MB if it lasts all month |
| **Stolen car**, moving: an upload every 15 seconds, ~47 KB per hour with one point, ~53 KB with three | like ordinary driving |
| Alarm not delivered (no network or server): up to 5 more attempts, ~7 KB each when the server answers; at most 10 between two heartbeats (theoretical worst case, all month: ~13 MB) | ~35 KB per alarm |
| Daily update check (`AUTO_UPDATE 1`) | ~4 KB |
| A firmware update (image of ~1.15 MB with the headers) | ~1.3 MB |

Total with `BATCH_SIZE 3` and few alarms: **~4 MB** (A), **~7 MB** (B), **~15 MB** (C).

**Realistic worst case** (profile C, `BATCH_SIZE 1`, continuous false alarms, 10 reconnections
a day, a firmware update): **~66 MB/month**, below a **100 MB/month** SIM. With a theft open all month it reaches ~87 MB. A `LIVE` session
costs like `BATCH_SIZE 1`, ~120 KB per hour.

To use less:

- ECDSA certificate in Traefik (homelab-edge): the handshake drops to ~3 KB, a connection to
  ~4.5 KB;
- `BATCH_SIZE 6`;
- a longer `ALARM_COOLDOWN_SEC`, where false alarms are frequent.

## Optimizations

1. **Binary delta protocol**: 10-15 bytes per point, against the ~238 bytes of encrypted
   hex-encoded JSON of the first protocol.
2. **Batching**: the ~115 fixed bytes of every upload (WebSocket, TLS, TCP/IP, TCP ACK) are
   split among several points.
3. **A single write per WebSocket frame**: header and payload in the same TCP segment.
4. **Distance filter**: no points when parked or in a queue, except one every 5 minutes
   (`THRESHOLD_DISTANCE`, `STATIONARY_INTERVAL_SEC`).
5. **Adaptive sampling**: on straight roads a point every 30 seconds.
6. **Compact offline queue**: when the network is back up to 40 points per frame.
7. **Reconnection with exponential back-off** (5s → 2 min): with poor coverage attempts don't
   waste data.
8. **Grouped confirmations**: one every 50 seconds while driving, not one per frame. They arrive
   before the 60 seconds of the keep-alive, so the tracker sends no pings; the ping goes out
   only when the server is silent (Cloudflare closes idle WebSockets after 100s).
9. **Alarm limits**: delayed arming and a pause after every alarm.

Vehicles fed by the phone don't use the SIM of the tracker: the traffic is the phone's (~1 KB
every 15 seconds while driving, JSON over HTTPS).
