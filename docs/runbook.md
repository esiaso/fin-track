# Operations runbook

For the people who run FinTrack in production: what to set before go-live, what to watch, and what to do when something goes wrong. Deployment topology is in [deployment.md](deployment.md). Data protection duties (breaches, requests) are in [data-protection.md](data-protection.md).

## 1. Security settings

The API refuses to start in production (`NODE_ENV=production`) when a required setting is missing or unsafe, and the worker refuses without the encryption key. The error names each problem.

| Setting | Required in production | Notes |
|---|---|---|
| `JWT_SECRET` | Yes, at least 32 characters, not the development default | Shared with the SynergyOne identity service while tokens are HS256. Store it in the vault. |
| `JWT_ISSUER` | Defaults to `fintrack` | Tokens from any other issuer are refused. |
| `JWT_AUDIENCE` | Recommended | When set, tokens must name it in `aud`. |
| `JWT_ALGORITHM` | Defaults to `HS256` | Tokens signed with any other algorithm are refused, including unsigned (`none`) tokens. |
| `CORS_ORIGINS` | Yes, `https://` origins only, no `*` | The web app's address(es), comma-separated. |
| `PII_ENCRYPTION_KEY` | Yes | 32 bytes, base64. See key rotation below. |
| `TRUST_PROXY` | When behind a load balancer | Number of proxy hops (e.g. `1`) or the proxy subnet, so rate limits see the real client address. |
| `API_DOCS_ENABLED` | No | Swagger at `/api/docs` is off in production unless this is `true`. `docs/openapi.json` has the same content. |
| `OIDC_ISSUER` | Yes, `https://` | The SynergyOne identity provider's issuer URL. FinTrack reads `/.well-known/openid-configuration` from it. |
| `OIDC_CLIENT_ID` | Yes | FinTrack's client registration. Register `<web app>/login/callback` as redirect URI and `<web app>/login` as post-logout redirect. |
| `OIDC_CLIENT_SECRET` | If the client is confidential | Store it in the vault. |
| `OIDC_SCOPES`, `OIDC_ALGORITHMS` | Defaults `openid email profile`, `RS256,ES256,PS256` | Only asymmetric algorithms are accepted. |
| `AUTH_PASSWORD_LOGIN` | Defaults to `true` | `false` switches username and password sign-in off, leaving SynergyOne ID only (A-PWD-01). |
| `SESSION_TTL_SECONDS` | Defaults to `28800` (8 hours) | Length of a FinTrack session; at most 24 hours. |
| `AUTH_DIRECT_TOKENS` | Leave unset | In production with `OIDC_ISSUER` set, tokens that did not come through sign-in are refused. |
| `FX_RATE_MAX_AGE_DAYS` | Defaults to `7` | How old the latest approved exchange rate may be before foreign-currency documents are refused (A-FX-01). |

Every token must also carry a subject (`sub`) and an expiry (`exp`). A token without an expiry is refused.

### Response headers

* **API.** Every response carries `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a content security policy that allows nothing (the API serves JSON only) and `Cache-Control: no-store`, so financial and personal data are never cached. HSTS is added in production. `X-Powered-By` is removed.
* **Web app.** The content security policy only allows the app's own origin, and the API origin (`NEXT_PUBLIC_API_URL`). Sign-in at SynergyOne is a full-page navigation, and the API exchanges the code.
  * Nothing can be framed, and no plugins load.
  * Scripts and styles may be inline, because Next.js streams page data in inline scripts. There are no third-party scripts.
  * Both URLs are fixed at build time. Rebuild the web image if either changes.

### Rate limits

Limits are per caller per minute. A caller is the bearer token when there is one, otherwise the client address. People behind one hospital NAT therefore each get their own budget. Counts are kept in Redis, so they hold across API replicas. If Redis is unavailable, each replica counts on its own; a limiter failure never blocks traffic.

| Traffic | Default | Setting |
|---|---|---|
| Everything else | 600 | `RATE_LIMIT_PER_MIN` |
| Exports, downloads, payment files, pack builds, retention runs | 30 | `RATE_LIMIT_HEAVY_PER_MIN` |
| Integration (`/api/v1/integration/*`) | 3000 | `RATE_LIMIT_INTEGRATION_PER_MIN` |
| Any one client address, across all tokens | 6000 | `RATE_LIMIT_ADDRESS_PER_MIN` |

* A caller over the limit gets `429 RATE_LIMITED` with `Retry-After`. Every limited response carries `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`.
* Health checks and `/metrics` are never limited.
* `RATE_LIMIT_ENABLED=false` turns limiting off. Do this only for a load test.
* If CliniTrack or PeopleTrack get 429s during a backlog replay, raise `RATE_LIMIT_INTEGRATION_PER_MIN`. Their retries are safe because ingestion is idempotent.

## 2. Go-live checklist

1. Settings above are in the vault, and the API and worker start cleanly in production mode.
   * FinTrack is registered with SynergyOne Identity, `GET /api/v1/auth/config` shows `enabled: true`, and a finance user can sign in and out.
   * Every FinTrack user's email matches their SynergyOne account, so the first sign-in links them (A-SSO-03).
2. `prisma migrate deploy` has been run as the migrator role.
3. At least two all-company `DATA_PROTECTION_OFFICER` grants exist, maker and checker roles are held by different people, and at least one active person holds each of all-company System Administrator and Finance Controller (A-ACC-05). Create these first two grants in the database at go-live and record them in the go-live log; every later change goes through *Users & access*.
4. Integration secrets have been exchanged with CliniTrack, SupplyTrack and PeopleTrack, and the integration endpoint is reachable only privately or through mTLS.
5. The end-to-end suite has passed against the release candidate (see section 6).
6. Monitoring and alerts from section 3 are wired up.
7. If the company has foreign-currency payers, suppliers or bank accounts: the mappings `FX_REALISED`, `FX_UNREALISED`, `FX_CLEARING` and `BANK:<CCY>` for each currency exist, and approved rates are loaded for the current week.
8. The legal and finance sign-offs listed in [assumptions.md](assumptions.md) are recorded.
9. A restore from backup has been rehearsed with `deploy/scripts/restore-check.sh` (integrity check passes), and the restore time is within the target (A-OPS-06).
10. The production images come from a tagged release (scanned, with SBOM), and the database roles are set up from `deploy/postgres/roles.sql` with the API and worker connecting as `fintrack_app`.
11. M-PESA (Daraja), for each M-PESA account that pays or collects; see *M-PESA go-live* below.

### M-PESA go-live

FinTrack checks the settings it can see and refuses to move a Daraja connection to production until the required ones pass (*Cash & bank → Bank connections → Go-live checks*, or `GET /api/v1/banking/connections/:id/readiness`). A sent run is checked again before any money moves. The Equity Bank stub can never be moved to production.

Before go-live, with Safaricom:
1. The Daraja app is approved for production with the B2C (and, for collections, C2B) products, and Safaricom has issued the production consumer key and secret.
2. The B2C initiator exists on the M-PESA org portal with the *B2C ORG API initiator* role. Its password is encrypted with Safaricom's **production** certificate and base64-encoded: that is the security credential (344 characters for a 2048-bit certificate). The sandbox certificate does not work in production. FinTrack refuses a credential that is not an encrypted value.
3. The B2C utility account is funded, and the paybill or till that collects is known.

On the server:
4. `PUBLIC_API_URL` is the public HTTPS address Safaricom can reach. It must not contain words Safaricom blocks (mpesa, m-pesa, safaricom, exe, exec, cmd, sql, query), or a private address.
5. `DARAJA_BASE_URL` is **not** set (it points FinTrack at the test double).
6. `DARAJA_CALLBACK_IPS` lists Safaricom's callback addresses (recommended; a warning otherwise).

In FinTrack, by a cash approver:
7. Enter the production short codes, initiator name and credentials, and switch the connection to Production. FinTrack lists anything that stops it.
8. Choose **Register paybill URLs** (the registration is cleared whenever the environment or a short code changes).
9. Choose **Test sign-in and callback address**: Daraja must accept the consumer key and secret, and FinTrack must answer at its public address. No money moves; the test is in the audit trail.
10. Pay one small salary or supplier item through the run, check the receipt on the M-PESA portal, and confirm one paybill payment appears under *M-PESA paybill*. Record both in the go-live log.

### CliniTrack prices go-live

CliniTrack owns the price list (A-TAR-01, A-TAR-09). In this order:

1. Upgrade FinTrack, then CliniTrack. An older FinTrack acknowledges and drops the price list; if that happened, use *Resend prices to FinTrack* on CliniTrack's Integration screen after the upgrade.
2. Check under *Tariff → Chargemaster* that CliniTrack's services and prices have arrived. The audit log lists payers that CliniTrack prices for and FinTrack does not have (`unknownPayers`): add them, then resend.
3. In CliniTrack set `FINTRACK_INBOUND_TOKEN`; in FinTrack set `CLINITRACK_INBOUND_URL` (CliniTrack's API address followed by `/api/v1/integration/inbound/fintrack`) and `CLINITRACK_INBOUND_TOKEN` (the same token), for the API and the worker. From then on an approved price change starts only when CliniTrack accepts it.

A price change that stays *Waiting for CliniTrack* shows the last problem on its page; one *Refused by CliniTrack* shows the reason and can be sent again once that is put right.

## 3. Monitoring

| Signal | Where | Alert when |
|---|---|---|
| Liveness and readiness | `/health/live`, `/health/ready` (database and Redis) | Readiness fails for 2 minutes |
| HTTP latency and errors | `fintrack_http_request_duration_seconds` on `/metrics` | 5xx above 1% for 5 minutes, or p95 above 2 s |
| Rate limiting | The same metric with `status="429"` | A steady stream from one integration source, or from many users at once |
| Inbox processing | `fintrack_inbox_events_total`; *Integration* screen | Any dead-lettered event; inbox backlog older than 15 minutes |
| Audit chain | `GET /api/v1/audit/verify` (daily) | `valid` is false |
| Exchange rates | *Exchange rates*; dead-lettered events with `FX_RATE_MISSING` | No approved rate for a currency in use for more than 2 business days |
| Finance intelligence | *Analyses & officers*; worker log | The daily analysis failed or is partly done two days running, or a result was refused |
| Data protection | *Data protection* screens | A retention run failed, or a data request is overdue |

## 4. Routine operations

* **Dead-lettered events.** Open *Integration*, read the error, and fix the cause: usually a missing mapping, a closed period or a source-side defect. A missing `REVENUE:` mapping is set under *General ledger → Revenue accounts*. Then replay the event (`POST /api/v1/integration/inbox/{id}/replay`). Replays never double-post.
* **Exchange rates.** Each business day Treasury imports the CBK indicative rates file (*Exchange rates → Import daily rates*) and a Finance Controller or Chief Accountant approves it. A corrected rate is entered for the same day and approved; it replaces the old one for postings from then on. Events that dead-lettered for a missing rate are replayed after approval.
* **Period close.** Approve the month-end closing rates, then prepare and approve the *FX revaluation* as at the last day of the month (it reverses on the first day of the next). Soft-close the period, clear the exception queues (AP matching, unapplied cash, unreconciled bank lines), check the trial balance and the sub-ledger reconciliations, then lock.
* **Encryption key rotation (`PII_ENCRYPTION_KEY`).** Not yet automated (assumption A-OPS-02). Until it is, the key stays in KMS with access restricted to the deployment pipeline.
* **JWT secret rotation.** `JWT_SECRET` now only signs FinTrack's own sessions. Rotating it signs everyone out; they sign in again.
* **Joiners.** HR confirms the start date. The System Administrator adds the person on *Users & access* with the email of their SynergyOne account, then uses *Ask for a role* with the role, the company or facility and the HR reference. The Finance Controller approves it on *Access approvals*. The person signs in on their first day.
* **Passwords.** For someone who needs a password or forgot it, the System Administrator writes a reason on *Users & access* and chooses *Ask for a password*. The Finance Controller checks with the person that they asked, approves it on *Access approvals*, and passes on the temporary password shown there in person or by phone. After five wrong attempts, password sign-in waits 15 minutes.
* **Movers.** Ask for the new role first and, once approved, ask to remove the old one. A role pair that conflicts (A-ACC-03) is flagged to the approver; keep any overlap short and say why.
* **A person leaves or loses a device.** On *Users & access*, choose the person and *Disable now* with the reason. Their sessions end at once and their tokens stop within 15 seconds. Also disable them at SynergyOne; doing it only there does not stop a FinTrack password. For a lost device only, *End sessions* signs them out everywhere without disabling them.
* **Access review (quarterly).** The System Administrator downloads *Access review (CSV)* on *Users & access* and sends it to each Finance Controller, who confirms every person and role for their company. Removals go through *Ask to remove*. Keep the signed file with the audit evidence.
* **Sign-in fails for everyone.** Check `GET /api/v1/auth/config` (`enabled: false` means the provider cannot be reached or reports a different issuer), then the API log for `SSO_UNAVAILABLE`.
* **Backups.** Check each morning that last night's dump and the off-site copy succeeded (`/var/log/fintrack-backup.log`; alert on a failure, or on `/srv/fintrack/wal` not changing for 15 minutes). Every quarter, run the restore rehearsal (`deploy/scripts/restore-check.sh`) on the latest dump and record the time taken.
* **Releases.** Follow the release checklist in [deployment.md](deployment.md). A vulnerability that blocks a release is fixed by updating the dependency or base image; accepting it instead needs IT security's written agreement and an entry in `.trivyignore` with a review date.
* **Finance intelligence.** An analysis that says a part *does not agree* with the ledger has stopped that part on purpose: compare the two totals shown, find the journal or sub-ledger record behind the difference, then choose *Analyse now*. If every analysis fails, check that the `intelligence` container is healthy and has the same `INTELLIGENCE_SERVICE_TOKEN` as the API and worker. FinTrack works normally without it.
* **Reports.** Scheduled packs run from the worker. A failed run shows on *Reports → Schedules* and can be re-run with *Run now*.

## 5. Incidents

* **Suspected token or secret leak.** Rotate `JWT_SECRET` (all sessions end) or the affected `INTEGRATION_SECRET_*`. Then check the access log and the audit trail for the period of exposure.
* **Personal data breach.** Follow [data-protection.md](data-protection.md) §5. The ODPC must be notified within 72 hours.
* **Unbalanced or wrong postings.** The database refuses unbalanced journals, so a wrong posting is a mapping or source problem. Correct it by reversal (the journal's *Reverse* action, or a corrected source version). Never edit tables directly.
* **Database restore.** Restore to a point in time (or the latest nightly dump), run `node dist/ops/verify-database.js` against it, then replay inbox events received after the restore point from the source systems. Their event IDs make this safe.

## 6. End-to-end tests

The browser suite (`apps/web/e2e`, Playwright) runs against the UAT company ([uat/README.md](uat/README.md)), signs in as its users and checks:

* Every page in the sidebar, as the finance controller: it loads with no error notice, no failed API call, no console error (CSP violations included) and no request to another host.
* Every page as an auditor, an AP officer, a data protection officer and an accountant: no server errors, crashes or outside requests. "Not permitted" is expected on pages outside a role.
* A manual journal from draft to posted. The maker cannot approve their own journal; a second person approves and posts.
* A supplier payment run: the AP officer prepares it and cannot approve it; the chief accountant approves; treasury releases it and records the payment.
* A finance intelligence finding opened to its source journals; the person who entered them cannot investigate it, and another officer closes it.
* An unmatched corporate remittance applied to invoice lines: applying more than was received is refused, and the rest stays unapplied.
* The *On this page* menu on long pages: it lists the page's sections, jumps to them, and can be hidden.
* Numbered pages on long lists: the oldest audit entry can be reached, and going back returns to the page a record was opened from.
* Signed-out visitors are sent to sign-in, and pages carry the security headers.

CI runs the suite on every pull request, on a freshly migrated database with the UAT company built. To run it locally, use a fresh database with the API, worker, intelligence engine and web app running against it (`INTELLIGENCE_DAILY_RUN=false` on the worker; `next start`, so the production CSP applies):

```bash
pnpm --filter @fintrack/api uat:build
pnpm --filter @fintrack/web exec playwright test
```

The payment-run and remittance tests act on UAT documents. Re-running them needs a rebuilt UAT company.

### Concurrent settlement load test

`pnpm --filter @fintrack/api load:settlement` (CI runs it after the browser tests) uses the tokens from the UAT build:

* 25 people schedule the same supplier invoice in full at the same moment.
* 25 allocations of the same unapplied cash go to the same open item.
* Several users hammer the busiest screens' reads.

Exactly one payment and one allocation may succeed, and there may be no server errors. The read p95 must stay under `LOAD_P95_MS` (default 1500 ms); `LOAD_CONCURRENCY` sets the race size. The test changes data, so never run it on the environment the finance team is testing.

The tests sign in with tokens from `apps/api/scripts/dev-tokens.ts`, which refuses to run in production. Point the suite at another environment with `E2E_BASE_URL` and `NEXT_PUBLIC_API_URL`.
