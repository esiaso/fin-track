#!/usr/bin/env bash
# Weekly physical base backup for point-in-time recovery, taken inside the postgres container as the postgres user:
#   docker compose exec -T -u postgres postgres bash /fintrack/scripts/basebackup.sh
# Together with the archived write-ahead logs in /wal (archive_command), any moment since the oldest kept base
# backup can be restored. Keeps BASE_BACKUPS_KEEP base backups (default 5) and deletes archived logs older than the
# oldest one kept. Copy /backups and /wal off the server (docs/deployment.md).
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/backups/base}"
WAL_DIR="${WAL_DIR:-/wal}"
KEEP="${BASE_BACKUPS_KEEP:-5}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dest="$BACKUP_DIR/base-$stamp"
umask 077
mkdir -p "$BACKUP_DIR"

# The marker is older than the first log segment this backup needs, so logs older than it can go once the backup
# before it is pruned.
touch "$dest.started"
pg_basebackup --pgdata="$dest.partial" --format=tar --gzip --wal-method=none --checkpoint=fast \
  --label="fintrack $stamp" --manifest-checksums=SHA256
mv "$dest.partial" "$dest"
echo "base backup ok: $dest ($(du -sh "$dest" | cut -f1))"

mapfile -t markers < <(ls -1 "$BACKUP_DIR"/base-*.started | sort)
remove=$(( ${#markers[@]} - KEEP ))
for (( i = 0; i < remove; i++ )); do
  old="${markers[$i]%.started}"
  rm -rf "$old" "${markers[$i]}"
  echo "removed $old"
done
mapfile -t markers < <(ls -1 "$BACKUP_DIR"/base-*.started | sort)
oldest="${markers[0]}"
pruned=$(find "$WAL_DIR" -maxdepth 1 -type f ! -newer "$oldest" -print -delete | wc -l)
echo "archived logs: removed $pruned older than $(basename "${oldest%.started}")"
