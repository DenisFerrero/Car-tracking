-- Database of the tests as in production: the same steps as `database.py setup` of homelab-edge
-- (database/database.py, databases.toml there). The backend uses a dedicated account, owner of
-- its database only, not a superuser; the extensions are created here by the superuser. Run by
-- the superuser for the CI, the end-to-end tests and scripts/check-upgrade.ts:
--   psql -U postgres -v owner=car_tracking -v password=... -v database=ct_test -f scripts/owner-database.sql
-- A migration or a statement at the start that needs more privileges fails there as it would
-- on the server. Keep the extensions equal to [databases.car_tracking] of databases.toml.
\set ON_ERROR_STOP on
SET client_min_messages = warning;

SELECT format('CREATE ROLE %I', :'owner') WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'owner') \gexec
ALTER ROLE :"owner" WITH LOGIN NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS NOCREATEDB PASSWORD :'password';
-- From template0: no extension of template1 (timescaledb of the image)
SELECT format('CREATE DATABASE %I OWNER %I TEMPLATE template0', :'database', :'owner')
	WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'database') \gexec
ALTER DATABASE :"database" OWNER TO :"owner";
REVOKE ALL ON DATABASE :"database" FROM PUBLIC;
GRANT ALL ON DATABASE :"database" TO :"owner";

\c :"database"
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
GRANT EXECUTE ON FUNCTION pg_stat_statements_reset(oid, oid, bigint, boolean) TO :"owner";
