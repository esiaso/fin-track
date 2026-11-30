-- FinTrack database roles. Run once per database as a superuser or the managed service's admin user:
--   psql "$ADMIN_URL" -v db=fintrack -v migrator_password="'…'" -v app_password="'…'" -f deploy/postgres/roles.sql
-- fintrack_migrator owns the schema and runs `prisma migrate deploy` at release time.
-- fintrack_app is what the API and worker connect as: data only, no DDL, no TRUNCATE, cannot disable the
-- append-only triggers on the audit log or posted journals (it owns none of them).
\set ON_ERROR_STOP on

SELECT 'CREATE ROLE fintrack_migrator LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fintrack_migrator') \gexec
SELECT 'CREATE ROLE fintrack_app LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fintrack_app') \gexec
ALTER ROLE fintrack_migrator WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :migrator_password;
ALTER ROLE fintrack_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :app_password CONNECTION LIMIT 200;
-- Long-running statements from the app are a bug or an attack; migrations may take longer.
ALTER ROLE fintrack_app SET statement_timeout = '120s';
ALTER ROLE fintrack_app SET idle_in_transaction_session_timeout = '60s';

REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"db" TO fintrack_migrator, fintrack_app;
GRANT CREATE ON DATABASE :"db" TO fintrack_migrator;

\connect :"db"
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO fintrack_migrator;
GRANT USAGE ON SCHEMA public TO fintrack_app;

-- Existing objects (when the schema was migrated before the roles existed) and everything migrations create later.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO fintrack_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO fintrack_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO fintrack_app;
ALTER DEFAULT PRIVILEGES FOR ROLE fintrack_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fintrack_app;
ALTER DEFAULT PRIVILEGES FOR ROLE fintrack_migrator IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO fintrack_app;
ALTER DEFAULT PRIVILEGES FOR ROLE fintrack_migrator IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO fintrack_app;
-- Prisma's migration history is not the app's business. (Run this script again after the first migration.)
DO $$ BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE ON TABLE public._prisma_migrations FROM fintrack_app;
  END IF;
END $$;
