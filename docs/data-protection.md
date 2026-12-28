# Data protection (Kenya Data Protection Act, 2019)

This page gives the data protection officer and legal counsel what they need for the data protection impact assessment (DPIA) and the registration with the Office of the Data Protection Commissioner (ODPC). FinTrack is part of a hospital's processing of health and payroll data. Health data is sensitive personal data under the Act, so a DPIA is expected before go-live (assumption A-DP-01).

**Every period and deadline below is a proposed default.** Legal counsel must confirm them against the Act and the Data Protection (General) Regulations, 2021 before go-live; they are listed as A-DP-* in [assumptions.md](assumptions.md).

## 1. What FinTrack holds (record of processing)

FinTrack is the financial system of record. It holds the money side of care and employment, not clinical or HR records. The live inventory is served at `GET /api/v1/privacy/inventory` and shown under *Data protection → Retention & holds*.

| About | Data | Source | Purpose | Protection |
|---|---|---|---|---|
| Patients | Pseudonymous patient reference, invoice and payment amounts, collection notes | CliniTrack | Billing, collection and reconciliation | No names, ID numbers or phone numbers are received. Statement and open-item reads are logged. |
| Patients | Payer membership reference (already redacted by CliniTrack) | CliniTrack | Claims to SHA and insurers | Removed from raw events after the retention period. |
| Employees | Pseudonymous employee reference, net pay, pay components | PeopleTrack | Payroll expense, liabilities, net pay | No names, ID numbers or KRA PINs. Batch detail reads are logged. |
| Employees | Bank account or M-PESA number | PeopleTrack | Paying net salary | AES-256-GCM at rest, including inside stored raw events (since Increment 9). Shown masked. Decrypted only for the treasury user releasing a pay run, and logged. |
| Doctors | Name, contracts, entitlements, statements | FinTrack users, CliniTrack | Doctors' fee settlement | Statement reads and doctor-fund pack exports are logged. |
| Doctors | Bank account or M-PESA number | FinTrack users | Paying doctor fees | AES-256-GCM at rest. Revealed only to pay-execute holders, and logged. |
| FinTrack users | Who prepared or approved the records in a finance intelligence finding, who investigated it and the outcome | FinTrack | Checking unusual transactions | The analysis engine gets no names. Findings are limited by role and facility, are worded as questions, and cannot be handled by the people involved. |
| FinTrack users | Name, work email, roles, actions | SynergyOne sign-in | Access control and accountability | Hash-chained audit log. Append-only access log. |

**Lawful basis (proposed; counsel to confirm):** performance of the contract of care and employment; legal obligations under tax, NSSF/SHIF, housing levy and company law; the hospital's legitimate interest in collecting debts. FinTrack does not rely on consent.

**Data minimisation by design.** The integration contract (`packages/shared/src/events.ts`) only accepts pseudonymous references. CliniTrack and PeopleTrack keep the identity mapping. To answer a request, the DPO identifies the person in the source system first, then searches FinTrack by reference.

## 2. Security measures

* **Encryption.** Payee numbers are encrypted with AES-256-GCM (`PII_ENCRYPTION_KEY` from KMS; the API and worker refuse to start in production without it).
  * Each payee number is sealed (`pii:v1.…`) when the event arrives, before it is stored. Handlers decrypt it in memory.
  * The integration inbox and trace screens show it as `[encrypted]`.
  * Rows stored before Increment 9 are sealed by the next retention run.
* **Access control.** Role-based permissions are scoped by company and facility, with separation of duties on every financial approval. Retention policy and legal holds need a grant that covers all companies.
* **Finance intelligence.** The analysis engine runs on the hospital's own server and gets amounts, dates and random identifiers. Patient balances are not analysed one by one, and payroll only as totals per account. An outside language model is off by default; switching it on sends amounts and finding texts without names to Anthropic, which keeps them for 30 days, and needs the DPO's agreement (A-FI-07).
* **Access log.** Every view of a patient statement, open items or invoice list for a patient, every payroll batch detail view, every pay-run payment file, every doctor statement and doctor payee reveal, every export of a pack with doctor data and every data-request export is logged. The log records who, when, about whom, what and how many records.
  * The database sets the time.
  * Rows cannot be changed. Only rows older than a year can be deleted, and only by retention.
  * The log is shown under *Data protection → Access log*, with a 30-day volume summary per person.
* **Audit trail.** Policy changes, legal holds, retention runs and data requests are written to the hash-chained audit log.
* **Transport and hosting.** TLS everywhere. The integration endpoint is reachable only from the private network or through mTLS. The database is encrypted at rest with point-in-time recovery (see [deployment.md](deployment.md)).
* **Logs.** Request bodies and auth headers are redacted from application logs. Handlers never echo payload values into errors.

## 3. Retention

The worker applies the policy daily (`DP_RETENTION_INTERVAL_MS`, default 24 h). A data protection officer can preview it or run it under *Retention & holds*. Every run is recorded with counts.

| Records | Action | Default | Minimum | Clock |
|---|---|---|---|---|
| Personal fields in raw integration events (patient, debtor, encounter, employee references; payee details) | Redact | 90 days | 30 days | From processing; only finished events, never ones that may be retried |
| Stored report pack files | Delete the file, keep the run record and SHA-256 | 365 days | 30 days | From the build |
| Personal data access log | Delete | 730 days | 365 days | From the access |
| Financial records (journals and sub-ledgers) | Review only: counted, never deleted automatically | 7 years | 7 years | From the posting date |

**Legal holds** stop retention for one record class or for all classes, and for one company or all. Use them for tax audits, litigation or regulator enquiries. Someone other than the person who placed a hold must release it.

## 4. Data subject requests

Requests are logged under *Data protection → Data requests*, against a patient or employee reference or a doctor code. The response is due:

| Request | Due (proposed) |
|---|---|
| Access | 7 days |
| Rectification, erasure, objection | 14 days |

* **Access.** The officer exports everything FinTrack holds for the reference, as Excel or JSON. Payment details are masked and nothing is decrypted. The export is logged, and an access request cannot be closed as fulfilled without one.
* **Rectification.** Fix the data in the source system. The corrected event flows to FinTrack as a new version. FinTrack never edits posted financial history; it reverses and reposts.
* **Erasure and objection.** Financial records must be kept for the statutory period. Such requests are usually refused for those records, with the legal ground recorded, and processing is restricted to that purpose. Personal fields in raw events are redacted by retention anyway.

Overdue requests are flagged. Every step is in the audit trail.

## 5. Breaches

The Act requires the ODPC to be notified of a breach within 72 hours of becoming aware of it, and the people affected without undue delay where there is a real risk of harm. Inputs FinTrack provides for an investigation:

* The access log, to see who saw what and when.
* The audit trail, with `GET /api/v1/audit/verify` to prove it has not been altered.
* Integration inbox history and posting traces.

## 6. For the DPIA

Points the assessment should cover:

* The pseudonymisation boundary with CliniTrack and PeopleTrack.
* Encryption key management (KMS, rotation).
* Who holds pay-execute permissions.
* Access-log review cadence.
* Hosting location and any cross-border transfer (backups, managed database region).
* The processor agreement with the hosting provider.
* The retention periods above.

## Open decisions (sign-off)

* **A-DP-01:** the retention periods above, and the 7-year financial records period.
* **A-DP-02:** the request deadlines (7 and 14 days).
* **A-DP-03:** whether employee payee details should be removed when no net pay has been due for a year (leavers). This is not implemented: today they stay encrypted until PeopleTrack sends an update.
* **A-DP-04:** whether group-wide officers should be able to see every company's access log, or each company should appoint its own.
