#!/usr/bin/env bash
# Restore rehearsal (runbook §2 and §4): restores a dump into a new, empty scratch database, then checks it with
# the API image's integrity check (migrations finished, audit chain intact, journals balanced). Never point
# SCRATCH_URL at a database that matters: the script refuses one that already has tables.
#
#   SCRATCH_URL=postgresql://postgres:…@host:5432/fintrack_restore_test \
#   API_IMAGE=ghcr.io/<owner>/fintrack-api:1.4.0 deploy/scripts/restore-check.sh /backups/fintrack-….dump
# Without API_IMAGE, the check runs from a local checkout (apps/api/dist must be built).
set -euo pipefail

dump="${1:?usage: restore-check.sh <dump file>}"
: "${SCRATCH_URL:?SCRATCH_URL is required (an empty database used only for this check)}"
URL="${SCRATCH_URL%%\?*}"

if [ -f "$dump.sha256" ]; then (cd "$(dirname "$dump")" && sha256sum --check --quiet "$(basename "$dump").sha256"); fi
tables="$(psql "$URL" -tAc "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public'")"
if [ "$tables" != "0" ]; then echo "refusing: $URL already has $tables tables" >&2; exit 1; fi

started=$(date +%s)
pg_restore --no-owner --no-privileges --exit-on-error --dbname="$URL" "$dump"
echo "restored in $(( $(date +%s) - started )) s"

if [ -n "${API_IMAGE:-}" ]; then
  docker run --rm --network host -e DATABASE_URL="$URL?schema=public" "$API_IMAGE" node dist/ops/verify-database.js
else
  DATABASE_URL="$URL?schema=public" node "$(dirname "$0")/../../apps/api/dist/ops/verify-database.js"
fi
