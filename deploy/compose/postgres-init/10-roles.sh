#!/bin/sh
# Creates or refreshes the fintrack_migrator and fintrack_app roles (deploy/postgres/roles.sql). Runs inside the
# postgres container on first start (docker-entrypoint-initdb.d) and from the "grants" service after each migration.
set -eu
if [ "${ROLES_OVER_NETWORK:-}" = 1 ]; then set -- -h postgres -U postgres; else set -- -U "${POSTGRES_USER:-postgres}"; fi
psql "$@" -d postgres -q \
  -v db=fintrack \
  -v migrator_password="'$MIGRATOR_DB_PASSWORD'" \
  -v app_password="'$APP_DB_PASSWORD'" \
  -f /fintrack/roles.sql
echo "database roles applied"
