#!/usr/bin/env bash
# Logical backup of the FinTrack database, in addition to the managed service's continuous (PITR) backups.
# Writes fintrack-<UTC timestamp>.dump (pg_dump custom format) and its .sha256 to BACKUP_DIR, then deletes dumps
# older than BACKUP_KEEP_DAYS. Put BACKUP_DIR on encrypted storage outside the database's own failure domain
# (another zone or region, or an object-storage mount). Run it as a role that can read every table, such as
# fintrack_migrator.
#
#   DATABASE_URL=postgresql://fintrack_migrator:…@host:5432/fintrack BACKUP_DIR=/backups deploy/scripts/backup.sh
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BACKUP_DIR:?BACKUP_DIR is required}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-35}"
URL="${DATABASE_URL%%\?*}" # pg_dump does not accept Prisma's ?schema= parameter

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$BACKUP_DIR/fintrack-$stamp.dump"
mkdir -p "$BACKUP_DIR"
umask 077

# --no-owner/--no-privileges: restore into any database; roles come from deploy/postgres/roles.sql.
pg_dump --format=custom --compress=6 --no-owner --no-privileges --file="$file.partial" "$URL"
mv "$file.partial" "$file"
(cd "$BACKUP_DIR" && sha256sum "$(basename "$file")" > "$(basename "$file").sha256")

# The dump must be readable before older ones are removed.
pg_restore --list "$file" > /dev/null

find "$BACKUP_DIR" -maxdepth 1 -name 'fintrack-*.dump*' -type f -mtime +"$KEEP_DAYS" -print -delete
echo "backup ok: $file ($(du -h "$file" | cut -f1))"
