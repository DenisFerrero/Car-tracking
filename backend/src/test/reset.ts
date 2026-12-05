import type { Sql } from "../db.ts";

/**
 * Empties the schema public for a new run of the migrations: every table, view, sequence,
 * function and type of the platform, not the extensions. The tests run as the account of
 * the backend (owner of the database, not a superuser, as in production: scripts/
 * owner-database.sql), which can't create timescaledb again after a DROP SCHEMA; the
 * extensions created by the superuser stay. Works the same as a superuser.
 */
export async function resetSchema (sql: Sql): Promise<void> {
	await sql.unsafe(`
		DO $$
		DECLARE
			statements text[];
			statement text;
		BEGIN
			-- All the names first: a DROP ... CASCADE can remove the next objects
			SELECT coalesce(array_agg(command), '{}') INTO statements FROM (
				SELECT format('DROP %s IF EXISTS public.%I CASCADE',
					CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE'
						WHEN 'f' THEN 'FOREIGN TABLE' WHEN 'c' THEN 'TYPE' ELSE 'TABLE' END, c.relname) AS command
				FROM pg_class c
				WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f', 'c')
					AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
				UNION ALL
				SELECT format('DROP ROUTINE IF EXISTS %s CASCADE', p.oid::regprocedure::text)
				FROM pg_proc p
				WHERE p.pronamespace = 'public'::regnamespace
					AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
				UNION ALL
				SELECT format('DROP TYPE IF EXISTS public.%I CASCADE', t.typname)
				FROM pg_type t
				WHERE t.typnamespace = 'public'::regnamespace AND t.typtype IN ('e', 'd', 'r', 'm')
					AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
			) objects;
			FOREACH statement IN ARRAY statements LOOP
				EXECUTE statement;
			END LOOP;
		END $$`);
}
