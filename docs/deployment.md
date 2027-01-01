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
(cd apps/intelligence && python -m pytest -q)   # engine; see apps/intelligence/README.md
pnpm --filter @fintrack/web exec playwright test   # browser end-to-end; API, worker and web must be running
```

The API's intelligence tests start the real engine with `python3` (or `INTELLIGENCE_PYTHON`, for example `apps/intelligence/.venv/bin/python`). Without its packages they are skipped, except in CI, where that is an error.

## Production topology

* **PostgreSQL 16**, managed or run by an operator: highly available, point-in-time recovery, encrypted at rest. Two
  roles from [`deploy/postgres/roles.sql`](../deploy/postgres/roles.sql): `fintrack_migrator` owns the schema and runs
  migrations at release time; `fintrack_app` is what the API and worker use (data only: no DDL, no TRUNCATE, cannot
  touch the append-only triggers or the migration history). Run the script again after the first migration.
* **Redis 7** with persistence (AOF) for the queues and shared rate limits. Losing Redis is tolerated: the worker
  sweeper re-queues from the database.
* **api**: 2 or more replicas. **worker**: 2 or more (safe to scale: SKIP LOCKED and advisory locks). **web**: 2 or more.
* **One public address.** The web app and the API share a host: `/api` goes to the API, everything else to the web
  app. The production web image is built for that (`NEXT_PUBLIC_API_URL=/api/v1`), so the same image serves every
  environment. `/api/v1/integration` is not offered on the public address; CliniTrack, SupplyTrack and PeopleTrack
  call the API on the private network. `/health/*` and `/metrics` are on the API port only.
* Security settings (`JWT_SECRET`, `CORS_ORIGINS` = the public https origin, `TRUST_PROXY`, rate limits) are in
  [runbook.md](runbook.md); the API refuses to start in production with unsafe values.
* Secrets come from the secret manager, never from files in images: `DATABASE_URL` (app and migrator), `REDIS_URL`,
  `JWT_SECRET`, `INTEGRATION_SECRET_*`, `PII_ENCRYPTION_KEY`, `OIDC_CLIENT_SECRET` if the client has one.
* Worker schedules (env): `REPORT_SWEEP_INTERVAL_MS` (60 s), `DP_RETENTION_INTERVAL_MS` (24 h), `FOP_FREEZE_INTERVAL_MS` (6 h; freezes finance operations KPI results), `CREDIT_SWEEP_INTERVAL_MS` (1 h; re-checks payment plans and credit status), `DUNNING_INTERVAL_MS` (24 h; produces the day's letters), `FORECAST_SNAPSHOT_INTERVAL_MS` (6 h; freezes this week's cash forecast once per company).
* Supporting documents (Increment 24): `STORAGE_DRIVER=s3` with `S3_BUCKET`, `S3_ENDPOINT` (MinIO or another S3-compatible store; leave unset for AWS), `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (secrets), `S3_FORCE_PATH_STYLE` (default true when an endpoint is set) and `S3_CREATE_BUCKET=true` to create the bucket at start-up. The API refuses to start in production with the local driver unless `STORAGE_ALLOW_LOCAL=true`; in development the local driver writes to `STORAGE_LOCAL_DIR` (default `apps/api/var/documents`). Turn on bucket versioning or object locking where the store offers it: FinTrack never deletes a document and checks each file's SHA-256 on download.
* `COMPLIANCE_SWEEP_INTERVAL_MS` (6 h; also at worker start): creates compliance due items a year ahead and emails licence renewal reminders once per licence and stage.
* `TARIFF_SWEEP_INTERVAL_MS` (24 h; also at worker start): lays out each department's tariff reviews to the end of next year.
* Finance intelligence (Increment 28): `INTELLIGENCE_URL` (the engine's private address; empty turns analyses off) and `INTELLIGENCE_SERVICE_TOKEN` (a secret of at least 16 characters, the same on the API, worker and engine). `INTELLIGENCE_DAILY_RUN=false` stops the daily analysis; `INTELLIGENCE_SWEEP_INTERVAL_MS` (15 s) is how often the worker looks for one to run. The engine alone reads `INTELLIGENCE_LLM_ENABLED`, `ANTHROPIC_API_KEY` and `INTELLIGENCE_LLM_MODEL`; with the language model on, allow it outbound https to `api.anthropic.com`. **Upgrading an existing server:** add `INTELLIGENCE_SERVICE_TOKEN` to `.env` first, or Compose refuses to start.
* Banking adapters (Increment 27): `PUBLIC_API_URL` (the API's public https base, e.g. `https://fintrack.example/api/v1`; Daraja posts results there), `DARAJA_CALLBACK_IPS` (optional, comma-separated Safaricom callback addresses), `BANK_SWEEP_INTERVAL_MS` (5 min; asks the bank about payments still out and applies finished ones), `DARAJA_TIMEOUT_MS` (15 s). `DARAJA_BASE_URL` is for the test double only; never set it in production. Daraja and Equity credentials are entered on the Bank connections screen and stored encrypted with `PII_ENCRYPTION_KEY`. Allow outbound https to `api.safaricom.co.ke` (and `sandbox.safaricom.co.ke` for UAT), and inbound from Safaricom to `/api/v1/banking/daraja/*`.
* Data feeds (Increment 26) need no new settings. Before go-live, agree with each app when it starts sending the new events and fields (`clinitrack.billing.daily_summary` after each business day closes, `supplytrack.stock_out.monthly` after each month ends), set each payer's claim submission window, and approve the unbilled note age and time-bar warning days in the rules table.
* Email for credit control letters: `MAIL_TRANSPORT` (`mailtrap`, or `none` to print only; `memory` is for tests), `MAILTRAP_API_TOKEN` (a secret), `MAILTRAP_API_URL` (default `https://send.api.mailtrap.io/api/send`), `MAIL_FROM` and `MAIL_FROM_NAME`. Without a token, letters can only be printed.
* Appoint at least two people with an all-companies `DATA_PROTECTION_OFFICER` grant, and the first all-company
  System Administrator and Finance Controller (A-ACC-05).
* **First administrators.** A new install has no users, so nobody can sign in. Create the first system administrators
  with `node dist/cli/create-admin.js --email <email> --name "<name>"` in the API image (exit code 2 = refused, for
  example the email already has an account). Create two: access changes are maker-checker, so one administrator
  cannot grant access alone. They sign in through SynergyOne ID with that email; FinTrack links the identity at first
  sign-in, and they give everyone else access from the Access screens.
  Without SynergyOne ID, add `--with-password`: the command prints a temporary password, once.
* **Password recovery from the server.** `node dist/cli/create-admin.js --email <email> --reset-password` gives an
  existing person a temporary password when nobody can approve one on screen, such as an only Finance Controller who
  is locked out. It is recorded in the audit trail; note who ran it in the operations log.
FinTrack runs on **one Linux server with Docker Compose** (A-OPS-05), from [`deploy/compose`](../deploy/compose):

| Service | What it is |
|---|---|
| `caddy` | HTTPS on ports 80/443 for `https://FINTRACK_HOST`: `/api` to the API, everything else to the web app. The integration endpoint is refused there and offered only on port 8443 of the private interface. |
| `web` | Next.js web app (read-only, non-root). |
| `api` | NestJS API (read-only, non-root), connecting as `fintrack_app`. |
| `worker` | Inbox, outbox, schedules and retention (same image as the API). |
| `intelligence` | Finance intelligence engine (Python, read-only, non-root, no database access, no published port). |
| `migrate` | Release step: `prisma migrate deploy` as `fintrack_migrator`. Nothing new starts unless it succeeds. |
| `grants` | Re-applies [`deploy/postgres/roles.sql`](../deploy/postgres/roles.sql) after migrating. |
| `postgres` | PostgreSQL 16; every write-ahead log segment is archived to `/srv/fintrack/wal` (at least every 5 minutes). |
| `redis` | Redis 7 with append-only persistence and a password, for queues and shared rate limits. |
| `minio` (profile `minio`, on by default) | MinIO document store for supporting documents, data in `/srv/fintrack/minio`. Replace it with any S3-compatible store by setting `S3_ENDPOINT` and the keys (A-GOV-03). |
| `backup` (profile `ops`) | Nightly logical dump, run from cron. |

Database roles: `fintrack_migrator` owns the schema and runs migrations; `fintrack_app` (the API and worker) can
only read and write data: no DDL, no TRUNCATE, cannot touch the append-only triggers or the migration history.
Nothing but Caddy publishes a port; PostgreSQL and Redis are reachable only inside the Compose network.

## Images

Three images, built from this repository by the [release workflow](../.github/workflows/release.yml) for every version
tag (`v1.4.0`) and published to `ghcr.io/<owner>/fintrack-api`, `fintrack-web` and `fintrack-intelligence` with an SBOM and build provenance.
A release is refused while an image has a critical or high vulnerability with a fix available (accepted exceptions
go in `.trivyignore` with a reason). Every pull request builds all three images and starts the production stack from
them (CI job `images`).

| Image | Runs | Command |
|---|---|---|
| `fintrack-api` | API (default) | `node dist/main.js` |
| | Worker | `node dist/worker.js` |
| | Migrations (as `fintrack_migrator`) | `node_modules/.bin/prisma migrate deploy` |
| | Database integrity check | `node dist/ops/verify-database.js` |
| | First system administrator (new install) | `node dist/cli/create-admin.js --email <email> --name "<name>"` |
| `fintrack-web` | Web app | `node apps/web/server.js` |
| `fintrack-intelligence` | Analysis engine | `uvicorn fintrack_intelligence.main:app` |

All run as user 1000 with a read-only root filesystem. The web image calls the API on its own address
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
   */5 * * * * root  rsync -aR --delete-after /srv/fintrack/./wal /srv/fintrack/./backups /srv/fintrack/./minio backup-host:/fintrack/   # or rclone to object storage
   ```
   The off-site copy is what protects against losing the server: copy `/srv/fintrack/backups`,
   `/srv/fintrack/wal` and the document store `/srv/fintrack/minio` (or replicate the bucket) every 5 minutes to storage in another building or region, encrypted at rest.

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
