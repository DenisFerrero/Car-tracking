#!/bin/sh
# Restores a dump into the database, replacing everything in it:
#   docker compose stop backend
#   docker compose run --rm backup restore /backups/daily/<file>.dump --yes
#   docker compose start backend
# RESTORE_DB restores into another database instead (test of a backup, nothing replaced).
# The backend must run with the same CRYPTO_MASTER_KEY of the backup (tracker keys, TOTP).
set -eu

: "${PGHOST:=timescaledb}"
file=${1:-}
target=${RESTORE_DB:-$POSTGRES_DB}
if [ ! -f "$file" ]; then
	echo "Usage: restore <file.dump> --yes   (files: ls /backups/daily /backups/weekly /backups/monthly)" >&2
	exit 2
fi
pg_restore --list "$file" > /dev/null
if [ "$target" = "$POSTGRES_DB" ] && [ "${2:-}" != --yes ]; then
	echo "This replaces every data of the database $target with $file: add --yes" >&2
	exit 2
fi

psql_db () { psql -h "$PGHOST" -U "$POSTGRES_USER" -v ON_ERROR_STOP=1 -q "$@"; }

echo "Restoring $file into $target"
# The dedicated account of the database (database/init.sh, or homelab-edge), not a superuser
psql_db -d postgres -c "DROP DATABASE IF EXISTS \"$target\" WITH (FORCE)"
# From template1: extensions and grants already there; closed to the other accounts at once
psql_db -d postgres -c "CREATE DATABASE \"$target\"" -c "REVOKE ALL ON DATABASE \"$target\" FROM PUBLIC"
# timescaledb_pre_restore() and _post_restore() without their stop and restart of the background
# workers, which only a superuser can do: timescaledb.restoring (granted to the account) for the
# connections of pg_restore, then start_background_workers() for the jobs of the database
# (compression, retention): the launcher of TimescaleDB doesn't start them for a new database
psql_db -d "$target" -c "ALTER DATABASE \"$target\" SET timescaledb.restoring = 'on'"
# Everything but the extensions (owned by the superuser, already in the database)
list=$(mktemp)
pg_restore --list "$file" | grep -vE ' EXTENSION - | COMMENT - EXTENSION |FUNCTION pg_stat_statements_reset' > "$list"
pg_restore -h "$PGHOST" -U "$POSTGRES_USER" -d "$target" --no-owner -L "$list" "$file"
rm -f "$list"
psql_db -d "$target" -c "ALTER DATABASE \"$target\" RESET timescaledb.restoring"
psql_db -d "$target" -c "SELECT _timescaledb_functions.start_background_workers()" > /dev/null
psql_db -d "$target" -t -c "SELECT 'users: ' || count(*) FROM users" -c "SELECT 'positions: ' || count(*) FROM positions"
echo "Done"
