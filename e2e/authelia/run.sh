#!/bin/sh
# Login with the real Authelia of development (kit/dev.sh of homelab-edge, cloned next to the
# car-tracking folder or in HOMELAB_EDGE_DIR: lldap, Authelia on https://127.0.0.1:9091, users
# amministratore / bea / ospite with password DEV_PASSWORD) in
# the Chrome installed on the PC (Playwright, channel "chrome"). Manual run, not in the CI:
# a TimescaleDB on port 55433, the backend on http://localhost:4000 serving the web app of a
# local flutter build (app/build/web: cd app && flutter build web --no-web-resources-cdn).
# The database and the backend are removed at the end; Authelia keeps running (docker
# compose -f <homelab-edge>/docker-compose.dev.yml stop). From the repository root:
#   sh e2e/authelia/run.sh                     AUTHELIA_GREP=<title> for some tests only
set -eu

cd "$(dirname "$0")/../.."
ROOT=$(pwd)
# Windows (Git Bash): paths that Node understands
command -v cygpath > /dev/null && ROOT=$(cygpath -m "$ROOT")
DB=ct-authelia-db
DB_PORT=55433
WEB=${AUTHELIA_WEB:-app/build/web}
EDGE=${HOMELAB_EDGE_DIR:-$ROOT/../../../homelab-edge}
SECRETS=$EDGE/kit/data/dev/secrets

[ -f "$WEB/index.html" ] || { echo "No web app in $WEB: cd app && flutter build web --no-web-resources-cdn" >&2; exit 1; }

[ -f "$EDGE/kit/dev.sh" ] || { echo "homelab-edge not found in $EDGE: clone it next to the car-tracking folder or set HOMELAB_EDGE_DIR" >&2; exit 1; }
bash "$EDGE/kit/dev.sh"

BACKEND=
cleanup () {
	[ -z "$BACKEND" ] || kill "$BACKEND" 2> /dev/null || true
	docker rm -f "$DB" > /dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup
docker run -d --name "$DB" -p "$DB_PORT:5432" -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=car_tracking \
	timescale/timescaledb:2.32.2-pg17 > /dev/null
i=0
until docker exec "$DB" psql -h 127.0.0.1 -U postgres -d car_tracking -c "SELECT 1" > /dev/null 2>&1; do
	i=$((i + 1)); [ "$i" -lt 60 ] || { echo "TimescaleDB not ready" >&2; exit 1; }; sleep 2
done

# The backend trusts the self-signed certificate of Authelia (development only)
(cd backend && NODE_ENV=development PORT=4000 LOG_LEVEL=warn TIMEZONE=Europe/Rome \
	DATABASE_URL="postgres://postgres:dev@localhost:$DB_PORT/car_tracking" \
	CRYPTO_MASTER_KEY=authelia-master-key-0123456789abcdef0123456789 \
	PUBLIC_URL=http://localhost:4000 WEB_ROOT="$ROOT/$WEB" FUEL_PRICES_URL= FUEL_STATIONS_URL= \
	OIDC_ISSUER=https://127.0.0.1:9091 OIDC_CLIENT_SECRET_FILE="$SECRETS/oidc_client_car_tracking" \
	OIDC_CA_FILE="$SECRETS/tls.crt" exec node src/main.ts) &
BACKEND=$!
i=0
until curl -fs http://localhost:4000/healthz > /dev/null 2>&1; do
	i=$((i + 1)); [ "$i" -lt 60 ] || { echo "Backend not ready" >&2; exit 1; }; sleep 1
done

[ -d e2e/node_modules/@playwright/test ] || (cd e2e && npm ci --no-audit --no-fund)
cd e2e && DEV_PASSWORD="${DEV_PASSWORD:-travelplanner-dev}" node node_modules/@playwright/test/cli.js test -c authelia/playwright.config.ts ${AUTHELIA_GREP:+-g "$AUTHELIA_GREP"}
