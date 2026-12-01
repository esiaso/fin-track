#!/usr/bin/env bash
# Prepares a PostgreSQL data directory for point-in-time recovery from a base backup and the archived logs.
# Run on the server as root, with FinTrack stopped or into a NEW directory (never over a live one):
#   deploy/scripts/pitr-prepare.sh /srv/fintrack/backups/base/base-20261201T013000Z /srv/fintrack/postgres-restored \
#     [target time, e.g. "2026-12-03 14:05:00+03"]
# Then start postgres:16-alpine on it with the archive at /wal (docs/deployment.md, "Point-in-time recovery").
# Without a target time, recovery replays every archived log (the latest state the archive has).
set -euo pipefail

base="${1:?usage: pitr-prepare.sh <base backup dir> <new data dir> [target time]}"
dest="${2:?usage: pitr-prepare.sh <base backup dir> <new data dir> [target time]}"
target="${3:-}"

[ -f "$base/base.tar.gz" ] || { echo "no base.tar.gz in $base" >&2; exit 1; }
if [ -e "$dest" ] && [ -n "$(ls -A "$dest")" ]; then echo "refusing: $dest is not empty" >&2; exit 1; fi
mkdir -p "$dest"
tar -xzf "$base/base.tar.gz" -C "$dest"
touch "$dest/recovery.signal"
{
  echo "restore_command = 'cp /wal/%f %p'"
  echo "archive_mode = off"                # the restored copy must not write into the live archive
  echo "max_connections = 200"             # recovery needs at least the primary's setting
  if [ -n "$target" ]; then
    echo "recovery_target_time = '$target'"
    echo "recovery_target_action = 'promote'"
  fi
} >> "$dest/postgresql.auto.conf"
chown -R 70:70 "$dest"   # the postgres user in postgres:16-alpine
chmod 700 "$dest"
echo "prepared $dest from $(basename "$base")${target:+, recovering to $target}"
