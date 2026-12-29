# Development environment and tests

The backend needs **Node.js 26** (`engines`, LTS). With another local version use the
`node:26` container.

```bash
# Database
docker run -d --name ct-db -p 5432:5432 -e POSTGRES_PASSWORD=dev timescale/timescaledb:2.32.2-pg17 postgres -c shared_preload_libraries=timescaledb,pg_stat_statements

# Authelia, lldap and Mailpit for development (homelab-edge cloned next to the car-tracking
# folder): https://127.0.0.1:9091, users amministratore / bea / ospite with password
# travelplanner-dev, email on http://localhost:8026
bash ../../../homelab-edge/kit/dev.sh

# Backend (reads ../.env: DATABASE_URL, CRYPTO_MASTER_KEY, PUBLIC_URL=http://localhost:4000,
# OIDC_ISSUER=https://127.0.0.1:9091,
# OIDC_CA_FILE=../../../../homelab-edge/kit/data/dev/secrets/tls.crt,
# OIDC_CLIENT_SECRET_FILE=../../../../homelab-edge/kit/data/dev/secrets/oidc_client_car_tracking)
cd backend && npm ci
npm run dev

# App (web on http://localhost:8080, API on the local backend)
cd app && flutter run -d web-server --web-port 8080 --dart-define=API_URL=http://localhost:4000
```

The return address registered in the development Authelia is
`http://localhost:4000/api/auth/oidc/callback`: login works with the app served by the backend
(`flutter build web --no-web-resources-cdn` and `WEB_ROOT=../app/build/web`, then http://localhost:4000). With an
`http://` `PUBLIC_URL` cookies aren't `Secure`. Authelia uses a self-signed certificate: the
backend accepts it only with `OIDC_CA_FILE`, which is refused in production. The same
development Authelia (same cookie on 127.0.0.1) serves the other projects of homelab-edge too
(its `services.toml` reads `edge/service.toml` with `optional_include`):
`DEV_POLICY=two_factor` to try the passkeys.

## Database migrations

Migrations (`backend/migrations/NNN_name.sql`) run at startup, each in a transaction, and must
be **additive**: they upgrade an existing database without losing or changing data. Tables,
nullable or defaulted columns, indexes and wider constraints are added; tables and columns are
never dropped or renamed, types never changed and rows never updated or deleted. The only
exception, on purpose: dropping tables and columns no code reads any more, with the
`-- additive:` note and their name in `DROPPED` of `scripts/check-upgrade.ts`. Two checks, in
the CI too:

- **lint** (`src/migrations.test.ts`, with the backend tests): refuses `DROP`, `RENAME`,
  `ALTER ... TYPE`, `SET NOT NULL`, `TRUNCATE`, `DELETE`, `UPDATE`, new constraints and unique
  indexes on existing tables, `NOT NULL` columns without a default. A statement that stays
  additive (e.g. a `CHECK` widened with drop and add) is marked with a comment
  `-- additive: <reason>` on the line before; tables created in the same file are free;
- **upgrade check**: `npm run check-upgrade [ref]` creates the schema of the previous version
  (the latest release before the commit and, when that is a pre-release, the latest stable one
  too; or the ref given) with its test data, applies the new migrations (twice:
  the second must do nothing) and compares every row and column from before. It uses
  `UPGRADE_DATABASE_URL` (a name ending in `_upgrade`) or starts a TimescaleDB container on
  port 55434 by itself, used with the account of the backend (not a superuser) as in
  production.

## Simulating a tracker

Without hardware, the simulator uses the same binary protocol as the firmware:

```bash
cd backend && npm run simulate -- 356938035643809 ws://localhost:4000/tracker 30
```

It registers the device (HELLO → ACK), sends a short route in batches, with a harsh braking and
a harsh turn as the accelerometer marks them, and stays connected to receive commands, printing
the bytes sent. With `--crash` at the end, a hit while parked follows the route (notification
*Possible crash*). To see it in the app, add it with the code printed
by `npm run provision -- 356938035643809`.

## Tests

```bash
# Backend: end-to-end tests on a dedicated empty database (the schema is emptied), with the
# account of the backend as in production: owner of the database, not a superuser
docker run -d --name ct-test-db -p 55432:5432 -e POSTGRES_PASSWORD=test timescale/timescaledb:2.32.2-pg17 postgres -c shared_preload_libraries=timescaledb,pg_stat_statements
cd backend
docker exec -i ct-test-db psql -h 127.0.0.1 -U postgres -v owner=car_tracking -v password=test -v database=ct_test -f - < scripts/owner-database.sql
npm run typecheck
TEST_DATABASE_URL=postgres://car_tracking:test@localhost:55432/ct_test npm run test:coverage   # 98% line threshold

# App: static analysis, widget tests on the whole app (simulated backend and WebSocket)
cd app && flutter analyze && flutter test --coverage && python tool/coverage.py 98
```

`scripts/owner-database.sql` repeats the steps of `database.py setup` of homelab-edge (a
`NOSUPERUSER` account owning only the database, extensions created by the superuser): tests,
CI, end-to-end tests and upgrade check run with that account, so a migration that needs more
privileges fails there and not on the server. The extensions stay the same as
`[databases.car_tracking]` of `databases.toml`.

The backend tests start the real server (HTTP, app and tracker WebSockets) with a simulated
tracker, a fake OpenID Connect provider (`src/test/oidc-provider.ts`: signature, key
rotation, userinfo, errors) and a fake server for the cells. The app tests run on the real
router with simulated backend, realtime channel, login browser and map tiles. The
app coverage excludes generated code (`lib/l10n`) and code that runs only on a device or in
the browser (`main.dart`, `phone_service.dart`, `ws_connect_*`, `login_browser_io` / `_web`).

Firmware ↔ backend cross test (the same C++ encoder as the firmware, built on the PC with g++
and mbedtls, package `libmbedtls-dev`, decoded by the TypeScript code of the backend; on
Windows in a container, e.g. `node:26-bookworm`):

```bash
g++ -o protocol_test firmware/test/protocol_test.cpp firmware/protocol.cpp firmware/chacha_poly.cpp \
  firmware/signature.cpp -lmbedcrypto
node firmware/test/cross-check.ts ./protocol_test
# Adaptive sampling, NMEA and AT+CPSI parsers, signature of the images (vector made with openssl)
g++ -o units_test firmware/test/units_test.cpp firmware/track_filter.cpp firmware/driving_events.cpp firmware/nmea.cpp firmware/cell.cpp \
  firmware/signature.cpp -lmbedcrypto && ./units_test
```

Firmware build with every option on or with the LilyGO library, without changing
`configurations.h` (the `firmware/test/config_*.h` files override the settings):

```bash
arduino-cli compile --fqbn esp32:esp32:esp32:PartitionScheme=min_spiffs firmware \
  --build-property "compiler.cpp.extra_flags=-DCT_CONFIG_OVERRIDE=\"test/config_full.h\""
arduino-cli compile --fqbn esp32:esp32:esp32 firmware --library <LilyGo-Modem-Series>/lib/TinyGSM \
  --build-property "compiler.cpp.extra_flags=-DCT_CONFIG_OVERRIDE=\"test/config_lilygo.h\""
```

## End-to-end tests on the web

`e2e/run.sh` tries the web app as a person uses it: it builds the image of the backend (backend
and web app, as the release), starts a TimescaleDB and a fake OpenID Connect provider in place
of Authelia (same image, a page with one button per user) and runs Playwright (Chromium,
official image) on the same Docker network. The scenarios, one file per topic in
`e2e/tests/`:

- **platform** (`platform.spec.ts`): login of the administrator and page reloaded (the
  one-time code doesn't stay in the address); vehicle without a tracker; two full tanks and
  the real consumption; polygon area drawn on the map; monthly summary; temporary link to the
  position opened from another browser without an account and revoked; logout, user without
  the group refused and user of the group brought back to the page asked;
- **tracker** (`tracker.spec.ts`): a simulated tracker with the binary protocol of the
  firmware (`e2e/tests/tracker.ts`, encrypted with the key of its IMEI) added with IMEI and
  pairing code, followed in real time; then the alerts of a drive: speed, hours, arrival in an
  area, parking suggested at ignition off, car alarm; the driving style of a trip (harsh
  manoeuvres) and a crash;
- **sharing** (`sharing.spec.ts`): two people in two browsers become friends with the personal
  code, the device shared view only is seen in real time, the API refuses the rest, the
  revocation takes it away from the open page;
- **phone** (`phone.spec.ts`): the positions uploaded with the token of the phone go to the
  vehicle or to the person, a wrong token is refused, getting out of the car suggests the
  parking;
- **administration** (`admin.spec.ts`): state of the backups (the files of homelab-edge
  created by `run.sh`), users, a user blocked and unblocked, the platform log without the
  address of the client;
- **stolen car** (`theft.spec.ts`): theft declared, command to the tracker, link for the police
  without an account, report, car found;
- **documents** (`documents.spec.ts`): an expense with its receipt, the registration with its
  preview, files only for the owner;
- **English** (`english.spec.ts`): the language chosen in the account, numbers and amounts the
  English way, no Italian text left on the main pages;
- **restarts** (`restart.spec.ts`, last): the database and then the backend restarted with a
  page open and a tracker connected; the session stays valid, page and tracker connect again
  by themselves, the data are there. `run.sh` restarts the containers when the tests ask (a
  file in `e2e/control/`) and, the same way, makes their trackers result installed two hours ago:
  the points of before the pairing are discarded.

The maps use tiles of the backend itself (no requests to the OSM servers).

```sh
sh e2e/run.sh                                         # builds the image and tests
E2E_IMAGE=ct-e2e:local sh e2e/run.sh                  # image already built
E2E_IMAGE=ct-e2e:local sh e2e/run.sh tests/tracker.spec.ts   # only some tests
E2E_IMAGE=ct-e2e:local E2E_WEB=app/build/web sh e2e/run.sh   # web app of a local flutter build
```

Flutter draws on a canvas: the tests turn on the semantics (the accessibility tree gives the
DOM texts, buttons and fields) and look for the elements by role and label, with the Italian
(and English) texts read from `app/lib/l10n/app_it.arb` (`app_en.arb`). Screenshots and traces
of the failed tests in `e2e/results/`, report in `e2e/report/`; the CI attaches them to the
`e2e` job.


### Login with the real Authelia

`e2e/authelia/run.sh` (by hand, not in the CI) tries the login with the development Authelia in
the Chrome installed on the PC (Playwright, `channel: "chrome"`): it starts `kit/dev.sh` of
homelab-edge (next to the car-tracking folder or in `HOMELAB_EDGE_DIR`), a
TimescaleDB on port 55433 and the backend on http://localhost:4000 with the web app of
`app/build/web`. Scenarios: user of the group (`bea`) not administrator and page reloaded,
administrator from the `car-tracking-admin` group, user without the group (`ospite`) refused,
new login with `fresh=1` that makes Authelia ask for the password again.

```sh
cd app && flutter build web --no-web-resources-cdn && cd ..
sh e2e/authelia/run.sh
```

## Load test

`npm run load` (in `backend/`) fills a database with trackers, users and history, then keeps
the trackers connected (HELLO → ACK, positions in batches) and has the users use the app
(devices, positions, trips, statistics, coverage, trends, deadlines, refuels, costs, parking,
monthly summary, dashboards, realtime channel open); at the end it prints for every page
count, errors by HTTP status, p50 / p95 / p99 / max and the heaviest queries of `pg_stat_statements`. It refuses non-local addresses
without `--allow-remote`; `--cleanup` deletes the data of the test.

```sh
# Dedicated database and backend (never the production ones)
DATABASE_URL=postgres://... CRYPTO_MASTER_KEY=... npm run load -- --trackers 200 --users 40 --days 90 --minutes 12
npm run load -- --skip-seed --minutes 3                # again, on the same data
```

Result with the backend on 1 CPU / 512 MB and TimescaleDB on 2 CPUs / 2 GB, 200 trackers, 40
users, 90 days of history (10 million positions; the compressed chunks go from 645 to 79 MB,
974 MB in all with the last 14 days uncompressed): about 19
requests per second with no errors, p95 under 100 ms for every page (30-day dashboard 95 ms,
coverage 60 ms, the rest under 35 ms).

What it found and fixed:

- **Latest position of the devices**: a `DISTINCT ON` decompressed every chunk of the period
  (36 ms); now a `LATERAL` with `ORDER BY time DESC LIMIT 1` per device reads only the newest
  chunk (0.4 ms). Same pattern for the data export.
- **Cleanup of the positions of the phones**: with a subquery on the ids TimescaleDB
  decompressed every compressed chunk to look for them, went over the limit of 100,000 rows
  and the hourly job stopped there (expired sessions and invites never cleaned). Now the ids
  are constants and the deletes in compressed chunks (cleanup, device removed, tracker paired
  in a vehicle) lift the limit only in their own transaction.

## Screenshots to check the interface

`app/screenshots/screens_test.dart` opens the main pages with the test data (real fonts, Android
phone size and a 1280×800 desktop browser with the navigation rail, light and dark theme;
the `d*` files are the desktop ones) and saves them as images in `app/screenshots/out/` (not in git);
maps show fake tiles, no network:

```sh
cd app && flutter test screenshots --update-goldens
```

## Documentation

```sh
pip install -r docs/requirements.txt
mkdocs serve          # http://127.0.0.1:8000, Italian and English (/en/)
```

Every page has the Italian version (`page.md`) and the English one (`page.en.md`): update
them together. `mkdocs build --strict` fails on broken links or pages missing from the
navigation.
