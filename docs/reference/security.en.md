# Security

- **Key per device**: `HMAC-SHA256(crypto_master_key, IMEI)`. The key extracted from a tracker
  doesn't allow forging the data of the others.
- **TLS** up to the proxy (`wss://`, verified certificate), on top of the end-to-end
  encryption of the frames.
- **Unique nonces**: persistent counter + timestamp + direction (uplink/downlink). The
  downlink counter is shared by ACKs, telemetry confirmations and commands; the tracker drops
  commands with a counter that doesn't grow and takes the time backwards only from the answers
  that carry the counter of one of its frames of the current connection.
- **No plaintext fallback**: unauthenticated frames are dropped.
- **Signed firmware**: the release pipeline signs every image (ECDSA P-256 over variant,
  version and SHA-256, file `firmware-<variant>.bin.sig`); the server keeps it and sends it in
  the `FW_OFFER_SIGNED` offer. The trackers built with the public key install only images with
  a valid signature for their variant, and only versions newer than their own: whoever controls
  the server or the database can't run a firmware of their own, nor take the tracker back to an
  old release or install the image of another board on it
  ([Signed firmware](../firmware/signing.md#no-going-back-to-old-versions)). Flash encryption and Secure Boot of the ESP32
  (against whoever holds the tracker) are described but not active:
  [Flash encryption](../firmware/flash-encryption.md).
- **Replay**: a repeated frame produces the same points, ignored by the `(device_id, time)`
  primary key. The same for the points the tracker sends again when a confirmation is lost:
  they are confirmed again, without counting as failed attempts.
- **Tracker gateway**: no password, the key is the credential: the first frame must be a HELLO
  authenticated with the key of its IMEI, otherwise the connection is closed and the attempt
  counted. Then only TELEMETRY, COMMAND_RESULT and UPDATE_CHECK with the id of the
  authenticated device are accepted (any other frame closes the connection); frames of at most
  1 KB, bounded queue with backpressure (past 32 frames or 32 KB waiting the server stops
  reading until the queue drains), a single connection per tracker (the new one replaces the
  old one). The frames received on an authenticated connection are saved even when the
  connection closes before their turn (the tracker closes right after the last batch with the
  engine off; at shutdown the server waits for them up to 5 s); after the close no HELLO is
  processed and nothing is sent to the tracker. The confirmation (`TELEMETRY_ACK`) leaves only
  after the database write: until then the tracker keeps the points; a frame that can't be
  saved stops the confirmations and closes the connection.
- **Web and app**: login with [Authelia](../server/access.md) (OpenID Connect, code with PKCE,
  confidential client, id_token checked for signature, `iss`, `aud`, `nonce`), password and
  mandatory second factor (passkey or TOTP) managed by Authelia and lldap; groups read at
  every login, a new login every `OIDC_REAUTH_DAYS` days, immediate block from the
  administration. The app only gets a 2-minute one-time code bound to its verifier (another
  app intercepting `cartracking://auth` can't use it). **Known limit**: a malicious app installed on
  the phone can register the same `cartracking://` address and start a login itself, posing as the
  app. Ruling it out needs a fixed domain verified by Android, while the same APK works with any
  server: install only apps you trust and close a login request you didn't start. Opaque sessions
  (only the hash in the database): `HttpOnly`/`Secure`/`SameSite=Strict` cookies with an Origin
  check in the browser, bearer token in the app. Strict CSP, HSTS. Every API checks access to
  the single device (404 for other people's) and realtime reaches only the users of the
  device. Session, administrator role (every route under `/api/admin`, whatever file declares
  it) and rate limits are decided on the route found by the router, never on the raw address
  of the request: the router decodes the path, so `/%61pi/admin/...` reaches the route of
  `/api/admin/...` with all its checks.
- **Sensitive actions**: pausing the antitheft, removing the contact or the repetition of the alarms,
  places without network, turning alarms and alerts off or making them less
  strict, areas with notifications deleted, moved or silenced, removing a vehicle or its tracker,
  shares (new, changed, removed or left, also by removing a friend), public links, closing other sessions, moving the
  tracker, installing a firmware, turning push notifications off and deleting the account (from
  the administration also blocking or deleting a user and deleting a firmware) need an authentication at
  Authelia of the last 15 minutes (`step_up_required`): the app has the user log in again, with
  the second factor. What counts is the time of the real authentication (`auth_time` of the
  id_token), not of the session: a silent login, with Authelia still remembering the user,
  isn't recent. A stolen session (a phone left unlocked, a copied token) can't turn off the
  protection of the car, close the session of the owner (and with it the alarms on their phone)
  or give its position to others. On the phone the app can also ask for the fingerprint or the
  PIN when it opens. The exception is the **renewal** of the push subscription, which the app
  does by itself when Google changes the address of the phone: it stays free, but with a login
  that isn't recent the old address gets the notice *Notifications moved to another device*.
- **Alarms without an answer**: the contact can only be chosen among the people who already see the
  car, and stops being one with the share. Only the owner and a contact already told can press
  *Seen it*, without a recent login because it is urgent: a stolen session can therefore close an
  alarm, but not prevent its first notification, and a contact who had been told learns who
  answered.
- **Stolen car**: reporting the theft doesn't need a recent login; closing it, moving the start of the route
  back and creating the link do: whoever holds the owner's phone can't make the tracker stop. While the theft
  is open the tracker can't be moved or removed and the anti-theft pause is refused, by the firmware too. The
  link for the police lasts 72 hours at most, shows the plate and the route only from the start chosen, never
  the IMEI or the chassis number, and ends with the theft. The report is a file without scripts or external
  resources: opening it tells nobody.
- **End of a session**: logout, closing it from **Account → Sessions**, closing the other
  sessions and blocking also close its realtime channel at once; expiry and no login for
  `OIDC_REAUTH_DAYS` days (user removed from the group in lldap) close it within 30 seconds.
  Push notifications go only to the devices of sessions still valid.
- **New login**: every login while the user has other open sessions sends them a notification
  (browser and system, web or app): a login that isn't theirs shows up at once and can be ended
  from **Account → Sessions**.
- **Documents of the vehicles**: every file is encrypted with its own key (AES-256-GCM), saved in the
  database encrypted in turn with a key derived from `crypto_master_key`: the folder alone, or the
  database alone, isn't enough to read them. Deleting a document deletes its key. The type comes from
  the content (JPEG, PNG, WebP, PDF), never from the name; the file is only sent as a download, never
  cached (`no-store`, `nosniff`, CSP `sandbox`) and only to the owner, anyone else gets 404.
- **Push notifications**: the server encrypts the text for the single phone (AES-256-GCM, key
  generated by the app) or browser (Web Push, RFC 8291): Google and the push services of the
  browsers only see that a message arrives. Web subscriptions accepted only towards the known
  push services, bound to the session (closed with it), addresses never in the logs. See
  [Push notifications](../server/push.md).
- **Temporary links to the position**: tokens of 32 random bytes, only their hash in the
  database; 1-24 hours long, at most 5 active per device, revocable. The public page reads
  only name, color, kind and latest position (no history, IMEI or account) with a rate limit
  of its own; links expired, revoked, unknown or of a blocked user all answer 404.
- **Phones**: positions are uploaded with an upload token valid only for that phone, renewed
  at every start of the sharing, cancelled when the session that asked for it is closed or the
  user is blocked, and kept in the encrypted storage of the system (as the
  session); the app is excluded from the Android backups and from the transfer to a new phone,
  queue of the positions included. A fix can name only a vehicle owned by the owner of the
  phone, others are skipped.
- **Server without encryption**: when the address typed in the Android app starts with `http://`, the
  app warns that login and positions would travel in clear and asks for a confirmation.
- **Transport**: REST over HTTPS (HTTP/2 via Traefik, compression) for requests and a single
  WebSocket (`/api/live`) for realtime: positions, state, commands, notifications, shares
  granted or revoked. Less latency and overhead than polling, and no extra protocols to
  protect.
- **Validation**: every call (body, query, parameters and WebSocket messages) is validated
  with *strict* zod schemas: unknown fields, wrong types and out-of-range values are rejected
  with 400 before reaching the logic.
- **Logs**: tokens and cookies never end up in the logs; the [platform log](../server/logs.md)
  (errors and slowness, 30 days, administrators only) holds no bodies, query strings, IPs,
  emails or users, and requests appear only as their route pattern.
- **Rate limits and DoS**: global per-IP limit (`RATE_LIMIT`, 300/min) on the API requests,
  applied **before** authentication, so anonymous requests and fake tokens consume it too
  (the files of the web app, which never touch the database, do not count); tight limits on
  login and friend codes (`AUTH_RATE_LIMIT`; codes have 50 random bits); Authelia has its
  own limits on failed attempts. Body of at most 64 KB, request and connection timeouts, a limit of realtime
  connections per user, `__proto__`/`constructor` rejected in JSON. In front, Traefik limits
  requests per second and concurrent requests per IP (40; not the map tiles, asked by the dozen
  at once, nor the WebSockets of `/api/live`, which stay open), and separately connections to
  `/tracker` (10/min per IP); the gateway accepts 30 connections a minute per IP and bans for
  30 minutes whoever sends 10 invalid HELLOs. In the limits of the backend an IPv6 address
  counts by its /64 (the block of one subscriber). Connections waiting for their HELLO have
  places of their own (200 in all, 10 per address, 10 seconds at most each): they don't take
  the places of the 1000 authenticated trackers, and a tracker above that limit is refused with
  1013 (try again later) without counting as a failed attempt. WebSocket messages of 8 KB at
  most; on `/tracker` one above 2 KB ends the connection (the frames of the firmware reach 480
  bytes).
- **Secrets and container**: master key, database password and tokens in files mounted
  read-only, never in `.env` or in environment variables (which the containers with access to the
  Docker API can read) ([Secrets](../server/install.md#secrets)). The backend runs as a non-root
  user, without Linux capabilities, without privileges to gain and with a read-only file system.
- **Privacy towards third parties**: the map tiles go through the cache of the server (the
  provider doesn't see the addresses of the users nor the areas they look at; the missing ones
  are downloaded only for a session or a valid public link, with a cap a minute for the whole
  server and one of 5000 a day per address, 429 above it; cached tiles always served) and the position
  from the cells is looked up in a copy of OpenCelliD on the server. The web app asks Google for
  nothing: its fonts are in the app; only the cells it doesn't
  know go, if configured, to an external API ([Maps](../server/install.md#maps),
  [Position from the cell](../server/opencellid.md)).
- **Database**: the backend with a dedicated account, owner of the database of the application
  only, not a superuser and the only one that can open it (on the shared database of
  homelab-edge); its superuser only creates it, makes the backups and restores them
  ([Database](../server/install.md#database), [Backup](../server/backup.md)).
  TimescaleDB hypertables compressed after 7 days, retention `RETENTION_DAYS`
  (`PHONE_RETENTION_DAYS` for the personal positions of phones). The hypertables
  (`positions`, `traffic`) have no foreign key to `devices`: creating a new chunk would add the
  key trigger, locking `devices` and deadlocking with command delivery. The backend cleans the
  data up when a device is removed.
- **Dependencies**: exact versions published at least 14 days earlier, transitive ones too
  (`overrides` in `backend/package.json`, `dependency_overrides` in `app/pubspec.yaml`), with
  no known vulnerabilities (`npm audit` of every severity in CI, but dated exceptions waiting
  for the 14 days of a fix; OSV). The `.dockerignore` keeps secrets, `.env` and
  database data out of the build context.
