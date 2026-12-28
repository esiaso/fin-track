# Finance intelligence (Increment 28)

The finance intelligence agent reads FinTrack's own records, points out what deserves a look, and forecasts budgets and cash. It recommends; people decide and act through the approvals FinTrack already has.

This first phase covers anomaly detection, budget intelligence and cash-flow forecasting. What was left for later is listed at the end.

## How it works

```mermaid
flowchart LR
  subgraph FinTrack
    L[(Ledger and sub-ledgers)] -->|read-only transaction| S[Sources and control totals]
    S -->|figures and opaque ids| C[Engine client]
    C --> K[Checks on the answer]
    K --> F[(fi_ tables)]
    F --> UI[Dashboard, findings, investigation]
    F --> O[(Audit trail and outbox)]
  end
  C <-->|private network, bearer token| E[Intelligence engine: Python, FastAPI]
  E -.->|optional, off by default| LLM[Claude API]
  O --> SO[SynergyOne Intelligence]
```

1. **Read.** The worker reads the records in one PostgreSQL transaction set to `READ ONLY` and repeatable read. The database itself refuses a write there.
2. **Tie to the ledger.** Each part compares control totals with the ledger at the same moment: expenditure by account, spending on the budget report, bank balances and their movement. If a total differs by a cent, that part stops and nothing in it is analysed.
3. **Analyse.** The engine receives amounts, dates and random identifiers. It does not get names, document numbers, descriptions or patient references. It has no database access and keeps nothing.
4. **Check the answer.** FinTrack refuses a finding that names a record it did not send, or claims more exposure than its records hold. It refuses a forecast that changes a booked amount, a budget or an actual, or that does not add up week by week. Refusals are listed on the analysis.
5. **Store and assign.** Names and references are filled in by FinTrack. The finding goes to the officer named for that area, unless they worked on the records it is about.

An analysis runs once a day per company, and a finance controller or chief accountant can start one at any time, also for an earlier date. An analysis of an earlier date may add findings but never changes newer ones.

The figures on the dashboard (revenue, expenditure, ageing, collections, departments) are read from the ledger and sub-ledgers when the page opens. Only the parts marked as forecast come from an analysis.

## What it cannot do

| The agent must not | How that is ensured |
|---|---|
| Post journals | No route posts. A proposed correction becomes a **draft** through the ordinary manual-journal service, only when an accountant with `journal:create` asks for it. Someone else approves and posts it. |
| Approve payments, change budgets, bank reconciliations or posted records, write off debts | The analysis reads in a read-only transaction and writes only to `fi_` tables, the audit trail and the outbox. An integration test takes a digest of the journals, invoices, payment runs, receivables, write-offs, budgets and statement lines before and after an analysis and compares them. |
| Calculate official balances with a language model | The model never sees a balance to calculate. It may only reword an explanation already written, and a rewording with a figure that is not in the evidence is thrown away. |

## Findings

Every finding has a reference number (`FI-000001`), category, financial period, department or cost centre, account, source transactions, exposure, risk, evidence, explanation, confidence, recommended action, officer and status.

* **Exposure** is the amount at stake in base currency: the later invoice of a pair, the part of a payment above the usual amount, the overrun.
* **Confidence** is a guide from 0 to 100% that rises with the clarity of the signs and the length of the history. It is not a probability; closed findings show how often each rule was right (*Analyses & officers*).
* **Risk** compares exposure with the smallest amount worth raising (rules table `INTELLIGENCE_MATERIALITY`, default 10,000): from 5 times it is medium, from 20 times high. Confidence of 80% or more moves it up one level and under 60% down one. Unspent budget is never more than medium.

### Rules

| Rule | Fires when |
|---|---|
| Duplicate invoice | Same supplier and amount within 60 days, and the numbers differ by one typing slip or the dates are the same. Consecutive numbers are not typing slips. |
| Duplicate payment, receipt, bank line, journal | Two payments of one amount to one supplier within 10 days in different runs; one payment reference on two receipts; identical bank lines; manual journals with the same lines within days |
| Unusual payment amount, unusual cash movement | Far from the median of the same supplier or bank account (robust score of 3.5 or more on a log scale, and at least 2 or 5 times the usual amount); needs 8 others to compare with |
| New supplier, large payment | A first payment within 30 days of the supplier's registration, in the largest tenth of all supplier payments |
| Unusual frequency, split below limit | At least five payments to a supplier in a week and three times the usual number; several runs within five days, each under the two-person release limit and together above it |
| Manual journal to check | Several signs together: entered late in another month, at night or a weekend, a round amount, revenue changed by hand, far larger than others |
| Unusual write-off or credit note | Far larger than earlier ones |
| Supplier on a new account | An invoice charged to an account none of the supplier's earlier invoices used |
| Expenditure trend | A month's spending on an account and facility far above its own history; needs five earlier months |
| Budget overrun, forecast overrun, underused | See *Budget forecast* |
| Cash short, cash at risk | See *Cash forecast* |
| Delayed receivable | A payer is more than 30 days later than its own habit |
| Collections falling | Collected share of billing has dropped against earlier months; needs six |

A rule without enough records says so on the analysis instead of guessing. Lasting conditions (budgets, cash, a late payer) keep one open finding that is brought up to date, not a new one each month.

### Investigation

```mermaid
stateDiagram-v2
  [*] --> OPEN
  OPEN --> ASSIGNED: taken or assigned
  ASSIGNED --> INVESTIGATING: officer starts
  INVESTIGATING --> CLOSED: officer concludes (low, medium)
  INVESTIGATING --> AWAITING_REVIEW: officer concludes (high, critical)
  AWAITING_REVIEW --> CLOSED: second person accepts
  AWAITING_REVIEW --> INVESTIGATING: second person sends back
```

The outcome is *confirmed*, *explained* or *false alarm*, with a written resolution. Nobody can investigate or review a finding about records they prepared or approved, and nobody reviews their own conclusion; the API and database constraints both enforce this. A closed finding, its history and its transactions cannot be changed or deleted.

### Who sees what

`intelligence:read` opens the pages; `intelligence:investigate` works on findings; `intelligence:manage` starts analyses, names officers and reviews. On top of that a person sees only findings about records they may read: payables findings need `ap:read`, payroll findings `payroll:read`, and so on, limited to their facility where the grant is. A finding someone may not see answers *not found*. The new role *Hospital Executive* reads the dashboard and findings without payroll and changes nothing.

## Budget forecast

Per vote head: spending in whole months so far, plus the average month for the months left. From six months of history, the last three count more. The forecast is never below what is spent and ordered. The likely range (about 80%) comes from how much the months vary. With under two months of spending the forecast uses the share of the year gone, or says it is too early.

*Over* means the budget report already shows less than nothing available, counting orders and requests. *Likely to go over* is a forecast more than 5% above budget. *Underused* is a forecast below 70% of budget once half the year has gone.

## Cash forecast

Thirteen weeks, starting from the ledger's bank balances. It starts from the items already booked on the *Cash forecast* page (invoices due, payroll, statutory payments and so on). From twelve weeks of bank activity it also learns the usual weekly receipts and payments: four simple averages are tried against the hospital's own past, and the one that would have been closest is used. For each week the forecast takes what is booked or what is usual, whichever is more, never both.

The *cautious case* lowers the expected balance by the error the method made in the past (about nine times in ten the balance should be better than that). The lowest balance allowed is `MINIMUM_CASH_BALANCE` in the rules table (default 0).

## Language model

Off by default. When it is on, Claude rewords the explanation of new findings of medium risk or more (at most 25 per analysis).

* **To turn it on:** set `INTELLIGENCE_LLM_ENABLED=true` and `ANTHROPIC_API_KEY`, and allow the engine outbound https to `api.anthropic.com`.
* **What is sent:** the rule, title, risk, amounts, evidence and standard explanation, with `{T1}` or `{PARTY}` where a reference or name belongs. No names, document numbers or patient data.
* **What comes back is checked:** figures and references must be in the evidence; number words, accusations and links are refused. After a refusal or a failure, the standard text stays.
* **Before turning it on** the Data Protection Officer agrees (A-FI-07), because amounts leave the hospital's network. The default model, Claude Opus 5.6, needs 30-day data retention at Anthropic. If a safety filter declines a request, the API answers with another Claude model (server-side fallback).
* `INTELLIGENCE_LLM_MODEL` chooses another model. The finding shows the configured model's name.

## Data model

See [erd.md](erd.md#finance-intelligence-increment-28). `fi_runs` keeps each analysis with its control totals and a SHA-256 of what was sent; `fi_forecasts` the forecasts as returned; `fi_findings`, `fi_finding_transactions` and `fi_finding_events` the findings, their sources and history; `fi_domain_officers` who gets new findings.

## APIs

Application API (`/api/v1/intelligence`, in [openapi.json](openapi.json)):

| Route | Purpose |
|---|---|
| `GET /dashboard?companyId&month` | All dashboard sections; those the caller may not read are `null` |
| `GET /runs`, `POST /runs` | Analyses with control totals; start one (`asOf` optional) |
| `GET /findings`, `GET /findings/{id}` | Search and read findings |
| `POST /findings/{id}/assign`, `start`, `conclude`, `accept`, `return`, `comments` | Investigation |
| `POST /findings/{id}/draft-journal` | Draft the proposed correction |
| `GET /officers`, `PUT /officers`, `GET /quality` | Officers per area; how often each rule was right |

Engine API (private): `GET /health`; `POST /v1/anomalies`, `/v1/budget`, `/v1/cash-flow`, `/v1/explanations` with `Authorization: Bearer <INTELLIGENCE_SERVICE_TOKEN>`. The request and answer models are in `apps/intelligence/fintrack_intelligence/schemas.py`; FinTrack's checks are in `packages/shared/src/intelligence.ts`.

## Integrations

| System | How it takes part now |
|---|---|
| SupplyTrack, PeopleTrack, CliniTrack | Their orders, invoices, payroll batches, receipts and remittances already arrive as signed events and are analysed once in the ledger. Payroll is used as totals by account, never by employee. |
| M-PESA and banks | Statements and paybill payments from Cash & bank |
| RevenueTrack | No RevenueTrack service exists to connect to yet. Claims and receivables come from CliniTrack; RevenueTrack can send the same signed events. |
| SynergyOne Intelligence | Subscribes to the events below and reads details through the API with its own FinTrack user. No SynergyOne orchestration or audit service was available to call, so orchestration is the FinTrack worker and audit is FinTrack's hash-chained trail. |
| QuickBooks and other accounting systems | Not built. See *Later phases*. |

**Events** (transactional outbox; identifiers and figures only):

| Event | Payload |
|---|---|
| `fintrack.intelligence.finding.raised` | `finding_id`, `finding_no`, `company_id`, `rule`, `category`, `domain`, `period`, `risk`, `confidence`, `exposure`, `currency` |
| `fintrack.intelligence.finding.status_changed` | `finding_id`, `finding_no`, `company_id`, `from`, `to`, `outcome` |
| `fintrack.intelligence.run.completed` | `run_id`, `run_no`, `company_id`, `as_of`, `status`, `engine_version`, `raised`, `refreshed` |

## Later phases

* **After history is validated:** predicting when each invoice will be paid, seasonal cash and spending models, learned anomaly models. The share of useful findings per rule and the forecast error are the measures to decide on.
* **Early-payment opportunities:** need discount terms from SupplyTrack.
* **Gross margin:** needs the chart of accounts to mark cost of sales. Until then only the operating margin is shown.
* **QuickBooks and RevenueTrack connectors.**
