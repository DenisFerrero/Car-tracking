# Server installation

Requirements: a Linux server with Docker and Docker Compose (amd64 or arm64, also a Raspberry
Pi 4/5), a domain and, for the trackers, port 443 reachable from the Internet, forwarded by the router to the server.
The server needs **homelab-edge** (HTTPS entry, login with Authelia and lldap, shared database,
updates and copy of the backups off the server for every service): see [Start](#3-start).

## 1. Environment variables

Copy `.env.example` to `.env` and replace **all** the values. No secret goes in `.env`: they
are files, see [Secrets](#secrets).

| Variable | Meaning |
| :--- | :--- |
| `DOMAIN` | Public domain, e.g. *tracking.mydomain.com*: web app, trackers and return address of the login registered in Authelia |
| `HOMELAB_EDGE_DIR` | Folder of homelab-edge, relative to this one (default `../../../homelab-edge`) |
| `AUTH_HOST`, `USERS_HOST` | Login page (Authelia) and user management (lldap): the same as in the `.env` of homelab-edge |
| `OIDC_*` | [Login with Authelia](access.md#settings): groups, new login every `OIDC_REAUTH_DAYS` days, client secret |
| `POSTGRES_DB`, `POSTGRES_USER` | Database and [dedicated account](#database) of the backend in the shared database of homelab-edge (the password is a file of homelab-edge) |
| `POSTGRES_HOST`, `DATABASE_NETWORK` | Host and internal network of the shared database (default `homelab-db`) |
| `DATABASE_STATEMENT_TIMEOUT_MS`, `DATABASE_LOCK_TIMEOUT_MS`, `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` | [Limits of the connections](#connection-limits) to the database in milliseconds (default 30000, 10000, 60000; 0 = none) |
| `RETENTION_DAYS`, `SIM_BUDGET_MB`, `OFFLINE_AFTER_HOURS` | Data retention, SIM data plan (traffic chart), unreachable tracker alert |
| `SILENCE_TRIP_MINUTES`, `SILENCE_ALARM_MINUTES` | Minutes without an answer before the [silent tracker](../app/features.md#silent-tracker) alert, during a trip (default 15) and after an alarm (10) |
| `PHONE_RETENTION_DAYS` | Retention of the personal positions of the phones (default 30), shorter than the vehicles' |
| `TRUST_PROXY` | Proxy in front of the backend, the only one believed about the address of the caller (request limits, login attempts): names, IPs or networks separated by commas. Default `traefik`, the container of homelab-edge: change it only with another proxy, never to a whole shared network |
| `TIMEZONE` | Time zone of the days of the statistics and of the area schedules |
| `LOG_RETENTION_DAYS`, `LOG_SLOW_REQUEST_MS`, `LOG_SLOW_QUERY_MS` | [Platform log](logs.md): days kept (default 30), thresholds of a slow request and query |
| `BACKEND_MEMORY_LIMIT`, `BACKEND_HEAP_MB` | Maximum memory of the backend container (default `1g`, Docker units) and heap of Node in MB (default 768, about 3/4 of the limit): a bug or a heavy request don't take memory from the database on the same server |
| `GITHUB_REPO` | Firmware and app versions from the releases of the repository (`owner/name`); if the repository is renamed only this variable changes. Optional token in `secrets/github_token` |
| `FUEL_PRICES_URL` | Weekly average fuel prices of the Italian ministry (MASE); empty to disable |
| `FUEL_STATIONS_URL` | Folder of the fuel stations and their prices of the Italian ministry (MIMIT, open data, every morning), for the [nearby stations](../app/features.md#fuel-stations-and-prices); empty to disable |
| `GEOCODING_URL` | [Addresses](#addresses) instead of coordinates: the Photon of homelab-edge, `http://homelab-photon:2322`; empty (default) = coordinates only |
| `MAP_TILE_URL`, `MAP_ATTRIBUTION` | Map tiles (OpenStreetMap by default, see below) |
| `MAP_TILE_CACHE_DIR`, `MAP_TILE_CACHE_MB`, `MAP_TILE_RATE_LIMIT`, `MAP_TILE_DOWNLOAD_LIMIT` | [Cache of the tiles](#maps) on the server (by default in the volume `tiles`, 2048 MB, 600 tiles a minute per address, 300 downloaded a minute from the provider by the whole server); empty `MAP_TILE_CACHE_DIR` to turn it off |
| `OPENCELLID_MCC`, `OPENCELLID_AUTO_DAYS`, `CELL_GEOLOCATION_URL` | [Position estimated from the cell](opencellid.md) without a GNSS fix: countries of OpenCelliD always downloaded (default `222`, Italy), days the countries where the trackers have been are kept (90) and an API for the missing cells, e.g. `https://api.beacondb.net/v1/geolocate` |
| `DOCUMENTS_DIR` | Folder of the [documents](#documents) in the container (default `/documents`, that is `./documents` on the server); empty = off, and hidden in the app |
| `BACKEND_IMAGE` | Release image (`ghcr.io/<owner>/<repository>:1`, see [Start](#3-start) and [Updates](updates.md)); empty = built on the server |

Files with secrets (`.env`, `secrets/`, `firmware/secrets.h`, Android keystore) are excluded
from git.

### Maps

The app uses [flutter_map](https://github.com/fleaflet/flutter_map) (the Flutter counterpart of
Leaflet) with OpenStreetMap tiles: no key and no cost. Google Maps instead needs an API key tied
to a billing account.

The tiles go through the backend (`/api/tiles/{z}/{x}/{y}`): each one is downloaded once from
`MAP_TILE_URL` and kept in the volume `tiles` for the time the provider sets (`Cache-Control`),
then asked again; with the provider unreachable the old one is used. So the phones never
contact the provider (which doesn't see the addresses and positions of the users) and the
OpenStreetMap servers, meant for light use
([tile usage policy](https://operations.osmfoundation.org/policies/tiles/)), get one request per
tile instead of one per user. Above `MAP_TILE_CACHE_MB` the tiles that expire first are
deleted. The tiles already in the cache go to anyone; the missing ones are downloaded from the
provider only for a logged user or for the page of a [public link](../app/features.md) still
valid (its token goes with the request): a scanner without login can't make the server download
the whole map, which the OpenStreetMap policy forbids and which would get the server banned for
all the users. Limits: `MAP_TILE_RATE_LIMIT` tiles a minute per address, 5000 downloaded from the
provider a day per address (IPv6 by /64; above it the missing ones answer 429) and
`MAP_TILE_DOWNLOAD_LIMIT` downloaded a minute from the provider by the whole server (above it,
only the cached ones; going over ends up in the [platform log](logs.md)). With many users set a
compatible provider or your own tile server in `MAP_TILE_URL`; with an empty
`MAP_TILE_CACHE_DIR` the app asks `MAP_TILE_URL` directly.

### Addresses

Trips, trip log, live position, notifications and widget show the address ("Via Roma 12,
Torino") with the reverse geocoding of [Photon](https://github.com/komoot/photon) on
OpenStreetMap. The backend asks every point once (rounded to about 10 m, in the language of the
user) and keeps it in the database for `PHONE_RETENTION_DAYS` days (addresses too tell where one
has been); deleting a vehicle, a phone or an account deletes those of its points as well. When Photon doesn't answer the coordinates
stay. It is **optional**: without it car-tracking works the same with the coordinates, and the
positions of the cars never go to a public service.

Photon is a shared service of homelab-edge, also used by Travel Planner: it is turned on there
with the `geocoding` profile and the data of the country (guide *Ricerca dei luoghi* of
homelab-edge, `docs/geocoding.md`). Then in the `.env` of car-tracking:

```bash
GEOCODING_URL=http://homelab-photon:2322
```

and `docker compose up -d`. The backend reaches it from the `edge` network, which it is already
on. When Photon doesn't have the language of the user, the backend asks for it once and then uses
the local names. Another Photon of your own works the same: just its address in `GEOCODING_URL`.

### Position from the cell

Without a GNSS fix (garage, tunnel) the app shows a position *estimated from the cell* the
tracker is camped on. With a free account of [OpenCelliD](https://opencellid.org) and its token
in `secrets/opencellid_token` the backend downloads the cells of Italy (`OPENCELLID_MCC`) and of
the countries where the trackers go (`OPENCELLID_AUTO_DAYS`) and looks them up in its own
database: the cells seen by the trackers never leave the server. Setup, countries, checks and
resources: [Position from the cell](opencellid.md).

## Secrets

No secret is in `.env` or in the environment of the container: the environment of a container
can be read by anyone who sees the Docker API (the proxies and the monitoring of homelab-edge).
The backend reads them from files mounted read-only (`*_FILE`), one by one:

| File | Content |
| :--- | :--- |
| `secrets/crypto_master_key` | Secret (min 32 characters) the keys and pairing codes of the trackers derive from: `openssl rand -hex 32`. **Never change it**: if it changes, the trackers must be flashed again |
| `secrets/github_token` | Optional (empty file = none): *Settings → Developer settings → Fine-grained tokens*, access *Public repositories (read-only)*, no extra permissions; with a private repository *Contents: read* on that repository |
| `secrets/opencellid_token` | Optional (empty file = none): token of the [OpenCelliD](opencellid.md) account |
| `secrets/fcm_service_account.json` | Optional (empty file = none): key of the service account of the Firebase project, for the [push notifications](push.md) of the Android app |
| `secrets/google-services.json` | Optional (empty file = none): configuration of the Android app in the Firebase project ([push notifications](push.md)); not secret, but it stays with the other one |
| Database password | Generated by homelab-edge in `database/data/secrets/db_car_tracking`; the backend reads it from there |
| Authelia client secret | Generated by `kit/setup.sh` of homelab-edge in `kit/data/prod/secrets/oidc_client_car_tracking`; the backend reads it from there |

To create once, in the car-tracking folder (folder 700, files 644: the backend doesn't run as
root). Every file must exist, even empty, like the ones of homelab-edge (password of the
database and secret of the client): Docker doesn't create missing files (`create_host_path:
false` in the compose) and `docker compose up` stops with `bind source path does not exist` and
the path. Otherwise it would create an empty folder of root in their place, also among the
secrets of homelab-edge, to be deleted by hand before `kit/setup.sh` or `database.py setup`.
Docker Desktop on Windows creates the shared folders anyway: there it holds only for tests.

```sh
install -d -m 700 secrets
openssl rand -hex 32 > secrets/crypto_master_key
touch secrets/github_token secrets/opencellid_token
touch secrets/fcm_service_account.json secrets/google-services.json
chmod 644 secrets/*
```

Keep `secrets/crypto_master_key` in a password manager **off the server** too. The folder
`secrets/` also goes in the encrypted copy off the server of homelab-edge (field `backup` of
`edge/service.toml`).

The GitHub pipeline secrets (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) don't go in `.env`: see
[Releases and pipeline](../development/releases.md#secrets-and-variables).

## Documents

The [documents and receipts](../app/features.md#documents-and-receipts) of the vehicles are kept
encrypted in `documents/`, beside the compose. To create once, for the user of the backend (uid 1000):

```sh
sudo install -d -o 1000 -g 1000 -m 700 documents
```

If it's missing Docker creates it as root: the server starts anyway, but the documents stay off and
the [platform log](logs.md) says so. Fix the owner (`sudo chown 1000:1000 documents`) and restart the
backend. This folder goes in the [copy off the server](backup.md#copy-off-the-server) too.

## 2. Exposure: a single port on the router

The backend must be reachable over HTTPS on a real domain: Authelia needs it, and so does the
tracker, which connects to `wss://<domain>/tracker`.

1. The domains (DNS `A`/`AAAA` records of `DOMAIN`, `AUTH_HOST` and `USERS_HOST`) point to
   the public IP of the home; with a dynamic IP use a dynamic DNS service.
2. On the router forward **only TCP port 443** to the IP of the server. Port 80 only
   redirects to HTTPS and can stay closed.
3. Traefik gets the Let's Encrypt certificates with the **TLS-ALPN** challenge on 443 and
   renews them by itself. TLS 1.2+ with only the ECDHE GCM/ChaCha20 suites (`modern@file` of
   homelab-edge) and no read timeout: fine for the modems of the trackers (A7670, mbedTLS of the
   ESP32), which keep the connection open.

Only 443 is exposed: the tracker authenticates with its key on every frame, people go through
Authelia (password and passkey or authenticator app); Traefik and the backend rate-limit
requests per address.

## 3. Start

Traefik, Authelia, lldap, the database and the updates belong to **homelab-edge**, shared by
every service of the server (Travel Planner, Immich…). It lives in its own repository, next to
car-tracking: `/srv/homelab-edge` and `/srv/car-tracking/workspace/car-tracking` (the folder its
`services.toml` reads with `optional_include`; homelab-edge elsewhere: `HOMELAB_EDGE_DIR`).

1. homelab-edge installed as in its guide (*Installazione*): `CAR_TRACKING_HOST` in its `.env`
   (the same value as `DOMAIN`), then `kit/setup.sh` (Authelia client `car-tracking`, groups
   `car-tracking` and `car-tracking-admin` in lldap, first administrator in every group) and
   `python3 database/database.py setup` (database `car_tracking`, see [Database](#database)).
   When homelab-edge is already there for other services, add `CAR_TRACKING_HOST` and run the
   two commands again.
2. In the `.env` of car-tracking `AUTH_HOST` and `USERS_HOST` as in homelab-edge; the files of
   [Secrets](#secrets).
3. Start with the release image, already built for amd64 and arm64: in `.env`
   `BACKEND_IMAGE=ghcr.io/<owner>/<repository>:1` (the major version of the latest release, see
   [Updates](updates.md)), then

    ```sh
    docker compose pull backend
    docker compose up -d
    ```

    The Watchtower of homelab-edge updates it by itself every night. The backend joins the
    external networks `edge` and `homelab-db` and reads from homelab-edge the client secret
    (`kit/data/prod/secrets/oidc_client_car_tracking`), the database password
    (`database/data/secrets/db_car_tracking`) and the state of the backups
    (`database/backups/car_tracking`).

!!! note "Building on the server"
    With an empty `BACKEND_IMAGE`, `docker compose up -d --build` builds the image on the server,
    Flutter web app included: only for a version not released yet or modified, and the updates
    are then done by hand the same way. The Flutter build asks for a few GB of memory: on a
    **Raspberry Pi** (2-4 GB, with the database next to it) it risks running out of it. There
    always use the release image, or build on another machine.

The backend container is hardened: no Linux capabilities (`cap_drop: ALL`), no privileges to
gain (`no-new-privileges`), read-only file system but the volume of the tiles and an in-memory
`/tmp`.

The monitoring of homelab-edge checks the backend's `/healthz` every minute (field `health` of
`edge/service.toml`, `python3 monitoring/monitor.py setup` of homelab-edge): when it doesn't
answer it emails the members of `car-tracking-admin` in lldap. It also emails when a container
of the project is unhealthy or keeps restarting, and when the nightly backup or the integrity
check of the database fail ([Backup](backup.md)).

### Database

The backend uses a **dedicated account** (`POSTGRES_USER`, default `car_tracking`):
owner of the `POSTGRES_DB` database only, not a superuser, and no other account of the server
can open that database. No car-tracking service uses the superuser.

Database and account are created by homelab-edge in its shared PostgreSQL (`timescaledb-ha`),
which also hosts Travel Planner with its own account. In homelab-edge `databases.toml` declares
`car_tracking` with the extensions `timescaledb`, `citext` and `pg_stat_statements` (the backend
can reset its statistics for the [slow queries](logs.md)) and `service = "car-tracking"` (the
alerts of the [backup](backup.md) go to the administrators of car-tracking too).
`python3 database/database.py setup` prepares it and the password is in
`database/data/secrets/db_car_tracking`, mounted in the backend as a file.

The CI and the tests use the same TimescaleDB version as the database of homelab-edge
(`timescaledb-ha:pg17.12-ts2.32.2`, extension 2.32.2).

#### Connection limits

The backend opens at most 10 connections to the database. A heavy request (dashboards, summaries,
statistics of a day) uses at most 3 at a time, so the trackers and `/healthz` always find room.
So that a slow or blocked query can't hold them all, every connection starts with three limits
(parameters of the session):

| Variable | Default | Parameter | Over the limit |
| :--- | :--- | :--- | :--- |
| `DATABASE_STATEMENT_TIMEOUT_MS` | 30000 | `statement_timeout` | The statement is canceled: the request answers `504` (`timeout`) and the app shows *The server took too long* |
| `DATABASE_LOCK_TIMEOUT_MS` | 10000 | `lock_timeout` | Data busy (a removal, a maintenance): `503` with `Retry-After: 10`, as with the database unreachable |
| `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` | 60000 | `idle_in_transaction_session_timeout` | A transaction left open doing nothing: the database closes the connection. The backend never waits for the network or the user inside a transaction |

`0` removes a limit. The stopped requests go to the [platform log](logs.md) as errors, by route.
The PostgreSQL of homelab-edge also closes the transactions idle for 10 minutes, for every
database.

The legitimate long operations raise the limits only for themselves, in their own transaction
(`SET LOCAL`); the waits for a lock count in their limit:

| Operation | Limit of a statement |
| :--- | :--- |
| Migrations at startup, also the wait for another instance applying them | none |
| Retention policies at startup | 10 minutes |
| Removal of a device or of an account, pairing of a tracker in an existing vehicle (they delete the history on the compressed chunks) | 10 minutes |
| Periodic jobs: positions of the phones past `PHONE_RETENTION_DAYS`, search of the days to summarize | 10 minutes |
| *Export my data* (up to 200,000 positions per device): the rest of the data in a single snapshot, the positions in pages of 5000 while the file downloads | 10 minutes per statement |
| Import of a country of [OpenCelliD](opencellid.md): the `COPY` lasts as long as the download (30 minutes at most) | 45 minutes |
| Update of the cells already known and deletion of the countries no longer used | 10 minutes |
| Compaction of the table of OpenCelliD (`VACUUM FULL`, on a connection of its own) | 10 minutes, with the normal `lock_timeout`: if a long read blocks it, it gives up until the next import instead of making the lookups of the cells wait |

The other requests (history, statistics and export up to 93 days, dashboards) stay within the
limits: over 30 seconds they answer `504` and a shorter period helps. The exports (GPX, CSV,
*Export my data*) read the positions in pages and send them as they go: the memory of the
backend stays that of one page.

### After the start

The image contains the Flutter web app and serves it from the backend itself. Database
migrations are applied at startup. The first administrator enters with **Log in** (Authelia
page) and registers a passkey from **Account → Password and passkeys**.

`GET /healthz` answers `200 {"ok": true, "database": true}` only if the database answers
within 3 seconds, `503` otherwise: the container healthcheck and any external monitoring
(e.g. Uptime Kuma) use it. While the database can't be reached (stopped, restarting or
starting) the API calls answer `503` with `Retry-After: 10` too and the app shows *Service
temporarily unavailable*; the backend reconnects by itself as soon as the database is back,
without restarts. At startup, if the database doesn't answer yet (server just restarted, the
PostgreSQL of homelab-edge still starting), the backend tries again for 2 minutes with growing
pauses before exiting; the healthcheck of the container allows 3 minutes at startup.

The periodic jobs (every 10 minutes, the hourly part every hour) run one step at a time: a step
that fails goes to the [platform log](logs.md) and the next ones run anyway; a run still going
when the next one is due (for example the first summary of 400 days) makes that turn skip
instead of overlapping.

## 4. Users and access

- No public sign-up: users are created in **lldap** (`https://USERS_HOST`) and put in the
  `car-tracking` group; administrators in `car-tracking-admin` too. Details in
  [Login with Authelia](access.md).
- Login on Authelia with password and **passkey** (fingerprint/face, also synced on
  Google/Apple) or authenticator app: the second factor is mandatory.
- Forgotten password: *Reset password* on the Authelia page (email from `SMTP_*` of
  homelab-edge).
- Each user sees only their own devices and those shared with them. The administrator
  manages users but doesn't see their devices.
- **Language**: Italian and English, chosen from the phone or the browser at the first login
  and saved with the account; notifications are in the user's language too.

## 5. First tracker

Provisioning (key of the tracker, label with the QR code) is described in
[Firmware](../firmware/index.md#provisioning). The user then adds the tracker from **Devices →
Add** with the guided procedure.
