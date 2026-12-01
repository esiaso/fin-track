# Deployment guide

## Local development

```bash
cp .env.example .env
docker compose up -d postgres redis
pnpm install
pnpm --filter @fintrack/shared build
cd apps/api && npx prisma migrate deploy && npx prisma db seed   # prints dev JWTs for demo users
pnpm dev:api        # http://localhost:4000/api/docs
pnpm --filter @fintrack/api exec ts-node-dev src/worker.ts   # inbox/outbox worker
pnpm dev:web        # http://localhost:3000
```

Full stack in containers: `docker compose up --build` (runs migrations on start via the `migrate` service). The
compose file is for local and demo use; production uses the images and `deploy/compose` below.

## Tests

```bash
createdb fintrack_test          # or TEST_DATABASE_URL=...
pnpm --filter @fintrack/shared test
pnpm --filter @fintrack/api test   # unit + integration against real PostgreSQL
pnpm --filter @fintrack/web exec playwright test   # browser end-to-end; API, worker and web must be running
```

## Production topology

FinTrack runs on **one Linux server with Docker Compose** (A-OPS-05), from [`deploy/compose`](../deploy/compose):

| Service | What it is |
|---|---|
| `caddy` | HTTPS on ports 80/443 for `https://FINTRACK_HOST`: `/api` to the API, everything else to the web app. The integration endpoint is refused there and offered only on port 8443 of the private interface. |
| `web` | Next.js web app (read-only, non-root). |
| `api` | NestJS API (read-only, non-root), connecting as `fintrack_app`. |
| `worker` | Inbox, outbox, schedules and retention (same image as the API). |
| `migrate` | Release step: `prisma migrate deploy` as `fintrack_migrator`. Nothing new starts unless it succeeds. |
| `grants` | Re-applies [`deploy/postgres/roles.sql`](../deploy/postgres/roles.sql) after migrating. |
| `postgres` | PostgreSQL 16; every write-ahead log segment is archived to `/srv/fintrack/wal` (at least every 5 minutes). |
| `redis` | Redis 7 with append-only persistence and a password, for queues and shared rate limits. |
| `backup` (profile `ops`) | Nightly logical dump, run from cron. |

Database roles: `fintrack_migrator` owns the schema and runs migrations; `fintrack_app` (the API and worker) can
only read and write data: no DDL, no TRUNCATE, cannot touch the append-only triggers or the migration history.
Nothing but Caddy publishes a port; PostgreSQL and Redis are reachable only inside the Compose network.

## Images

Two images, built from this repository by the [release workflow](../.github/workflows/release.yml) for every version
tag (`v1.4.0`) and published to `ghcr.io/<owner>/fintrack-api` and `fintrack-web` with an SBOM and build provenance.
A release is refused while an image has a critical or high vulnerability with a fix available (accepted exceptions
go in `.trivyignore` with a reason). Every pull request builds both images and starts the production stack from
them (CI job `images`).

| Image | Runs | Command |
|---|---|---|
| `fintrack-api` | API (default) | `node dist/main.js` |
| | Worker | `node dist/worker.js` |
| | Migrations (as `fintrack_migrator`) | `node_modules/.bin/prisma migrate deploy` |
| | Database integrity check | `node dist/ops/verify-database.js` |
| `fintrack-web` | Web app | `node apps/web/server.js` |

Both run as user 1000 with a read-only root filesystem. The web image calls the API on its own address
(`/api/v1`), so the same image serves every environment.

## Setting up the server

1. **Server:** Ubuntu 24.04 LTS (or another current Linux), 4 vCPU, 16 GB RAM, 200 GB SSD for data plus a separate
   disk or share for backups, in a Kenyan data centre or the hospital's own (A-OPS-05). Unattended security updates
   on; SSH by key only.
2. **Docker Engine** with the Compose plugin, from Docker's own repository.
3. **Firewall:** allow 443 and 80 (80 only redirects, and lets Let's Encrypt issue the certificate) from users'
   networks; 8443 only from the CliniTrack, SupplyTrack and PeopleTrack servers; SSH only from IT's network.
4. **DNS:** `FINTRACK_HOST` points at the server. Integrations call `https://FINTRACK_HOST:8443` on the private address.
5. **Code and settings:**
   ```bash
   sudo mkdir -p /srv/fintrack && sudo git clone https://github.com/<owner>/fin-track /srv/fintrack/app
   cd /srv/fintrack/app/deploy/compose
   sudo cp .env.example .env && sudo chmod 600 .env   # fill in every value; keep a copy in the password vault
   ```
   Certificates: leave `TLS_ISSUER` empty for Let's Encrypt (the server must be reachable from the internet on
   port 80), or put the hospital's certificate in `/srv/fintrack/tls/fintrack.crt` and `.key` and set
   `TLS_ISSUER=files`. Set `INTEGRATION_BIND` to the server's private address.
6. **Start:** `sudo docker compose up -d`. The first start creates the database and its roles, migrates, and starts
   everything. Check with `sudo docker compose ps` and `sudo docker compose exec api node dist/ops/verify-database.js`.
7. **First administrators** (A-ACC-05): create the first all-company System Administrator and Finance Controller in
   the database and record it in the go-live log; everything after that goes through *Users & access*.
8. **Cron** (`/etc/cron.d/fintrack`), times in UTC:
   ```cron
   30 1 * * *  root  cd /srv/fintrack/app/deploy/compose && docker compose --profile ops run --rm backup >> /var/log/fintrack-backup.log 2>&1
   0 2 * * 0   root  cd /srv/fintrack/app/deploy/compose && docker compose exec -T -u postgres postgres bash /fintrack/scripts/basebackup.sh >> /var/log/fintrack-backup.log 2>&1
   */5 * * * * root  rsync -aR --delete-after /srv/fintrack/./wal /srv/fintrack/./backups backup-host:/fintrack/   # or rclone to object storage
   ```
   The off-site copy is what protects against losing the server: copy both `/srv/fintrack/backups` and
   `/srv/fintrack/wal` every 5 minutes to storage in another building or region, encrypted at rest.

## Backups and restore

* **Point-in-time:** a weekly base backup (`deploy/scripts/basebackup.sh`, keeps 5) plus every archived log segment.
  Any moment since the oldest kept base backup can be restored, to within about 5 minutes of a failure plus the
  off-site copy interval (A-OPS-06).
* **Nightly logical dump:** `deploy/scripts/backup.sh` writes a checksummed `pg_dump`, kept 35 days. It is the
  simplest restore and the one to use for a copy elsewhere.
* **Restore rehearsal, every quarter and before go-live:**
  [`deploy/scripts/restore-check.sh`](../deploy/scripts/restore-check.sh) restores a dump into an empty scratch
  database and runs the integrity check: every migration finished, the audit hash chain intact and every posted
  journal balanced. It exits non-zero if anything is wrong. Record the time it took.

### Point-in-time recovery

```bash
cd /srv/fintrack/app/deploy/compose
sudo docker compose stop caddy web api worker              # users see the site as down
sudo docker compose stop postgres
sudo mv /srv/fintrack/postgres /srv/fintrack/postgres-before-restore   # keep it until the restore is accepted
sudo ../scripts/pitr-prepare.sh /srv/fintrack/backups/base/base-<latest before the target> /srv/fintrack/postgres \
  "2026-12-03 14:05:00+03"                                 # omit the time to replay everything archived
sudo docker compose up -d postgres && sudo docker compose logs -f postgres   # wait for "archive recovery complete"
sudo docker compose up -d                                   # migrations (none), grants, then the app
sudo docker compose exec api node dist/ops/verify-database.js
```

Then replay inbox events received after the recovery point from the source systems (runbook §5); their event IDs
make this safe.

## Release checklist

The full go-live checklist is in [runbook.md](runbook.md) §2.

1. Tag the release (`git tag v1.4.0 && git push origin v1.4.0`); the release workflow publishes the scanned images.
2. On the server: `cd /srv/fintrack/app && sudo git pull` (for changes under `deploy/`), then set
   `FINTRACK_VERSION=1.4.0` in `deploy/compose/.env`.
3. Take a backup: `sudo docker compose --profile ops run --rm backup`.
4. `sudo docker compose pull && sudo docker compose up -d`. The migration runs first (forward-only; never
   `migrate reset` or `db push`); if it fails the old containers keep running. The API, worker and web app are
   then replaced, a few seconds of downtime.
5. Check `sudo docker compose ps`, the inbox dead-letter count, and
   `sudo docker compose exec api node dist/ops/verify-database.js`.
6. Smoke: sign in, and the trial balance balances for each company.
7. Roll back by setting the previous `FINTRACK_VERSION` and `sudo docker compose up -d`. Migrations are written to be
   additive (new tables, new nullable or defaulted columns), so the previous version keeps running on the newer
   schema; a release whose migration is not says so in its notes. Never roll a migration back by hand.
