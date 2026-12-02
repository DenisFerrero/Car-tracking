#!/bin/sh
# Dedicated account of the backend on the standalone database of docker-compose.yml. Run by the
# image once, at the first start with an empty volume (/docker-entrypoint-initdb.d), as the
# superuser "postgres" that nothing else uses; again by hand after an update of the image of
# the database (it only adds what is missing):
#   docker compose exec timescaledb sh /docker-entrypoint-initdb.d/100_app_account.sh
# The account APP_USER (password APP_PASSWORD) owns the database APP_DB and nothing else:
#   - no superuser, no role management; CREATEDB for the restore and its weekly test
#     (backup/restore.sh drops and creates the database, <APP_DB>_verify for the test);
#   - CONNECT on APP_DB taken from PUBLIC: no other account of the server opens it;
#   - extensions in template1, so in the database and in every one created again by a restore:
#     timescaledb (image), citext (migrations), pg_stat_statements (slow queries of the
#     platform log, created only by a superuser) with the reset of the statistics granted;
#   - the catalog of TimescaleDB (hypertables, chunks, jobs) writable by the account in its
#     databases, and the setting timescaledb.restoring: pg_restore of a dump without superuser.
# Same steps on the shared database of homelab-edge (database/database.py, recreate = true).
# Sourced by the entrypoint when not executable: no "exit", "set -e" comes from it.

psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname postgres -q \
	-v app_user="$APP_USER" -v app_password="$APP_PASSWORD" -v app_db="$APP_DB" <<'SQL'
SELECT format('CREATE ROLE %I', :'app_user') WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'app_user') \gexec
ALTER ROLE :"app_user" WITH LOGIN NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS CREATEDB PASSWORD :'app_password';
GRANT SET ON PARAMETER timescaledb.restoring TO :"app_user";

\c template1
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
GRANT EXECUTE ON FUNCTION pg_stat_statements_reset(oid, oid, bigint, boolean) TO :"app_user";
GRANT USAGE, CREATE ON SCHEMA _timescaledb_catalog, _timescaledb_config, _timescaledb_internal TO :"app_user";
GRANT ALL ON ALL TABLES IN SCHEMA _timescaledb_catalog, _timescaledb_config, _timescaledb_internal TO :"app_user";
GRANT ALL ON ALL SEQUENCES IN SCHEMA _timescaledb_catalog, _timescaledb_config TO :"app_user";

\c postgres
SELECT format('CREATE DATABASE %I OWNER %I', :'app_db', :'app_user')
	WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'app_db') \gexec
ALTER DATABASE :"app_db" OWNER TO :"app_user";
REVOKE ALL ON DATABASE :"app_db" FROM PUBLIC;
GRANT ALL ON DATABASE :"app_db" TO :"app_user";

-- A database created before (an update of the image): the same extensions and grants
\c :"app_db"
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
GRANT EXECUTE ON FUNCTION pg_stat_statements_reset(oid, oid, bigint, boolean) TO :"app_user";
GRANT USAGE, CREATE ON SCHEMA _timescaledb_catalog, _timescaledb_config, _timescaledb_internal TO :"app_user";
GRANT ALL ON ALL TABLES IN SCHEMA _timescaledb_catalog, _timescaledb_config, _timescaledb_internal TO :"app_user";
GRANT ALL ON ALL SEQUENCES IN SCHEMA _timescaledb_catalog, _timescaledb_config TO :"app_user";
SQL
echo "Database $APP_DB with the dedicated account $APP_USER"
