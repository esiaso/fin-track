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
compose file is for local and demo use; production uses the images and chart below.

## Tests

```bash
createdb fintrack_test          # or TEST_DATABASE_URL=...
pnpm --filter @fintrack/shared test
pnpm --filter @fintrack/api test   # unit + integration against real PostgreSQL
pnpm --filter @fintrack/web exec playwright test   # browser end-to-end; API, worker and web must be running
```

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
* Worker schedules (env): `REPORT_SWEEP_INTERVAL_MS` (60 s), `DP_RETENTION_INTERVAL_MS` (24 h).
* Appoint at least two people with an all-companies `DATA_PROTECTION_OFFICER` grant, and the first all-company
  System Administrator and Finance Controller (A-ACC-05).
* **First administrators.** A new install has no users, so nobody can sign in. Create the first system administrators
  with `node dist/cli/create-admin.js --email <email> --name "<name>"` in the API image (exit code 2 = refused, for
  example the email already has an account). Create two: access changes are maker-checker, so one administrator
  cannot grant access alone. They sign in through SynergyOne ID with that email; FinTrack links the identity at first
  sign-in, and they give everyone else access from the Access screens.

## Images

Two images, built from this repository by the [release workflow](../.github/workflows/release.yml) for every version
tag (`v1.4.0`) and published to `ghcr.io/<owner>/fintrack-api` and `fintrack-web` with an SBOM and build provenance.
A release is refused while an image has a critical or high vulnerability with a fix available (accepted exceptions
go in `.trivyignore` with a reason). Every pull request also builds both images and starts them the production way
(CI job `images`).

| Image | Runs | Command |
|---|---|---|
| `fintrack-api` | API (default) | `node dist/main.js` |
| | Worker | `node dist/worker.js` |
| | Migrations (release step, as `fintrack_migrator`) | `node_modules/.bin/prisma migrate deploy` |
| | Database integrity check | `node dist/ops/verify-database.js` |
| | First system administrator (new install) | `node dist/cli/create-admin.js --email <email> --name "<name>"` |
| `fintrack-web` | Web app | `node apps/web/server.js` |

Both run as user 1000 with a read-only root filesystem: give them a writable `/tmp`, and the web app
`/app/apps/web/.next/cache`. Pin images by version (or digest), never `latest`.

## Kubernetes (Helm)

The chart in [`deploy/helm/fintrack`](../deploy/helm/fintrack) runs the API, worker and web app with the settings
above: non-root, read-only pods with no service-account token, zone spreading, disruption budgets, network policies,
one ingress with TLS, an optional private ingress for integrations, the migration job as a pre-install/pre-upgrade
hook, and an optional nightly backup CronJob. PostgreSQL and Redis are external.

```bash
# once per environment
psql "$ADMIN_URL" -v db=fintrack -v migrator_password="'…'" -v app_password="'…'" -f deploy/postgres/roles.sql
kubectl -n fintrack create secret generic fintrack-app --from-env-file=app.env           # or External Secrets
kubectl -n fintrack create secret generic fintrack-migrator --from-literal=DATABASE_URL='postgresql://fintrack_migrator:…'

# each release
helm upgrade --install fintrack deploy/helm/fintrack -n fintrack -f values-production.yaml --set image.tag=1.4.0 --wait
```

`values-production.yaml` sets at least `host`, `ingress.className`, `ingress.tlsSecretName` (or cert-manager
annotations), `config.OIDC_ISSUER` and `networkPolicy.ingressControllerNamespace`. The chart needs Kubernetes 1.30 or
later.

## Backups and restore

* **Continuous:** the database service's point-in-time recovery (keep at least 35 days).
* **Nightly logical dump:** [`deploy/scripts/backup.sh`](../deploy/scripts/backup.sh) (the chart's `backup` CronJob,
  or cron on a host) writes a checksummed `pg_dump` to encrypted storage outside the database's failure domain and
  keeps 35 days.
* **Restore rehearsal, every quarter and before go-live:**
  [`deploy/scripts/restore-check.sh`](../deploy/scripts/restore-check.sh) restores a dump into an empty scratch
  database and runs the integrity check: every migration finished, the audit hash chain intact and every posted
  journal balanced. It exits non-zero if anything is wrong. Record the restore time against the target (A-OPS-06).

## Release checklist

The full go-live checklist is in [runbook.md](runbook.md) §2.

1. Tag the release (`git tag v1.4.0 && git push origin v1.4.0`); the release workflow publishes the scanned images.
2. Take a backup (or confirm last night's) before a release with migrations.
3. Deploy: the migration job runs first as `fintrack_migrator` (forward-only; never `migrate reset` or `db push`
   against a shared database); if it fails the old version keeps serving. Then the API, worker and web app roll.
4. Check `/health/ready`, the inbox dead-letter count and the outbox backlog, and run
   `node dist/ops/verify-database.js` in an API pod.
5. Smoke: sign in, and the trial balance balances for each company.
6. Roll back by deploying the previous image tag. Migrations are written to be additive (new tables, new nullable or
   defaulted columns), so the previous version keeps running on the newer schema; a release whose migration is not
   says so in its notes. Never roll a migration back by hand.
