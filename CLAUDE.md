# Car Tracking: project rules

GPS tracker for cars (ESP32 firmware), Node.js backend, Flutter app (Android + web) and a
bilingual documentation site. Full documentation: `docs/` (published on GitHub Pages).

## General rules

- Talk to the maintainer in **Italian**. Code, comments and commit messages in English.
- The app and the documentation are **bilingual, Italian and English**: every user-facing text
  and every doc page exists in both languages.
- **Dependencies**: exact versions published at least **14 days** earlier, with no known
  issues or vulnerabilities, transitive ones included (`overrides`, `dependency_overrides`).
  GitHub Actions pinned by commit SHA with the version in a comment.
- Everything **open source and free of charge**: no paid services or licenses (maps on
  OpenStreetMap via flutter_map, no Google Maps keys). One exception, chosen by the
  maintainer: **Firebase Cloud Messaging** for the push notifications of the Android app
  (free; `firebase_core`/`firebase_messaging` and Google Play services on the phone).
- **No public sign-up**: users are added only by the administrator.
- **SIM budget**: 200 MB/month at most; measure the bytes on the wire for any firmware or
  protocol change.
- Never touch `.env` or `firmware/secrets.h`; never commit secrets, keystores or build output.
- Commit only when asked, locally, without pushing.
- The repository name is never written in files: workflows use `github.repository`, the backend
  `GITHUB_REPO`.

## Backend (`backend/`)

- Node.js 24, Fastify 5, TypeScript, postgres.js, TimescaleDB.
- **zod validation on every call** (body, query, params, WebSocket messages), strict schemas.
- Migrations in `backend/migrations/NNN_name.sql`, applied at startup.
- The backend runs as a **dedicated database account**, not a superuser (`databases.toml` of
  homelab-edge on its shared PostgreSQL): migrations must not need a superuser. A new extension
  that isn't trusted goes in `databases.toml` of homelab-edge. TimescaleDB version: the same in
  CI, e2e and homelab-edge (dumps move between them only with the same version).
- **Backups and restore of the database belong to homelab-edge** (nightly dump, weekly
  integrity check, `database.py restore`): no backup service here; the administration page only
  reads its `last-backup.json` / `last-check.json` (`src/services/backups.ts`).
- **Secrets only as files** (`NAME_FILE`, `readSecretFiles` in `src/config.ts`): never in
  `environment` of the compose nor in `.env` — the Docker API proxies of homelab-edge can read
  the environment of every container. New secrets: a file in `secrets/` (documented in
  `docs/server/install.md#segreti`). The backend container stays read-only, `cap_drop: ALL`.
- Sensitive actions (antitheft pause, alarms turned off, removals, shares, public links, closing
  sessions, account deletion) call `requireRecentLogin` (`src/http/session.ts`): the app logs in
  again on `step_up_required`. "Recent" is the `auth_time` of the provider, never the start of
  the session (a silent login doesn't count).
- **Migrations are additive**: they must upgrade a populated production database without
  losing data or breaking its integrity. Add tables, indexes, policies and columns that are
  nullable or have a default; never drop or rename tables or columns holding data, never
  narrow a type, never add a constraint (NOT NULL, CHECK, UNIQUE, FK) that existing rows could
  violate without fixing those rows in the same migration. Never edit an applied migration.
  Structural changes go expand → copy the data → drop the old part only once nothing uses it
  (`-- additive:` note and `DROPPED` of `scripts/check-upgrade.ts`). The schema started again from
  `001_init.sql` on 2026-12-03, with no database to upgrade.
- Tests end-to-end on a real TimescaleDB (`TEST_DATABASE_URL`), coverage **≥ 98%** of lines.
  Tests, CI, e2e and `check-upgrade` connect as an owner-only, non-superuser account like
  production (`scripts/owner-database.sql`, the steps of `database.py setup`): never as the
  superuser.
- **Platform log** (`src/services/platform-log.ts`, `docs/server/logs.md`): every `warn` /
  `error` of `ctx.log` and of its children (`component` = source) is also saved for 30 days,
  with slow requests and slow queries. Report failures through the logger, never with
  personal data (bodies, query strings, IPs, emails, tokens): the fields `ip`, `email`,
  `token`… are dropped, but keep messages and fields free of them.

## Push notifications

- Android through FCM (HTTP v1, `src/services/fcm.ts`, data messages only), browsers through
  standard Web Push (`src/services/web-push.ts`, VAPID key derived from `CRYPTO_MASTER_KEY`):
  no Firebase JS SDK, no ntfy/UnifiedPush, no foreground services for notifications.
- The server writes the text in the language of the device and **encrypts it per device**
  (AES-256-GCM with the key of the app, RFC 8291 in the browser): Google never sees content.
  One target per session (`push_targets`), never the address of a device in the logs.
- The APK stays generic: Firebase starts from the options of `/api/config` (no
  `google-services.json` in the build). Docs: `docs/server/push.md`.

## App (`app/`)

- Strings live in `app/tool/strings.py` (Italian and English): run `python tool/strings.py`
  then `flutter gen-l10n`; never edit the generated `lib/l10n` files by hand.
- Theme "night road" in `lib/theme.dart` (petrol + amber, squared shapes): reuse its colors and
  widgets instead of hard-coded styles.
- Icon (Android launcher, adaptive and monochrome, launch screen, web icons and favicon, badge of
  the browser notifications, logo of the docs site) drawn by `python app/tool/app_icon.py`:
  change the drawing there and run it again, never edit the images by hand. The small icon of
  the notifications is `res/drawable/ic_notification.xml`.
- Widget tests on the full app, coverage **≥ 98%** (`python tool/coverage.py 98`).
- Build the APK only when asked.

## Dashboards: keep the catalog current

Custom dashboards show the values of a catalog, the same in `backend/src/services/metrics.ts`
and `app/lib/screens/dashboards/catalog.dart`. **Every new value of the platform** (a sensor
or a column of the positions, a daily total, a cost, a state) gets its metric in both, with
the kinds of device, the views, the texts IT/EN, the tests and a row in the catalog of
`docs/app/dashboards.md` (+ `.en.md`). A metric removed or renamed drops the saved widgets
that use it: prefer adding to changing.

## Firmware (`firmware/`)

- Build in place (no temporary copies). Board selected with `BOARD` in `configurations.h`.
- Official images (`firmware/release/<variant>.h`) contain no credentials.

## Documentation (`docs/`, `mkdocs.yml`)

- MkDocs Material + mkdocs-static-i18n, suffix structure: `page.md` Italian (default),
  `page.en.md` English. **Update both** whenever a feature, an option, an endpoint or a
  procedure changes, in the same change as the code.
- New pages go in the `nav` of `mkdocs.yml`, with the English title in `nav_translations`.
- Check with `mkdocs build --strict` (broken links and anchors fail the build).
- `README.md` stays a short overview that links to the site.

### Devices section: keep it current

The **device catalog** (`docs/devices/index.md` + `.en.md`) lists every board the firmware
supports. When adding or changing a board:

1. `firmware/boards/<board>.h` with all the `BOARD_*` macros, registered in
   `firmware/board.h` (and `firmware/modem_<family>.cpp` for a new modem family).
2. For official images: `firmware/release/<variant>.h` and the variant in the matrix of
   `.github/workflows/release.yml`.
3. A row in the catalog tables (boards and, if any, release variants), both languages, with
   its status: *supported* (in the firmware with official images), *experimental* (in the
   firmware, no official images), *planned*.
4. A page `docs/devices/<board-slug>.md` + `.en.md` with: status badge, board file and
   variants, modem and GNSS notes, bill of materials with indicative prices, wiring table and
   diagram, ignition input, firmware settings, known limits. Add it to the `nav`.
5. Accessories (power boards, sensors, key fobs) get the same treatment and a row in the
   accessories table.

`docs/devices/new-device.md` (+ `.en.md`) is the end-to-end procedure for a new tracker
(hardware, provisioning, firmware, pairing, installation, moving between vehicles): update it
when any of these steps changes (provisioning script, pairing wizard, tracker settings).
