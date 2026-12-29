#!/bin/sh
# End-to-end tests of the web app: the image of the backend (backend + Flutter web, the one
# published), a TimescaleDB, a fake OpenID Connect provider in place of Authelia (from the
# same image: backend/src/test/oidc-provider.ts, users amministratore, bea, ospite), then
# Playwright (Chromium) in its official image on the same Docker network. Everything is
# removed at the end. From the repository root:
#   sh e2e/run.sh                 builds the image from backend/Dockerfile
#   E2E_IMAGE=<image> sh e2e/run.sh   tests an image already built
#   sh e2e/run.sh tests/x.spec.ts only some tests (arguments of playwright test)
#   E2E_WEB=app/build/web ...     the web app of a local flutter build in place of the one of
#                                 the image (quicker while writing the tests)
# Results: e2e/results/ (screenshots and traces of the failed tests), e2e/report/
set -eu

cd "$(dirname "$0")/.."
ROOT=$(pwd)
# Same version as @playwright/test (Dependabot updates the package): the browsers must match it
PLAYWRIGHT_VERSION=$(sed -n 's/.*"@playwright\/test": "\([0-9.]*\)".*/\1/p' e2e/package.json)
[ -n "$PLAYWRIGHT_VERSION" ] || { echo "@playwright/test not found in e2e/package.json" >&2; exit 1; }
PLAYWRIGHT=mcr.microsoft.com/playwright:v$PLAYWRIGHT_VERSION-noble
NET=ct-e2e
DB=ct-e2e-db
APP=ct-e2e-app
OIDC=ct-e2e-oidc
URL=http://$APP:4000
ISSUER=http://$OIDC:9000
SECRET=e2e-client-secret-0123456789abcdef0123
# Also given to the tests: their trackers encrypt with the keys of their IMEI
MASTER_KEY=e2e-master-key-0123456789abcdef0123456789
IMAGE=${E2E_IMAGE:-ct-e2e:local}
# Asked by the tests (outside() of tests/support.ts): a file <db|app|installed|unanswered>.restart here,
# answered with <name>.done once the container is ready again, or the trackers result installed
# two hours ago (the points before the pairing are discarded: the tests send a drive already over),
# or the alarms without an answer result told seven minutes earlier (unanswered)
CONTROL=$ROOT/e2e/control
# Files of homelab-edge with the state of the backups, read by the administration page
BACKUPS=$ROOT/e2e/backups
WATCHER=

cleanup () {
	[ -z "$WATCHER" ] || kill "$WATCHER" 2> /dev/null || true
	docker rm -f "$APP" "$OIDC" "$DB" > /dev/null 2>&1 || true
	docker network rm "$NET" > /dev/null 2>&1 || true
	rm -rf "$CONTROL" "$BACKUPS"
}
trap cleanup EXIT
cleanup

# On TCP: the temporary server of the first initialization listens only on the socket
db_ready () {
	i=0
	until docker exec "$DB" psql -h 127.0.0.1 -U postgres -c "SELECT 1" > /dev/null 2>&1; do
		i=$((i + 1)); [ "$i" -lt 60 ] || { echo "TimescaleDB not ready" >&2; exit 1; }; sleep 2
	done
}

app_ready () {
	i=0
	until docker exec "$APP" node -e "fetch('http://127.0.0.1:4000/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2> /dev/null; do
		i=$((i + 1)); [ "$i" -lt 60 ] || { docker logs "$APP" >&2; exit 1; }; sleep 2
	done
}

restarts () {
	while :; do
		for request in "$CONTROL"/*.restart; do
			[ -e "$request" ] || continue
			name=$(basename "$request" .restart)
			case $name in
				db) docker restart "$DB" > /dev/null; db_ready ;;
				app) docker restart "$APP" > /dev/null; app_ready ;;
				installed) docker exec "$DB" psql -q -h 127.0.0.1 -U postgres -d car_tracking -c \
					"UPDATE tracker_installations SET installed_at = now() - interval '2 hours' WHERE installed_at > now() - interval '2 hours'" ;;
				unanswered) docker exec "$DB" psql -q -h 127.0.0.1 -U postgres -d car_tracking -c \
					"UPDATE alarm_incidents SET opened_at = opened_at - interval '7 minutes' WHERE closed_at IS NULL" ;;
			esac
			mv "$request" "$CONTROL/$name.done"
		done
		sleep 1
	done
}

[ -n "${E2E_IMAGE:-}" ] || docker build -f backend/Dockerfile -t "$IMAGE" .

docker network create "$NET" > /dev/null
# As the shared database of homelab-edge: pg_stat_statements loaded, the backend with its own
# account (owner of the database, not a superuser), extensions created by the superuser
docker run -d --name "$DB" --network "$NET" -e POSTGRES_PASSWORD=e2e \
	timescale/timescaledb:2.32.2-pg17 postgres -c shared_preload_libraries=timescaledb,pg_stat_statements > /dev/null
db_ready
docker exec -i "$DB" psql -q -h 127.0.0.1 -U postgres -v owner=car_tracking -v password=e2e -v database=car_tracking \
	-f - < backend/scripts/owner-database.sql > /dev/null

MOUNT=$ROOT
command -v cygpath > /dev/null && MOUNT=$(cygpath -w "$ROOT")
WEB=
[ -z "${E2E_WEB:-}" ] || WEB="-v $MOUNT/$E2E_WEB:/app/web:ro"
# A good nightly dump, an integrity check that failed
mkdir -p "$CONTROL" "$BACKUPS"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf '{"time":"%s","ok":true,"error":null,"file":"car_tracking.dump","bytes":1572864}' "$NOW" > "$BACKUPS/last-backup.json"
printf '{"time":"%s","ok":false,"error":"pg_amcheck: e2e corruption"}' "$NOW" > "$BACKUPS/last-check.json"

MSYS_NO_PATHCONV=1 docker run -d --name "$OIDC" --network "$NET" \
	-e FAKE_OIDC_ISSUER="$ISSUER" -e FAKE_OIDC_SECRET="$SECRET" "$IMAGE" node src/test/oidc-provider.ts > /dev/null

# Map tiles from the backend itself (404): the public OSM servers stay out of the tests.
# Development mode: production wants https for the platform and the provider.
# shellcheck disable=SC2086
MSYS_NO_PATHCONV=1 docker run -d --name "$APP" --network "$NET" $WEB -e NODE_ENV=development \
	-v "$MOUNT/e2e/backups:/backups:ro" -e BACKUP_DIR=/backups \
	-e DATABASE_URL="postgres://car_tracking:e2e@$DB:5432/car_tracking" \
	-e OIDC_ISSUER="$ISSUER" -e OIDC_CLIENT_SECRET="$SECRET" \
	-e CRYPTO_MASTER_KEY="$MASTER_KEY" \
	-e DOCUMENTS_DIR=/tmp/documents \
	-e PUBLIC_URL="$URL" -e TIMEZONE=Europe/Rome -e LOG_LEVEL=warn \
	-e MAP_TILE_URL="$URL/tiles/{z}/{x}/{y}.png" -e FUEL_PRICES_URL= -e FUEL_STATIONS_URL= -e AUTH_RATE_LIMIT=100 \
	"$IMAGE" > /dev/null
app_ready
restarts &
WATCHER=$!

# The repository: texts of the app in app/lib/l10n, results written in e2e/
status=0
MSYS_NO_PATHCONV=1 docker run --rm --network "$NET" --ipc=host --init \
	-v "$MOUNT:/repo" -w /repo/e2e -e CI="${CI:-}" -e BASE_URL="$URL" -e CRYPTO_MASTER_KEY="$MASTER_KEY" \
	"$PLAYWRIGHT" sh -c "npm ci --no-audit --no-fund > /dev/null && npx playwright test $*" || status=$?
[ "$status" = 0 ] || { docker logs --tail 50 "$APP" >&2; docker logs --tail 20 "$OIDC" >&2; }
exit "$status"
