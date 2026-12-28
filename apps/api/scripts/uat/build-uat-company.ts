/**
 * Builds the UAT company: a demo hospital group with a realistic year of activity across every module, created
 * through the same signed integration events and API calls that CliniTrack, SupplyTrack, PeopleTrack and FinTrack
 * users would make. The finance team then follows docs/uat/ against it.
 *
 *   pnpm --filter @fintrack/api uat:build              # company HOSP on a fresh database (the UAT environment)
 *   UAT_SUFFIX=U1 pnpm --filter @fintrack/api uat:build # company HOSPU1 beside existing data (development)
 *
 * Needs the API and worker running, DATABASE_URL, and the same JWT_SECRET and INTEGRATION_SECRET_* as the API.
 * Refuses to run in production, and refuses if the company already exists. Writes the sign-in tokens for every
 * UAT user to UAT_TOKENS_FILE (default ./uat-tokens.json; keep it out of version control).
 */
import { createHash, createHmac, randomUUID } from 'crypto';
import { writeFileSync } from 'fs';
import { PrismaClient } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import { d, payrollCanonical } from '@fintrack/shared';
import { seedReference } from '../../prisma/fixtures';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const API = (process.env.UAT_API_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api/v1').replace(/\/$/, '');
const S = process.env.UAT_SUFFIX ?? '';
/** Source document numbers are unique across the whole database, so a suffixed company gets suffixed numbers. */
const n = (x: string) => (S ? `${x}-${S}` : x);
const SECRET = {
  CLINITRACK: process.env.INTEGRATION_SECRET_CLINITRACK ?? 'dev-clinitrack-secret',
  SUPPLYTRACK: process.env.INTEGRATION_SECRET_SUPPLYTRACK ?? 'dev-supplytrack-secret',
  PEOPLETRACK: process.env.INTEGRATION_SECRET_PEOPLETRACK ?? 'dev-peopletrack-secret',
} as const;
type Source = keyof typeof SECRET;

const prisma = new PrismaClient();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const problems: string[] = [];
let step = '';
const log = (s: string) => console.log(`  ${s}`);
const section = (s: string) => {
  step = s;
  console.log(`\n${s}`);
};

let companyCode = '';
let fac = { nbo: '', ksm: '' };
let C = '';
const tokens: Record<string, string> = {};

/** Calls the API as one of the UAT users. Failures are collected and reported at the end, not thrown. */
async function call(who: string, method: string, path: string, body?: unknown): Promise<Json> {
  const res = await fetch(API + path, {
    method,
    // Every create carries an idempotency key, as the web app does (journals require one).
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[who]}`, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.arrayBuffer();
  if (!res.ok) problems.push(`[${step}] ${who} ${method} ${path} -> ${res.status} ${JSON.stringify(json).slice(0, 240)}`);
  return json;
}

const versions: Record<string, number> = {};
/** Sends a signed event as the source system would, and waits for the worker to finish processing it. */
async function send(source: Source, eventType: string, entityType: string, entityId: string, payload: Json, opts: { facility?: string; version?: number; expect?: 'DEAD_LETTER' } = {}) {
  const key = `${source}:${entityType}:${entityId}`;
  const version = opts.version ?? (versions[key] = (versions[key] ?? 0) + 1);
  const eventId = randomUUID();
  const envelope = {
    source_system: source, event_type: eventType, source_entity_type: entityType, source_entity_id: entityId, event_id: eventId, source_version: version,
    occurred_at: new Date().toISOString(), facility_id: opts.facility ?? fac.nbo, correlation_id: `uat-${entityId}`,
    payload: { company_code: companyCode, ...payload },
  };
  const body = JSON.stringify(envelope);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = 'v1=' + createHmac('sha256', SECRET[source]).update(`${ts}.`).update(body).digest('hex');
  const res = await fetch(`${API}/integration/events`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fintrack-timestamp': ts, 'x-fintrack-signature': sig }, body });
  if (res.status >= 300) {
    problems.push(`[${step}] ${eventType} ${entityId} -> ${res.status} ${(await res.text()).slice(0, 240)}`);
    return;
  }
  for (let i = 0; i < 120; i++) {
    const ev = await prisma.inboxEvent.findUnique({ where: { sourceSystem_eventId: { sourceSystem: source, eventId } }, select: { status: true, lastError: true } });
    if (ev && ['PROCESSED', 'IGNORED_DUPLICATE'].includes(ev.status) && !opts.expect) return;
    if (ev && ev.status === opts.expect) return;
    if (ev && ['FAILED', 'DEAD_LETTER', 'PROCESSED'].includes(ev.status)) {
      problems.push(`[${step}] ${eventType} ${entityId} -> ${ev.status}${opts.expect ? ` (expected ${opts.expect})` : ''}: ${ev.lastError ?? ''}`.slice(0, 300));
      return;
    }
    await sleep(250);
  }
  problems.push(`[${step}] ${eventType} ${entityId} was not processed within 30 s (is the worker running?)`);
}

// ─────────────────────────────────────────── set-up ───────────────────────────────────────────

async function setUp() {
  section('Company, chart of accounts, periods and users');
  const code = `HOSP${S}`;
  if (await prisma.company.findUnique({ where: { code } })) {
    throw new Error(`Company ${code} already exists. Build the UAT company on a fresh database, or pick another UAT_SUFFIX.`);
  }
  const ref = await seedReference(prisma, S);
  companyCode = ref.company.code;
  C = ref.company.id;
  fac = { nbo: ref.facilities.nbo.externalId!, ksm: ref.facilities.ksm.externalId! };

  // A group-wide data protection officer, so retention and group legal holds can be tested.
  const dpo = await prisma.user.create({ data: { email: `group.dpo${S.toLowerCase()}@demo.fintrack.local`, displayName: 'Ruth Group Data Protection Officer' } });
  await prisma.roleAssignment.create({ data: { userId: dpo.id, role: 'DATA_PROTECTION_OFFICER', companyId: null, facilityId: null } });

  const audience = process.env.JWT_AUDIENCE || undefined;
  const jwt = new JwtService({
    secret: process.env.JWT_SECRET ?? 'change-me-dev-only',
    signOptions: { issuer: process.env.JWT_ISSUER ?? 'fintrack', expiresIn: Number(process.env.UAT_TOKEN_TTL_SECONDS ?? 14 * 86400), ...(audience ? { audience } : {}) },
  });
  // Finance operations KPI owners (Increment 21): a FinTrack owner role, and a KPI owner whose job role lives in another app.
  const fopPerson = async (email: string, displayName: string, role: string) => {
    const u = await prisma.user.create({ data: { email: email.replace('@', `${S.toLowerCase()}@`), displayName } });
    await prisma.roleAssignment.create({ data: { userId: u.id, role, companyId: C, facilityId: null } });
    return { id: u.id, roles: [{ role, companyId: C, facilityId: null }] };
  };
  const users: Record<string, { id: string; roles: unknown[] }> = {
    ...ref.users,
    groupDpo: { id: dpo.id, roles: [{ role: 'DATA_PROTECTION_OFFICER', companyId: null, facilityId: null }] },
    creditManager: await fopPerson('credit.control@demo.fintrack.local', 'Rose Credit Control Manager', 'CREDIT_CONTROL_MANAGER'),
    kpiOwner: await fopPerson('billing.lead@demo.fintrack.local', 'Tom Billing Lead', 'KPI_OWNER'),
    // Tariff governance (Increment 25): the Tariff & Costing Manager, the compliance officer and two committee members.
    tariffManager: await fopPerson('tariff@demo.fintrack.local', 'Tina Tariff & Costing Manager', 'TARIFF_COSTING_MANAGER'),
    tariffOfficer: await fopPerson('tariff.compliance@demo.fintrack.local', 'Victor Tariff Compliance Officer', 'TARIFF_COMPLIANCE_OFFICER'),
    committee1: await fopPerson('dr.grace@demo.fintrack.local', 'Dr Grace Tariff Committee', 'TARIFF_COMMITTEE_MEMBER'),
    committee2: await fopPerson('peter.otieno@demo.fintrack.local', 'Peter Tariff Committee', 'TARIFF_COMMITTEE_MEMBER'),
  };
  for (const [k, u] of Object.entries(users)) tokens[k] = jwt.sign({ sub: u.id, roles: u.roles });
  const people = await prisma.user.findMany({ where: { id: { in: Object.values(users).map((u) => u.id) } }, select: { id: true, email: true, displayName: true } });
  const out = Object.fromEntries(Object.entries(users).map(([k, u]) => {
    const p = people.find((x) => x.id === u.id)!;
    return [k, { name: p.displayName, email: p.email, roles: (u.roles as { role: string }[]).map((r) => r.role), token: tokens[k] }];
  }));
  const file = process.env.UAT_TOKENS_FILE ?? 'uat-tokens.json';
  writeFileSync(file, JSON.stringify({ api: API, company: { id: C, code: companyCode }, users: out }, null, 2) + '\n');
  log(`company ${companyCode} (${C}); ${Object.keys(users).length} users; tokens written to ${file}`);
  return ref;
}

// ─────────────────────────────────────────── general ledger ───────────────────────────────────────────

async function ledger(A: Record<string, string>) {
  section('General ledger: manual journals');
  const mk = async (desc: string, date: string, dr: string, cr: string, amt: string, post = true) => {
    const c = await call('maker', 'POST', '/journals', { companyId: C, journalDate: date, description: desc, lines: [{ accountId: A[dr], currency: 'KES', debit: amt, credit: '0' }, { accountId: A[cr], currency: 'KES', debit: '0', credit: amt }] });
    const id = c?.journal?.id;
    if (!id) return;
    // Manual journals above the support threshold (100,000 by default) need a document before validation (C5).
    if (Number(amt) > 100000) await attach('maker', 'JOURNAL', id, `${desc.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}.pdf`, desc);
    await call('maker', 'POST', `/journals/${id}/validate`, {});
    if (!post) return;
    await call('checker', 'POST', `/journals/${id}/approve`, {});
    await call('checker', 'POST', `/journals/${id}/post`, {});
  };
  await mk('Opening balance: annual insurance prepaid', '2026-06-01', '1500', '3000', '500000.00');
  await mk('Accrue October water bill', '2026-10-28', '6100', '2300', '23800.00');
  await mk('Accrue November electricity (KPLC)', '2026-11-10', '6100', '2300', '184500.00');
  await mk('Medical supplies consumed, theatre', '2026-11-12', '6000', '2300', '92340.75');
  await mk('Reclass prepaid insurance', '2026-11-18', '6000', '1500', '41666.67', false); // waits for a checker
  log('4 posted, 1 awaiting approval');
}

// ─────────────────────────────────────────── payables ───────────────────────────────────────────

async function payables() {
  section('Accounts payable: suppliers, POs, receipts, invoices, a payment run');
  const st = (type: string, entity: string, id: string, payload: Json, version?: number, expect?: 'DEAD_LETTER') => send('SUPPLYTRACK', type, entity, id, payload, { version, expect });
  const sups: [string, string, string][] = [[n('S-MEDS'), 'Kenya Medical Supplies Ltd', '0.02'], [n('S-LAB'), 'Afya Diagnostics', '0.05'], [n('S-KPLC'), 'Kenya Power', '0']];
  for (const [id, name, wht] of sups) await st('supplytrack.supplier.approved', 'supplier', id, { supplier_id: id, code: id, name, currency: 'KES', payment_terms_days: 30, withholding_rate: wht, payee_ref: `vault:${id}` });
  const mk = async (sup: string, po: string, lines: [string, string, string][], inv: string, invLines: [string, number, number][], date: string) => {
    await st('supplytrack.po.approved', 'purchase_order', po, { po_number: po, supplier_id: sup, currency: 'KES', order_date: '2026-10-01', lines: lines.map(([ref, qty, price]) => ({ line_ref: ref, description: `Item ${ref}`, qty, unit_price: price, tax_rate: '0.16', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' })) });
    await st('supplytrack.grn.accepted', 'goods_receipt', `GRN-${po}`, { grn_number: `GRN-${po}`, po_number: po, received_date: '2026-10-05', lines: lines.map(([ref, qty]) => ({ po_line_ref: ref, qty_accepted: qty })) });
    let sub = 0;
    let tax = 0;
    const il = invLines.map(([ref, qty, price]) => {
      const amt = qty * price;
      sub += amt;
      tax += amt * 0.16;
      return { po_line_ref: ref, description: `Item ${ref}`, qty: String(qty), unit_price: String(price), tax_amount: (amt * 0.16).toFixed(2) };
    });
    await st('supplytrack.invoice.received', 'supplier_invoice', `SI-${inv}`, { supplier_id: sup, invoice_number: inv, po_number: po, match_type: 'THREE_WAY', invoice_date: date, currency: 'KES', subtotal: sub.toFixed(2), tax_amount: tax.toFixed(2), total: (sub + tax).toFixed(2), lines: il });
  };
  await mk(n('S-MEDS'), n('PO-1001'), [['1', '200', '450'], ['2', '50', '1200']], n('KMS-8841'), [['1', 200, 450], ['2', 50, 1200]], '2026-09-20');
  await mk(n('S-MEDS'), n('PO-1002'), [['1', '100', '300']], n('KMS-8902'), [['1', 100, 300]], '2026-10-25');
  await mk(n('S-LAB'), n('PO-2001'), [['1', '40', '2500']], n('AFD-1177'), [['1', 40, 2650]], '2026-10-28'); // 6% over the PO price: exception
  await mk(n('S-LAB'), n('PO-2002'), [['1', '30', '1800']], n('AFD-1180'), [['1', 30, 1800]], '2026-08-15');
  // The same invoice again with different formatting: a hard duplicate, never posted twice.
  await st('supplytrack.invoice.received', 'supplier_invoice', `SI-${n('KMS-8902')}-RESENT`, { supplier_id: n('S-MEDS'), invoice_number: ` ${n('kms 8902')} `, po_number: n('PO-1002'), match_type: 'THREE_WAY', invoice_date: '2026-10-25', currency: 'KES', subtotal: '30000.00', tax_amount: '4800.00', total: '34800.00', lines: [{ po_line_ref: '1', description: 'Item 1', qty: '100', unit_price: '300', tax_amount: '4800.00' }] }, undefined, 'DEAD_LETTER');

  const due = (await call('apOfficer', 'GET', `/ap/due?companyId=${C}&asOf=2026-12-31`)) ?? [];
  if (Array.isArray(due) && due.length >= 2) {
    const run = await call('apOfficer', 'POST', '/ap/payment-runs', { companyId: C, paymentDate: '2026-11-23', currency: 'KES', items: due.slice(0, 2).map((x: Json, i: number) => ({ invoiceId: x.id, amount: i === 0 ? x.payable : (Number(x.payable) / 2).toFixed(2) })) });
    await call('checker', 'POST', `/ap/payment-runs/${run.id}/approve`, {});
    const ex = await call('treasury', 'POST', `/ap/payment-runs/${run.id}/execute`, {});
    if (ex?.instructions?.[0]) await call('treasury', 'POST', `/ap/payment-items/${ex.instructions[0].itemId}/result`, { status: 'PAID', bankReference: 'FT26327ABC' });
    log(`payment run ${run.runNo}: one invoice paid in full, one half-paid (awaiting the bank result)`);
  } else problems.push(`[${step}] expected at least two invoices due, got ${Array.isArray(due) ? due.length : 'none'}`);
}

// ─────────────────────────────────────────── receivables ───────────────────────────────────────────

const invoice = (num: string, payer: string | undefined, type: string, date: string, lines: [string, string, string?, string?][], patient?: string) =>
  send('CLINITRACK', 'clinitrack.invoice.finalized', 'invoice', num, {
    invoice_number: num, currency: 'KES', invoice_date: date, debtor_type: type, debtor_ref: type === 'PATIENT' ? 'SELF' : 'MBR-REDACTED', payer_code: payer, patient_ref: patient, encounter_ref: `ENC-${num.slice(-4)}`,
    lines: lines.map(([svc, amt, pt, dr], i) => ({ line_id: `${num}-L${i + 1}`, service_line: svc, revenue_mapping_key: svc, department_code: svc === 'LAB' ? 'LAB' : svc === 'PHARMACY' ? 'PHARM' : 'OPD', amount: amt, ...(pt ? { patient_share: pt } : {}), ...(dr ? { doctor_ref: dr } : {}) })),
  });

async function receivables(payers: Record<string, string>) {
  section('Receivables & claims: invoices, claims, remittances, collections, provisions');
  await invoice(n('NBO-INV-24001'), 'SHA', 'SHA', '2026-06-12', [['CONSULTATION', '3500.00'], ['LAB', '6200.00'], ['PHARMACY', '4850.00']]);
  await invoice(n('NBO-INV-24017'), 'SHA', 'SHA', '2026-08-03', [['CONSULTATION', '2500.00'], ['LAB', '12400.00']]);
  await invoice(n('NBO-INV-24102'), 'SHA', 'SHA', '2026-10-21', [['CONSULTATION', '3000.00'], ['PHARMACY', '7600.00']]);
  await invoice(n('NBO-INV-24110'), 'AAR', 'PRIVATE_INSURER', '2026-10-02', [['CONSULTATION', '5000.00', '500.00'], ['LAB', '18750.00', '1875.00']], 'PT-7Q2K91');
  await invoice(n('NBO-INV-24131'), 'JUBILEE', 'PRIVATE_INSURER', '2026-09-14', [['CONSULTATION', '4500.00', '450.00'], ['PHARMACY', '9800.00', '980.00']], 'PT-3M8D20');
  await invoice(n('NBO-INV-24150'), 'KPC', 'CORPORATE', '2026-07-30', [['CONSULTATION', '6000.00'], ['LAB', '22000.00']]);
  await invoice(n('NBO-INV-24166'), 'MOH', 'GOVERNMENT', '2026-05-18', [['CONSULTATION', '15000.00'], ['PHARMACY', '42500.00']]);
  await invoice(n('NBO-INV-24190'), undefined, 'PATIENT', '2026-11-10', [['CONSULTATION', '2500.00'], ['PHARMACY', '1850.00']], 'PT-9X1C55');
  await invoice(n('NBO-INV-24072'), undefined, 'PATIENT', '2026-07-05', [['LAB', '4200.00']], 'PT-2B6F43');

  const claim = (c: string, inv: string, lines: Json[], payer = 'SHA') => send('CLINITRACK', 'clinitrack.claim.submitted', 'claim', c, { claim_number: c, payer_code: payer, invoice_number: inv, submitted_date: '2026-10-25', lines });
  const L = (inv: string, i: number, amount: string) => ({ line_id: `${inv}-L${i}`, amount });
  const i1 = n('NBO-INV-24001');
  await claim(n('SHA-CLM-0901'), i1, [L(i1, 1, '3500.00'), L(i1, 2, '6200.00'), L(i1, 3, '4850.00')]);
  await send('CLINITRACK', 'clinitrack.claim.adjudicated', 'claim', n('SHA-CLM-0901'), { claim_number: n('SHA-CLM-0901'), adjudicated_date: '2026-11-05', payer_reference: 'SHA/ADJ/88213', lines: [{ line_id: `${i1}-L1`, approved_amount: '3500.00' }, { line_id: `${i1}-L2`, approved_amount: '5200.00', rejected_amount: '1000.00', reason_code: 'TARIFF_CAP' }, { line_id: `${i1}-L3`, approved_amount: '4850.00' }] });
  const i2 = n('NBO-INV-24017');
  await claim(n('SHA-CLM-0944'), i2, [L(i2, 1, '2500.00'), L(i2, 2, '12400.00')]);
  await send('CLINITRACK', 'clinitrack.claim.status_changed', 'claim', n('SHA-CLM-0944'), { claim_number: n('SHA-CLM-0944'), status: 'QUERIED', note: 'Attach lab results for line 2' });
  const i3 = n('NBO-INV-24102');
  await claim(n('SHA-CLM-1012'), i3, [L(i3, 1, '3000.00'), L(i3, 2, '7600.00')]);
  const i4 = n('NBO-INV-24110');
  await claim(n('AAR-C-55120'), i4, [L(i4, 1, '4500.00'), L(i4, 2, '16875.00')], 'AAR');
  await send('CLINITRACK', 'clinitrack.claim.adjudicated', 'claim', n('AAR-C-55120'), { claim_number: n('AAR-C-55120'), adjudicated_date: '2026-10-30', lines: [{ line_id: `${i4}-L1`, approved_amount: '4500.00' }, { line_id: `${i4}-L2`, approved_amount: '16875.00' }] });

  await send('CLINITRACK', 'clinitrack.payment.received', 'receipt', n('RCPT-77810'), { receipt_number: n('RCPT-77810'), patient_ref: 'PT-7Q2K91', invoice_number: i4, method: 'MPESA', amount: '2375.00', currency: 'KES', received_date: '2026-10-02' });
  await send('CLINITRACK', 'clinitrack.payment.received', 'receipt', n('RCPT-77911'), { receipt_number: n('RCPT-77911'), patient_ref: 'PT-9X1C55', invoice_number: n('NBO-INV-24190'), method: 'CASH', amount: '3000.00', currency: 'KES', received_date: '2026-11-10' });

  // Remittances: SHA at claim level (plus a line for an invoice FinTrack has never seen), AAR line by line, KPC unmatched.
  await call('arOfficer', 'POST', '/ar/remittances', { companyId: C, payerId: payers.SHA, reference: n('SHA-EFT-261120-01'), receivedDate: '2026-11-20', currency: 'KES', amount: '14000.00', lines: [{ invoiceNumber: i1, claimNumber: n('SHA-CLM-0901'), amount: '13550.00' }, { invoiceNumber: n('NBO-INV-23950'), amount: '450.00' }] });
  await call('arOfficer', 'POST', '/ar/remittances', { companyId: C, payerId: payers.AAR, reference: n('AAR-RTGS-0045812'), receivedDate: '2026-11-18', currency: 'KES', amount: '15000.00', lines: [{ invoiceNumber: i4, sourceLineId: `${i4}-L1`, amount: '4500.00' }, { invoiceNumber: i4, sourceLineId: `${i4}-L2`, amount: '10500.00' }] });
  await call('arOfficer', 'POST', '/ar/remittances', { companyId: C, payerId: payers.KPC, reference: n('KPC-EFT-118230'), receivedDate: '2026-11-25', currency: 'KES', amount: '10000.00', lines: [], autoMatch: false });

  const jub = (await call('controller', 'GET', `/ar/invoices?companyId=${C}&search=${encodeURIComponent(n('NBO-INV-24131'))}`))?.items?.[0];
  if (jub) await call('debtManager', 'POST', `/ar/invoices/${jub.id}/disputes`, { party: 'PAYER', reason: 'Jubilee says pre-authorisation missing for pharmacy line', amount: '8820.00' });
  await call('debtManager', 'POST', '/ar/promises', { companyId: C, party: 'PAYER', payerId: payers.MOH, amount: '30000.00', promisedDate: '2026-12-10', note: 'Treasury release expected after exchequer' });
  await call('debtManager', 'POST', '/ar/collections/activities', { companyId: C, party: 'PAYER', payerId: payers.MOH, type: 'LETTER', note: 'Sent statement and demand letter to the PS office', nextActionDate: '2026-12-03' });
  await call('debtManager', 'POST', '/ar/collections/activities', { companyId: C, party: 'PAYER', payerId: payers.KPC, type: 'CALL', note: 'HR confirmed partial payment sent, advice to follow', nextActionDate: '2026-11-30' });
  const pinv = (await call('controller', 'GET', `/ar/invoices?companyId=${C}&search=${encodeURIComponent(n('NBO-INV-24072'))}`))?.items?.[0];
  if (pinv) {
    const det = await call('controller', 'GET', `/ar/invoices/${pinv.id}`);
    if (det?.items?.[0]) await call('debtManager', 'POST', '/ar/write-offs', { itemId: det.items[0].id, amount: '4200.00', reason: 'Patient deceased, estate has no assets (confirmed by social worker)' }); // awaits approval
  }
  const run = await call('debtManager', 'POST', '/ar/provisions/runs', { companyId: C, asOf: '2026-11-30' });
  if (run?.id) await call('checker', 'POST', `/ar/provisions/runs/${run.id}/approve`, {});
  log('9 invoices, 4 claims, 2 cashier receipts, 3 remittances, a dispute, a promise, a write-off awaiting approval, a provision run');
}

// ─────────────────────────────────────────── payroll ───────────────────────────────────────────

const COMPONENTS = [
  { code: 'BASIC', name: 'Basic salary', kind: 'EARNING', expense_key: 'BASIC' },
  { code: 'HOUSE', name: 'House allowance', kind: 'EARNING', expense_key: 'ALLOWANCES' },
  { code: 'NIGHT', name: 'Night duty allowance', kind: 'EARNING', expense_key: 'ALLOWANCES' },
  { code: 'MILEAGE', name: 'Mileage claim', kind: 'REIMBURSEMENT', expense_key: 'REIMBURSEMENTS' },
  { code: 'PAYE', name: 'PAYE', kind: 'DEDUCTION', creditor_code: 'KRA_PAYE' },
  { code: 'NSSF_EE', name: 'NSSF employee', kind: 'DEDUCTION', creditor_code: 'NSSF' },
  { code: 'NSSF_ER', name: 'NSSF employer', kind: 'EMPLOYER_CONTRIBUTION', creditor_code: 'NSSF', expense_key: 'EMPLOYER_STATUTORY' },
  { code: 'SHIF', name: 'SHIF', kind: 'DEDUCTION', creditor_code: 'SHIF' },
  { code: 'AHL_EE', name: 'Housing levy employee', kind: 'DEDUCTION', creditor_code: 'AHL' },
  { code: 'AHL_ER', name: 'Housing levy employer', kind: 'EMPLOYER_CONTRIBUTION', creditor_code: 'AHL', expense_key: 'EMPLOYER_STATUTORY' },
  { code: 'SACCO', name: 'SACCO savings', kind: 'DEDUCTION', creditor_code: 'SACCO' },
  { code: 'HELB', name: 'HELB loan', kind: 'DEDUCTION', creditor_code: 'HELB' },
  { code: 'LOANREC', name: 'Staff loan recovery', kind: 'RECOVERY' },
];
const KIND = Object.fromEntries(COMPONENTS.map((c) => [c.code, c.kind]));
const r2 = (x: ReturnType<typeof d>) => x.toDecimalPlaces(2).toFixed(2);
type Extra = Partial<Record<'SACCO' | 'HELB' | 'LOANREC' | 'NIGHT' | 'MILEAGE', number>>;
const STAFF: [string, string, number, string, string, Extra][] = [
  ['EMP-1001', 'OPD', 185000, 'BANK_TRANSFER', '01100234567801', { SACCO: 5000 }],
  ['EMP-1002', 'LAB', 120000, 'BANK_TRANSFER', '01100234567802', { HELB: 3500 }],
  ['EMP-1003', 'PHARM', 98000, 'BANK_TRANSFER', '01100234567803', { SACCO: 3000, LOANREC: 4000 }],
  ['EMP-1004', 'OPD', 76000, 'MPESA', '254711002233', { NIGHT: 6000 }],
  ['EMP-1005', 'OPD', 64000, 'MPESA', '254722114455', { NIGHT: 6000, MILEAGE: 2400 }],
  ['EMP-1006', 'LAB', 58000, 'BANK_TRANSFER', '01100234567806', { SACCO: 2000 }],
  ['EMP-1007', 'PHARM', 42000, 'MPESA', '254733998877', {}],
  ['EMP-1008', 'OPD', 38000, 'MPESA', '254701556677', { NIGHT: 4000 }],
];
function slip(basic: number, extra: Extra, bump = 0) {
  const b = d(basic + bump);
  const earn = b.plus(15000).plus(extra.NIGHT ?? 0);
  const lines = [{ component: 'BASIC', amount: r2(b) }, { component: 'HOUSE', amount: '15000.00' }];
  if (extra.NIGHT) lines.push({ component: 'NIGHT', amount: r2(d(extra.NIGHT)) });
  if (extra.MILEAGE) lines.push({ component: 'MILEAGE', amount: r2(d(extra.MILEAGE)) });
  lines.push({ component: 'PAYE', amount: r2(earn.minus(24000).mul('0.30')) });
  lines.push({ component: 'NSSF_EE', amount: '2160.00' }, { component: 'NSSF_ER', amount: '2160.00' });
  lines.push({ component: 'SHIF', amount: r2(earn.mul('0.0275')) }, { component: 'AHL_EE', amount: r2(earn.mul('0.015')) }, { component: 'AHL_ER', amount: r2(earn.mul('0.015')) });
  for (const k of ['SACCO', 'HELB', 'LOANREC'] as const) if (extra[k]) lines.push({ component: k, amount: r2(d(extra[k]!)) });
  return lines;
}
interface Emp { ref: string; dept: string; method?: string; account?: string; lines: { component: string; amount: string }[] }
async function sendBatch(b: { ref: string; version?: number; period: string; payDate: string; type?: string; adjusts?: string; facility?: string; employees: Emp[]; extra?: Json }) {
  let g = d(0), l = d(0), er = d(0), net = d(0);
  const emps = b.employees.map((e) => {
    let eg = d(0), el = d(0);
    for (const x of e.lines) {
      const k = KIND[x.component];
      if (['EARNING', 'REIMBURSEMENT', 'ADVANCE'].includes(k)) eg = eg.plus(x.amount);
      else if (['DEDUCTION', 'RECOVERY'].includes(k)) el = el.plus(x.amount);
      else er = er.plus(x.amount);
    }
    g = g.plus(eg); l = l.plus(el); net = net.plus(eg.minus(el));
    return { employee_ref: e.ref, department_code: e.dept, net_pay: r2(eg.minus(el)), ...(e.method ? { payee: { payment_method: e.method, payee_account: e.account } } : {}), lines: e.lines };
  });
  await send('PEOPLETRACK', 'peopletrack.payroll.approved', 'payroll_batch', b.ref, {
    batch_ref: b.ref, batch_type: b.type ?? 'REGULAR', ...(b.adjusts ? { adjusts_batch_ref: b.adjusts } : {}), period: b.period, pay_date: b.payDate, ...(b.extra ?? {}), currency: 'KES', approved_by_ref: 'PT-HR-DIRECTOR', components: COMPONENTS, employees: emps,
    control: { employee_count: emps.length, gross_total: r2(g), deductions_total: r2(l), employer_total: r2(er), net_total: r2(net), content_hash: createHash('sha256').update(payrollCanonical(emps as never)).digest('hex') },
  }, { facility: b.facility, version: b.version });
}
const staff = (bump = 0): Emp[] => STAFF.map(([ref, dept, basic, method, account, extra]) => ({ ref: n(ref), dept, method, account, lines: slip(basic, extra, bump) }));

async function payroll() {
  section('Payroll: October paid, remitted and locked; November in progress');
  const batchFor = async (ref: string) => ((await call('controller', 'GET', `/payroll/batches?companyId=${C}`)) ?? []).find((x: Json) => x.batchRef === ref && !['SUPERSEDED', 'REVERSED'].includes(x.status));
  const octRef = n('PT-NBO-2026-10');
  await sendBatch({ ref: octRef, period: '2026-10', payDate: '2026-10-28', employees: staff(), extra: { salary_date: '2026-10-28', correction_value: '2500.00' } }); // HR corrected 2,500 before approving
  const oct = await batchFor(octRef);
  if (!oct) return void problems.push(`[${step}] October batch not found`);
  await call('checker', 'POST', `/payroll/batches/${oct.id}/approve`, {});
  for (const method of ['BANK_TRANSFER', 'MPESA']) {
    const run = await call('payrollAccountant', 'POST', '/payroll/pay-runs', { companyId: C, payDate: '2026-10-28', method, batchIds: [oct.id] });
    await call('checker', 'POST', `/payroll/pay-runs/${run.id}/approve`, {});
    const rel = await call('treasury', 'POST', `/payroll/pay-runs/${run.id}/release`, {});
    await call('treasury', 'POST', `/payroll/pay-runs/${run.id}/results`, { fileRef: `${method === 'MPESA' ? 'B2C' : 'EFT'}-261028-${String(run.runNo).slice(-3)}`, results: (rel?.run?.items ?? []).map((i: Json) => ({ itemId: i.id, status: 'PAID', reference: `OK-${i.id.slice(0, 6)}` })) });
  }
  const creds = Object.fromEntries(((await call('controller', 'GET', `/payroll/creditors?companyId=${C}`)) ?? []).map((c: Json) => [c.code, c.id]));
  for (const [code, prn] of [['KRA_PAYE', 'KRA-PRN-2026110700451'], ['NSSF', 'NSSF-SLIP-26-10-88'], ['SHIF', 'SHIF-261007-2231'], ['AHL', 'KRA-PRN-2026110700452'], ['SACCO', 'SACCO-OCT-26'], ['HELB', 'HELB-OCT-26-0091']]) {
    const r = await call('payrollAccountant', 'POST', '/payroll/remittances', { companyId: C, creditorId: creds[code], reference: n(prn), payDate: '2026-11-07' });
    await call('checker', 'POST', `/payroll/remittances/${r.id}/approve`, {});
    await call('treasury', 'POST', `/payroll/remittances/${r.id}/result`, { status: 'PAID', bankReference: `BNK-${prn.slice(-6)}`, valueDate: '2026-11-07' });
  }
  await call('checker', 'POST', '/payroll/periods/lock', { companyId: C, periodCode: '2026-10' });

  const novRef = n('PT-NBO-2026-11');
  await sendBatch({ ref: novRef, period: '2026-11', payDate: '2026-11-27', employees: staff() });
  await sendBatch({ ref: novRef, version: 2, period: '2026-11', payDate: '2026-11-27', employees: staff(1500), extra: { salary_date: '2026-11-27' } }); // late overtime correction
  const nov = await batchFor(novRef);
  if (!nov) return void problems.push(`[${step}] November batch not found`);
  await call('checker', 'POST', `/payroll/batches/${nov.id}/approve`, {});
  const bank = await call('payrollAccountant', 'POST', '/payroll/pay-runs', { companyId: C, payDate: '2026-11-27', method: 'BANK_TRANSFER', batchIds: [nov.id] });
  await call('checker', 'POST', `/payroll/pay-runs/${bank.id}/approve`, {});
  const rel = await call('treasury', 'POST', `/payroll/pay-runs/${bank.id}/release`, {});
  await call('treasury', 'POST', `/payroll/pay-runs/${bank.id}/results`, { fileRef: 'EFT-261127-014', results: (rel?.run?.items ?? []).map((i: Json, k: number) => ({ itemId: i.id, status: k === 1 ? 'FAILED' : 'PAID', reason: k === 1 ? 'Beneficiary account dormant' : undefined })) });
  const mp = await call('payrollAccountant', 'POST', '/payroll/pay-runs', { companyId: C, payDate: '2026-11-28', method: 'MPESA', batchIds: [nov.id] });
  await call('checker', 'POST', `/payroll/pay-runs/${mp.id}/approve`, {}); // approved, not yet released
  await call('payrollAccountant', 'POST', '/payroll/remittances', { companyId: C, creditorId: creds.KRA_PAYE, reference: n('KRA-PRN-2026120800117'), payDate: '2026-12-08' }); // awaits approval

  const adjRef = n('PT-NBO-2026-11-ADJ1');
  await sendBatch({ ref: adjRef, period: '2026-11', payDate: '2026-11-27', type: 'ADJUSTMENT', adjusts: octRef, employees: [{ ref: n('EMP-1006'), dept: 'LAB', lines: [{ component: 'PAYE', amount: '-1800.00' }] }], extra: { correction_value: '1800.00' } });
  const adj = await batchFor(adjRef);
  if (adj) await call('checker', 'POST', `/payroll/batches/${adj.id}/approve`, {});
  await sendBatch({ ref: n('PT-KSM-2026-11'), period: '2026-11', payDate: '2026-11-27', facility: fac.ksm, employees: [
    { ref: n('EMP-2001'), dept: 'OPD', method: 'BANK_TRANSFER', account: '02200345678901', lines: slip(110000, { SACCO: 2500 }) },
    { ref: n('EMP-2002'), dept: 'OPD', method: 'MPESA', account: '254799001122', lines: slip(52000, { NIGHT: 4000 }) },
    { ref: n('EMP-2003'), dept: 'LAB', method: 'MPESA', account: '254788776655', lines: slip(47000, {}) },
  ] }); // Kisumu batch awaiting approval
  log('October closed; November posted with one failed bank payment, an M-PESA run to release, an adjustment and a Kisumu batch to approve');
}

// ─────────────────────────────────────────── doctors ───────────────────────────────────────────

async function doctors(payers: Record<string, string>) {
  section("Doctors' fees: contracts under all five models, collections, advances, a settlement run");
  const remit = (payer: string, inv: string, line: number, amount: string, date: string) =>
    call('arOfficer', 'POST', '/ar/remittances', { companyId: C, payerId: payers[payer], reference: n(`EFT-DR-${inv.match(/INV-(\d+)/)?.[1]}-${line}-${date.slice(5).replace('-', '')}`), receivedDate: date, currency: 'KES', amount, lines: [{ invoiceNumber: inv, sourceLineId: `${inv}-L${line}`, amount }] });
  const docs: [string, string, string, Json, string?][] = [
    ['DR-1001', 'Dr Achieng Otieno', 'General Surgery', { model: 'RETENTION_ADVANCE', retentionPct: '0.3', advancePct: '0.5' }, '150000.00'],
    ['DR-1002', 'Dr Brian Mwangi', 'Radiology', { model: 'FULL_COLLECTED' }],
    ['DR-1003', 'Dr Fatuma Hassan', 'Paediatrics', { model: 'REVENUE_SHARE', sharePct: '0.6', rates: [{ serviceLine: 'LAB', sharePct: '0.4' }] }],
    ['DR-1004', 'Dr Peter Kamau', 'Anaesthesia', { model: 'GUARANTEED_MINIMUM', sharePct: '0.5', guaranteeUnit: 'SESSION', guaranteeRate: '15000.00' }],
    ['DR-1005', 'Dr Grace Wanjiru', 'Obstetrics & Gynaecology', { model: 'HYBRID_ADVANCE', sharePct: '0.65', advancePct: '0.4' }, '100000.00'],
  ];
  const ids: Record<string, string> = {};
  for (const [code, name, specialty, terms, limit] of docs) {
    const doc = await call('feesAccountant', 'POST', '/doctors', { companyId: C, code, name, specialty, payeeMethod: code === 'DR-1004' ? 'MPESA' : 'BANK_TRANSFER', payeeAccount: code === 'DR-1004' ? '254712345678' : `0110099887${code.slice(-3)}` });
    if (!doc?.id) continue;
    ids[code] = doc.id;
    const c = await call('feesAccountant', 'POST', '/doctors/contracts', { doctorId: doc.id, effectiveFrom: '2026-01-01', ...terms });
    await call('checker', 'POST', `/doctors/contracts/${c.id}/approve`, {});
    if (limit) await call('checker', 'POST', `/doctors/${doc.id}/advance-limit`, { advanceLimit: limit, reason: 'Medical advisory committee approval MAC/11/2026' });
  }
  if (ids['DR-1003']) await call('feesAccountant', 'POST', '/doctors/contracts', { doctorId: ids['DR-1003'], model: 'REVENUE_SHARE', effectiveFrom: '2027-01-01', sharePct: '0.65', notes: '2027 renewal' }); // awaits approval

  const I = (x: string) => n(`NBO-INV-${x}`);
  await invoice(I('30101'), 'AAR', 'PRIVATE_INSURER', '2026-10-06', [['CONSULTATION', '85000.00', undefined, 'DR-1001'], ['LAB', '12000.00']]);
  await invoice(I('30102'), 'SHA', 'SHA', '2026-10-09', [['CONSULTATION', '120000.00', undefined, 'DR-1001']]);
  await invoice(I('30103'), 'JUBILEE', 'PRIVATE_INSURER', '2026-10-12', [['CONSULTATION', '24000.00', undefined, 'DR-1002'], ['LAB', '18000.00', undefined, 'DR-1002']]);
  await invoice(I('30104'), 'SHA', 'SHA', '2026-10-14', [['CONSULTATION', '9000.00', undefined, 'DR-1003'], ['LAB', '6500.00', undefined, 'DR-1003']]);
  await invoice(I('30105'), 'SHA', 'SHA', '2026-10-20', [['CONSULTATION', '15000.00', undefined, 'DR-1004'], ['CONSULTATION', '12000.00', undefined, 'DR-1004']]);
  await invoice(I('30106'), 'AAR', 'PRIVATE_INSURER', '2026-10-21', [['CONSULTATION', '18000.00', undefined, 'DR-1004']]);
  await invoice(I('30107'), 'KPC', 'CORPORATE', '2026-10-27', [['CONSULTATION', '22000.00', undefined, 'DR-1004']]);
  await invoice(I('30108'), 'AAR', 'PRIVATE_INSURER', '2026-10-30', [['CONSULTATION', '140000.00', undefined, 'DR-1005']]);
  await invoice(I('30109'), 'SHA', 'SHA', '2026-11-04', [['CONSULTATION', '11000.00', undefined, 'DR-1003'], ['LAB', '4800.00', undefined, 'DR-1099']]); // unknown doctor
  await invoice(I('30110'), 'JUBILEE', 'PRIVATE_INSURER', '2026-11-11', [['CONSULTATION', '36000.00', undefined, 'DR-1002']]);
  await invoice(I('30111'), 'AAR', 'PRIVATE_INSURER', '2026-11-16', [['CONSULTATION', '95000.00', undefined, 'DR-1005']]);
  await invoice(I('30112'), 'SHA', 'SHA', '2026-11-19', [['CONSULTATION', '60000.00', undefined, 'DR-1001']]);

  await remit('AAR', I('30101'), 1, '40000.00', '2026-10-28');
  await remit('JUBILEE', I('30103'), 1, '24000.00', '2026-10-30');
  await remit('JUBILEE', I('30103'), 2, '9000.00', '2026-10-30');
  await remit('SHA', I('30104'), 1, '9000.00', '2026-11-02');
  await remit('SHA', I('30104'), 2, '6500.00', '2026-11-02');
  await remit('SHA', I('30105'), 1, '15000.00', '2026-11-05');
  await remit('AAR', I('30108'), 1, '40000.00', '2026-11-08');
  await call('feesAccountant', 'POST', '/doctors/sync', { companyId: C, journalDate: '2026-11-20' });

  if (ids['DR-1001'] && ids['DR-1005']) {
    const a1 = await call('feesAccountant', 'POST', '/doctors/advances', { doctorId: ids['DR-1001'], amount: '50000.00', reason: 'Pre-collection advance on SHA surgical list (October)' });
    await call('checker', 'POST', `/doctors/advances/${a1.id}/approve`, {});
    await call('treasury', 'POST', `/doctors/advances/${a1.id}/pay`, { reference: n('EQB-FT-88120'), valueDate: '2026-11-20' });
    const a2 = await call('feesAccountant', 'POST', '/doctors/advances', { doctorId: ids['DR-1005'], amount: '25000.00', reason: 'Hybrid advance, October deliveries' });
    await call('checker', 'POST', `/doctors/advances/${a2.id}/approve`, {});
    await call('treasury', 'POST', `/doctors/advances/${a2.id}/pay`, { reference: n('EQB-FT-88121'), valueDate: '2026-11-20' });
    await call('feesAccountant', 'POST', '/doctors/advances', { doctorId: ids['DR-1005'], amount: '10000.00', reason: 'Hybrid advance, November list' }); // within capacity; awaits approval
  }
  await remit('SHA', I('30102'), 1, '60000.00', '2026-11-22'); // recovers Dr Otieno's advance first
  await call('feesAccountant', 'POST', '/doctors/sync', { companyId: C, journalDate: '2026-11-22' });

  const run = await call('feesAccountant', 'POST', '/doctors/settlement-runs', { companyId: C, periodCode: '2026-10', payDate: '2026-11-25' });
  if (run?.id) {
    await call('checker', 'POST', `/doctors/settlement-runs/${run.id}/approve`, {});
    const lines = (await call('auditor', 'GET', `/doctors/settlement-runs/${run.id}`))?.lines ?? [];
    await call('treasury', 'POST', `/doctors/settlement-runs/${run.id}/results`, { valueDate: '2026-11-25', results: lines.map((l: Json, i: number) => (l.doctor.code === 'DR-1003' ? { doctorId: l.doctorId, status: 'FAILED', reason: 'Beneficiary account dormant' } : { doctorId: l.doctorId, status: 'PAID', reference: `EQB-BULK-5521-${i + 1}` })) });
  }
  await remit('KPC', I('30107'), 1, '22000.00', '2026-11-26');
  await remit('JUBILEE', I('30110'), 1, '30000.00', '2026-11-26');
  await remit('AAR', I('30111'), 1, '50000.00', '2026-11-27');
  await call('feesAccountant', 'POST', '/doctors/sync', { companyId: C, journalDate: '2026-11-27' });
  log('5 doctors, 12 invoices with fee lines, 13 collections, 2 paid advances, an October settlement with one failed payment');
}

// ─────────────────────────────────────────── budgets ───────────────────────────────────────────

async function budgets(A: Record<string, string>, payers: Record<string, string>) {
  section('Budgets & vote heads: FY2026 budget, revisions, commitments, receipt allocations');
  const heads: [string, string, string[]][] = [
    ['VH-DRUGS', 'Drugs and medical supplies', ['6000']],
    ['VH-UTIL', 'Utilities and facility running', ['6100']],
    ['VH-STAFF', 'Staff costs', ['5000', '5010', '5020', '5030']],
    ['VH-DOCTORS', "Doctors' professional fees", ['5100']],
    ['VH-BADDEBT', 'Bad and doubtful debts', ['6500']],
    ['VH-CAPEX', 'Medical equipment (capital)', ['1600']],
    ['VH-LAB', 'Laboratory reagents fund', []],
    ['VH-OPS', 'General operations reserve', []],
  ];
  const vh: Record<string, string> = {};
  for (const [code, name, accts] of heads) {
    const v = await call('maker', 'POST', '/budgets/vote-heads', { companyId: C, code, name });
    vh[code] = v.id;
    for (const a of accts) await call('maker', 'POST', `/budgets/vote-heads/${v.id}/accounts`, { accountId: A[a] });
  }
  await call('maker', 'POST', '/budgets/commitments/rebuild', { companyId: C });
  const amounts: [string, string][] = [['VH-DRUGS', '2400000'], ['VH-UTIL', '480000'], ['VH-STAFF', '9600000'], ['VH-DOCTORS', '3200000'], ['VH-BADDEBT', '250000'], ['VH-CAPEX', '1800000'], ['VH-LAB', '600000'], ['VH-OPS', '900000']];
  const b = await call('maker', 'POST', '/budgets', { companyId: C, fiscalYear: 2026, name: 'FY2026 operating and capital budget', lines: amounts.map(([c, a]) => ({ voteHeadId: vh[c], amount: a })) });
  await call('checker', 'POST', `/budgets/${b.id}/approve`, {});
  const v1 = await call('maker', 'POST', `/budgets/${b.id}/revisions`, { kind: 'VIREMENT', reason: 'Fund theatre consumables from operations reserve (MC/09/2026)', effectiveDate: '2026-09-15', lines: [{ voteHeadId: vh['VH-OPS'], amount: '-200000' }, { voteHeadId: vh['VH-DRUGS'], amount: '200000' }] });
  await call('checker', 'POST', `/budgets/revisions/${v1.id}/approve`, {});
  const v2 = await call('maker', 'POST', `/budgets/${b.id}/revisions`, { kind: 'SUPPLEMENTARY', reason: 'Electricity tariff review, EPRA Oct 2026', effectiveDate: '2026-11-01', lines: [{ voteHeadId: vh['VH-UTIL'], amount: '60000' }] });
  await call('controller', 'POST', `/budgets/revisions/${v2.id}/approve`, {});
  await call('maker', 'POST', `/budgets/${b.id}/revisions`, { kind: 'SUPPLEMENTARY', reason: 'Second ultrasound machine for maternity', effectiveDate: '2026-11-25', lines: [{ voteHeadId: vh['VH-CAPEX'], amount: '650000' }] }); // awaits approval

  const st = (type: string, entity: string, id: string, payload: Json, version?: number) => send('SUPPLYTRACK', type, entity, id, payload, { version });
  await st('supplytrack.requisition.approved', 'requisition', n('PR-26-0141'), { requisition_number: n('PR-26-0141'), request_date: '2026-11-10', currency: 'KES', lines: [{ line_ref: '1', description: 'IV giving sets (5,000)', amount: '175000', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }, { line_ref: '2', description: 'Surgical gloves (800 boxes)', amount: '96000', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }] });
  await st('supplytrack.requisition.approved', 'requisition', n('PR-26-0142'), { requisition_number: n('PR-26-0142'), request_date: '2026-11-12', currency: 'KES', lines: [{ line_ref: '1', description: 'Patient monitor, ICU bay 4', amount: '420000', expense_key: 'AP_EXPENSE:EQUIPMENT' }] });
  await st('supplytrack.requisition.approved', 'requisition', n('PR-26-0150'), { requisition_number: n('PR-26-0150'), request_date: '2026-11-24', currency: 'KES', lines: [{ line_ref: '1', description: 'Generator service contract (Q1)', amount: '85000', expense_key: 'AP_EXPENSE:UTILITIES' }] });
  const po = (num: string, sup: string, date: string, lines: [string, string, string, string, string][], extra: Json = {}, v?: number) =>
    st('supplytrack.po.approved', 'purchase_order', num, { po_number: num, supplier_id: sup, currency: 'KES', order_date: date, lines: lines.map(([ref, desc, qty, price, key]) => ({ line_ref: ref, description: desc, qty, unit_price: price, tax_rate: '0.16', expense_key: key })), ...extra }, v);
  await po(n('PO-26-0311'), n('S-MEDS'), '2026-11-14', [['1', 'IV giving sets', '5000', '34.50', 'AP_EXPENSE:MEDICAL_SUPPLIES'], ['2', 'Surgical gloves (box)', '800', '118', 'AP_EXPENSE:MEDICAL_SUPPLIES']], { requisition_ref: n('PR-26-0141') });
  await po(n('PO-26-0312'), n('S-LAB'), '2026-11-15', [['1', 'Patient monitor, ICU', '1', '415000', 'AP_EXPENSE:EQUIPMENT']], { requisition_ref: n('PR-26-0142') });
  await po(n('PO-26-0315'), n('S-KPLC'), '2026-11-18', [['1', 'Power factor correction works', '1', '540000', 'AP_EXPENSE:UTILITIES']]); // over the utilities budget
  await po(n('PO-26-0316'), n('S-LAB'), '2026-11-20', [['1', 'Reagent rental', '12', '9500', 'AP_EXPENSE:MEDICAL_SUPPLIES']]);
  await po(n('PO-26-0316'), n('S-LAB'), '2026-11-20', [['1', 'Reagent rental', '12', '9500', 'AP_EXPENSE:MEDICAL_SUPPLIES']], { status: 'CANCELLED' }, 2);
  await st('supplytrack.grn.accepted', 'goods_receipt', n('GRN-26-0904'), { grn_number: n('GRN-26-0904'), po_number: n('PO-26-0311'), received_date: '2026-11-21', lines: [{ po_line_ref: '1', qty_accepted: '3000' }, { po_line_ref: '2', qty_accepted: '800' }] });
  await st('supplytrack.invoice.received', 'supplier_invoice', `SI-${n('KMS-77120')}`, { supplier_id: n('S-MEDS'), invoice_number: n('KMS-77120'), po_number: n('PO-26-0311'), match_type: 'THREE_WAY', invoice_date: '2026-11-23', currency: 'KES', subtotal: '94400.00', tax_amount: '15104.00', total: '109504.00', lines: [{ po_line_ref: '2', description: 'Surgical gloves', qty: '800', unit_price: '118', tax_amount: '15104.00' }] });

  const rules = [
    { voteHeadId: vh['VH-LAB'], name: 'SHA laboratory receipts to reagents fund', method: 'PERCENTAGE', priority: 1, pct: '0.4', payerId: payers.SHA, serviceLine: 'LAB' },
    { voteHeadId: vh['VH-DOCTORS'], name: "Consultation receipts to doctors' fees", method: 'PERCENTAGE', priority: 2, pct: '0.35', serviceLine: 'CONSULTATION' },
    { voteHeadId: vh['VH-UTIL'], name: 'Utilities standing amount per run', method: 'FIXED', priority: 10, capAmount: '40000' },
    { voteHeadId: vh['VH-DRUGS'], name: 'Drugs: fill unfunded budget first (cap per run)', method: 'PRIORITY', priority: 20, capAmount: '150000' },
    { voteHeadId: vh['VH-STAFF'], name: 'Staff costs share of the remainder', method: 'PERCENTAGE', priority: 30, pct: '0.6' },
    { voteHeadId: vh['VH-OPS'], name: 'Operations reserve share of the remainder', method: 'PERCENTAGE', priority: 31, pct: '0.25' },
  ];
  for (const r of rules) await call('maker', 'POST', '/budgets/allocation-rules', { companyId: C, effectiveFrom: '2026-01-01', ...r });
  const r1 = await call('maker', 'POST', '/budgets/allocation-runs', { companyId: C });
  if (r1?.id) {
    const d1 = await call('auditor', 'GET', `/budgets/allocation-runs/${r1.id}`);
    if (Number(d1?.unallocated) > 1) await call('maker', 'POST', `/budgets/allocation-runs/${r1.id}/manual-lines`, { voteHeadId: vh['VH-CAPEX'], amount: (Math.floor(Number(d1.unallocated) * 100) / 100).toFixed(2), note: 'Remainder to equipment sinking fund (board resolution 14/2026)' });
    await call('checker', 'POST', `/budgets/allocation-runs/${r1.id}/approve`, {});
  }
  const inv = n('NBO-INV-30140');
  await invoice(inv, 'SHA', 'SHA', '2026-11-22', [['LAB', '48000.00'], ['CONSULTATION', '30000.00']]);
  await call('arOfficer', 'POST', '/ar/remittances', { companyId: C, payerId: payers.SHA, reference: n('EFT-SHA-261127'), receivedDate: '2026-11-27', currency: 'KES', amount: '50000.00', lines: [{ invoiceNumber: inv, sourceLineId: `${inv}-L1`, amount: '30000.00' }, { invoiceNumber: inv, sourceLineId: `${inv}-L2`, amount: '20000.00' }] });
  await call('maker', 'POST', '/budgets/allocation-runs', { companyId: C }); // awaits approval
  log('8 vote heads, approved budget with 2 revisions (1 pending), 3 requisitions, 4 POs, 1 receipt, 1 invoice, 2 allocation runs');
}

// ─────────────────────────────────────────── cash & bank ───────────────────────────────────────────

async function cash(A: Record<string, string>, nboId: string) {
  section('Cash & bank: accounts, a November statement, matching, reconciliation, transfer');
  const eq = await call('controller', 'POST', '/cash/bank-accounts', { companyId: C, accountId: A['1000'], code: 'EQ-OPS', name: 'Equity Bank operating account', bankName: 'Equity Bank Kenya', branch: 'Upper Hill', accountNoLast4: '9012' });
  await call('controller', 'POST', '/cash/bank-accounts', { companyId: C, accountId: A['1050'], code: 'MPESA-PB', name: 'M-PESA paybill 400200 (Nairobi)', kind: 'MPESA', bankName: 'Safaricom M-PESA', facilityId: nboId });
  const till = await call('controller', 'POST', '/cash/bank-accounts', { companyId: C, accountId: A['1010'], code: 'CASH-NBO', name: 'Nairobi cash office', kind: 'CASH', staleDays: 3 });
  await call('controller', 'POST', '/cash/rules', { companyId: C, name: 'Bank charges and duty', kind: 'BANK_CHARGE', keywords: 'LEDGER FEE|EXCISE DUTY|SMS CHARGES|RTGS CHARGE', offsetAccountId: A['6900'], priority: 50 });
  if (!eq?.id) return;

  // The bank's statement for November mirrors the ledger, except: one payment not yet presented, the doctors' bulk
  // payment as a single line, and items only the bank knows about (charges, interest, an unidentified deposit).
  const wb = await call('maker', 'GET', `/cash/bank-accounts/${eq.id}/workbench`);
  const gl: Json[] = wb?.glLines ?? [];
  const opening = gl.filter((g) => g.date < '2026-11-01').reduce((s, g) => s + Number(g.amount), 0);
  const nov = gl.filter((g) => g.date >= '2026-11-01' && g.date <= '2026-11-27').sort((a, b) => a.date.localeCompare(b.date));
  const unpresented = [...nov].reverse().find((g) => Number(g.amount) < 0 && !String(g.text ?? g.description).includes('EQB-BULK'));
  const rows: { d: string; n: string; r: string; a: number }[] = [];
  let bulk = null as { d: string; a: number } | null;
  for (const g of nov) {
    if (g === unpresented) continue;
    const txt = String(g.text ?? g.description);
    if (txt.includes('EQB-BULK')) {
      bulk = { d: g.date, a: (bulk?.a ?? 0) + Number(g.amount) };
      continue;
    }
    const ref = (txt.match(/[A-Z0-9]+(?:-[A-Za-z0-9]+)+/g) ?? []).find((x) => /\d/.test(x) && !/^SPR|^PR-/.test(x)) ?? '';
    rows.push({ d: g.date, n: txt.replace(/^Remittance /, 'RTGS ').toUpperCase().replace(/"/g, '').slice(0, 60), r: ref, a: Number(g.amount) });
  }
  if (bulk) rows.push({ d: bulk.d, n: 'BULK PAYMENT DOCTOR FEES', r: 'EQB-BULK-5521', a: bulk.a });
  rows.push(
    { d: '2026-11-07', n: 'LEDGER FEE OCT', r: '', a: -1150 }, { d: '2026-11-07', n: 'EXCISE DUTY', r: '', a: -172.5 }, { d: '2026-11-23', n: 'RTGS CHARGE FT26327ABC', r: '', a: -250 },
    { d: '2026-11-15', n: 'INTEREST CREDIT', r: '', a: 1240.35 }, { d: '2026-11-19', n: 'CASH DEPOSIT BRANCH 044', r: '', a: 4800 },
  );
  rows.sort((x, y) => x.d.localeCompare(y.d));
  let bal = Math.round(opening * 100) / 100;
  const f = (x: number) => Math.abs(x).toFixed(2);
  const csv = ['Equity Bank Kenya,Statement of account,Account ****9012', 'Date,Value Date,Narrative,Reference,Debit,Credit,Balance'];
  for (const r of rows) {
    bal = Math.round((bal + r.a) * 100) / 100;
    const dd = r.d.split('-').reverse().join('/');
    csv.push(`${dd},${dd},"${r.n}",${r.r},${r.a < 0 ? f(r.a) : ''},${r.a > 0 ? f(r.a) : ''},${bal.toFixed(2)}`);
  }
  await call('maker', 'POST', '/cash/statements', { bankAccountId: eq.id, format: 'CSV', content: csv.join('\n'), statementRef: n('EQ-OPS/2026-11'), openingBalance: opening.toFixed(2), periodFrom: '2026-11-01', periodTo: '2026-11-27' });
  await call('maker', 'POST', `/cash/bank-accounts/${eq.id}/opening-clearance`, { all: true, note: 'Balances before the first imported statement' });
  for (const e of ((await call('maker', 'GET', `/cash/bank-entries?companyId=${C}`)) ?? []).filter((x: Json) => x.status === 'DRAFT')) await call('checker', 'POST', `/cash/bank-entries/${e.id}/approve`, {});
  const w2 = await call('maker', 'GET', `/cash/bank-accounts/${eq.id}/workbench`);
  const open: Json[] = (w2?.statementLines ?? []).filter((l: Json) => l.status === 'UNMATCHED');
  const interest = open.find((l) => l.description.includes('INTEREST'));
  if (interest) {
    const e = await call('treasury', 'POST', '/cash/bank-entries', { bankAccountId: eq.id, statementLineIds: [interest.id], offsetAccountId: A['4900'], description: 'Interest on current account, November' });
    await call('controller', 'POST', `/cash/bank-entries/${e.id}/approve`, {});
  }
  for (const p of w2?.proposals ?? []) await call('treasury', 'POST', `/cash/matches/${p.id}/confirm`, {});
  const dep = open.find((l) => l.description.includes('CASH DEPOSIT'));
  if (dep) await call('treasury', 'POST', '/cash/bank-entries', { bankAccountId: eq.id, statementLineIds: [dep.id], offsetAccountId: A['1999'], description: 'Unidentified branch deposit, held in suspense' }); // awaits approval
  await call('maker', 'POST', '/cash/reconciliations', { bankAccountId: eq.id, asOfDate: '2026-11-27', note: 'November month-end' });
  if (till?.id) await call('treasury', 'POST', '/cash/transfers', { companyId: C, fromBankAccountId: eq.id, toBankAccountId: till.id, transferDate: '2026-11-28', amount: '20000.00', reference: n('PETTY-TOPUP-1128'), description: 'Petty cash top-up' });
  // Refunds are left to the testers (UAT case CB-04).
  log(`statement with ${rows.length} lines imported; matches confirmed; a reconciliation submitted; a transfer`);
}

// ─────────────────────────────────────────── foreign exchange ───────────────────────────────────────────

/** USD mid rate on a business day: a gentle drift from 129.05 on 1 October (deterministic, so the cases can quote it). */
function usdRates(from: string, to: string) {
  const out: [string, string][] = [];
  let i = 0;
  for (let t = Date.parse(from); t <= Date.parse(to); t += 86_400_000) {
    const dt = new Date(t);
    if (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) continue;
    out.push([dt.toISOString().slice(0, 10), (129.05 + 0.03 * i + (i % 3 === 0 ? 0.02 : 0)).toFixed(4)]);
    i++;
  }
  return out;
}

async function fx(A: Record<string, string>) {
  section('Foreign exchange: rates, a USD insurer and supplier, a conversion to approve');
  // Daily rates as the CBK file would give them: imported by treasury, approved by the controller. 30 November is left pending.
  const usd = usdRates('2026-10-01', '2026-11-27');
  const eur = usdRates('2026-11-02', '2026-11-27').map(([dd, r]) => [dd, (Number(r) + 21.4).toFixed(4)] as const);
  const csv = ['Date,Currency,Mean', ...usd.map(([dd, r]) => `${dd.split('-').reverse().join('/')},US DOLLAR,${r}`), ...eur.map(([dd, r]) => `${dd.split('-').reverse().join('/')},EURO,${r}`)].join('\n');
  const imp = await call('treasury', 'POST', '/fx/rates/import', { companyId: C, csv });
  if (imp?.rates?.length) await call('controller', 'POST', '/fx/rates/approve', { companyId: C, ids: imp.rates.map((r: Json) => r.id) });
  await call('treasury', 'POST', '/fx/rates', { companyId: C, currency: 'USD', rateDate: '2026-11-30', rate: '130.5500' }); // for testers to approve (FX-01)

  const usdBank = await call('controller', 'POST', '/cash/bank-accounts', { companyId: C, accountId: A['1020'], code: 'EQ-USD', name: 'Equity Bank USD account', bankName: 'Equity Bank Kenya', branch: 'Upper Hill', accountNoLast4: '7731', currency: 'USD' });

  // An international insurer billed in US dollars: one invoice paid, one open.
  await prisma.payer.create({ data: { companyId: C, code: 'CIGNA', name: 'Cigna Global Health (USD)', type: 'PRIVATE_INSURER', creditTermsDays: 30 } });
  const usdInvoice = (num: string, date: string, lines: [string, string][]) =>
    send('CLINITRACK', 'clinitrack.invoice.finalized', 'invoice', num, {
      invoice_number: num, currency: 'USD', invoice_date: date, debtor_type: 'PRIVATE_INSURER', debtor_ref: 'MBR-REDACTED', payer_code: 'CIGNA', encounter_ref: `ENC-${num.slice(-4)}`,
      lines: lines.map(([svc, amt], i) => ({ line_id: `${num}-L${i + 1}`, service_line: svc, revenue_mapping_key: svc, department_code: svc === 'LAB' ? 'LAB' : svc === 'PHARMACY' ? 'PHARM' : 'OPD', amount: amt })),
    });
  await usdInvoice(n('NBO-INV-24210'), '2026-10-12', [['CONSULTATION', '450.00'], ['LAB', '1250.00']]);
  await usdInvoice(n('NBO-INV-24233'), '2026-11-04', [['CONSULTATION', '300.00'], ['PHARMACY', '820.00']]);
  const payer = await prisma.payer.findFirstOrThrow({ where: { companyId: C, code: 'CIGNA' } });
  await call('arOfficer', 'POST', '/ar/remittances', { companyId: C, payerId: payer.id, reference: n('CIGNA-SWIFT-88410'), receivedDate: '2026-11-16', currency: 'USD', amount: '1700.00', lines: [{ invoiceNumber: n('NBO-INV-24210'), amount: '1700.00' }] });

  // An imported equipment supplier invoicing in US dollars, posted and left to pay.
  const st = (type: string, entity: string, id: string, payload: Json) => send('SUPPLYTRACK', type, entity, id, payload);
  const sup = n('S-SIEMENS');
  await st('supplytrack.supplier.approved', 'supplier', sup, { supplier_id: sup, code: sup, name: 'Siemens Healthineers (USD)', currency: 'USD', payment_terms_days: 45, withholding_rate: '0', payee_ref: `vault:${sup}` });
  const po = n('PO-3001');
  await st('supplytrack.po.approved', 'purchase_order', po, { po_number: po, supplier_id: sup, currency: 'USD', order_date: '2026-10-01', lines: [{ line_ref: '1', description: 'Ultrasound probe', qty: '2', unit_price: '4800', tax_rate: '0', expense_key: 'AP_EXPENSE:EQUIPMENT' }] });
  await st('supplytrack.grn.accepted', 'goods_receipt', `GRN-${po}`, { grn_number: `GRN-${po}`, po_number: po, received_date: '2026-10-19', lines: [{ po_line_ref: '1', qty_accepted: '2' }] });
  await st('supplytrack.invoice.received', 'supplier_invoice', `SI-${n('SHL-90311')}`, { supplier_id: sup, invoice_number: n('SHL-90311'), po_number: po, match_type: 'THREE_WAY', invoice_date: '2026-10-20', currency: 'USD', subtotal: '9600.00', tax_amount: '0.00', total: '9600.00', lines: [{ po_line_ref: '1', description: 'Ultrasound probe', qty: '2', unit_price: '4800', tax_amount: '0.00' }] });
  // An open US-dollar PO: it counts against the capital vote head in shillings at the 25 November rate (BG-04).
  await st('supplytrack.po.approved', 'purchase_order', n('PO-3002'), { po_number: n('PO-3002'), supplier_id: sup, currency: 'USD', order_date: '2026-11-25', lines: [{ line_ref: '1', description: 'CT scanner X-ray tube', qty: '1', unit_price: '6500', tax_rate: '0', expense_key: 'AP_EXPENSE:EQUIPMENT' }] });

  // A conversion of USD 1,000 into the KES operating account, drafted by treasury for a checker to approve (FX-03).
  const eq = (await call('controller', 'GET', `/cash/bank-accounts?companyId=${C}`) as Json[])?.find((b: Json) => b.code === 'EQ-OPS');
  if (usdBank?.id && eq) await call('treasury', 'POST', '/cash/transfers', { companyId: C, fromBankAccountId: usdBank.id, toBankAccountId: eq.id, transferDate: '2026-11-28', amount: '1000.00', toAmount: '130950.00', reference: n('FXDEAL-1128'), description: 'Convert USD receipts to shillings' });
  log(`${usd.length + eur.length} rates approved (USD 30 Nov pending), USD bank account, 2 USD invoices (one paid), a USD supplier invoice, a conversion awaiting approval`);
}

// ─────────────────────────────────────────── KPIs and reports ───────────────────────────────────────────

async function kpis(payers: Record<string, string>, users: Record<string, { id: string }>) {
  section('KPIs & reports: targets, portfolios, scorecards, an appeal, schedules, forecast items');
  const officer = await prisma.user.findUniqueOrThrow({ where: { id: users.claimsOfficer.id } });
  const claim = (c: string, inv: string, date: string, lines: Json[], payer = 'SHA') => send('CLINITRACK', 'clinitrack.claim.submitted', 'claim', c, { claim_number: c, payer_code: payer, invoice_number: inv, submitted_date: date, submitted_by: officer.email, lines });
  const I = (x: string) => n(`NBO-INV-${x}`);
  await claim(n('SHA-CLM-1101'), I('30109'), '2026-11-06', [{ line_id: `${I('30109')}-L1`, amount: '11000.00' }, { line_id: `${I('30109')}-L2`, amount: '4800.00' }]);
  await claim(n('JUB-C-7781'), I('30110'), '2026-11-13', [{ line_id: `${I('30110')}-L1`, amount: '36000.00' }], 'JUBILEE');
  await claim(n('AAR-C-56002'), I('30111'), '2026-11-27', [{ line_id: `${I('30111')}-L1`, amount: '95000.00' }], 'AAR');
  await claim(n('SHA-CLM-1130'), I('30112'), '2026-11-21', [{ line_id: `${I('30112')}-L1`, amount: '60000.00' }]);
  await send('CLINITRACK', 'clinitrack.claim.adjudicated', 'claim', n('SHA-CLM-1101'), { claim_number: n('SHA-CLM-1101'), adjudicated_date: '2026-11-18', payer_reference: 'SHA/ADJ/90122', lines: [{ line_id: `${I('30109')}-L1`, approved_amount: '11000.00' }, { line_id: `${I('30109')}-L2`, approved_amount: '4800.00' }] });
  await send('CLINITRACK', 'clinitrack.claim.adjudicated', 'claim', n('JUB-C-7781'), { claim_number: n('JUB-C-7781'), adjudicated_date: '2026-11-24', payer_reference: 'JUB/77/11', lines: [{ line_id: `${I('30110')}-L1`, approved_amount: '33500.00', rejected_amount: '2500.00', reason_code: 'NOT_COVERED' }] });
  await send('CLINITRACK', 'clinitrack.claim.status_changed', 'claim', n('SHA-CLM-1130'), { claim_number: n('SHA-CLM-1130'), status: 'QUERIED', note: 'Discharge summary missing' });

  // Targets: drafted by the managers from the catalogue defaults, approved by someone else.
  const author: Record<string, string> = { DEBT_MANAGER: 'debtManager', DEBT_OFFICER: 'debtManager', CLAIMS_MANAGER: 'claimsManager', CLAIMS_OFFICER: 'claimsManager' };
  for (const role of Object.keys(author)) {
    const ts = await call(author[role], 'POST', '/kpis/target-sets', { companyId: C, role, periodFrom: '2026-10-01', periodTo: '2026-12-31' });
    if (ts?.id) await call('controller', 'POST', `/kpis/target-sets/${ts.id}/approve`, { note: 'Agreed at the November finance committee' });
  }
  await call('claimsManager', 'POST', '/kpis/target-sets', { companyId: C, role: 'CLAIMS_OFFICER', periodFrom: '2027-01-01', periodTo: '2027-03-31' }); // awaits approval

  const assign = (userId: string, role: string, scope: Json) => call('debtManager', 'POST', '/kpis/assignments', { companyId: C, userId, role, effectiveFrom: '2026-10-01', ...scope });
  await assign(users.debtOfficer.id, 'DEBT_OFFICER', { payerId: payers.SHA });
  await assign(users.debtOfficer.id, 'DEBT_OFFICER', { payerId: payers.AAR });
  await assign(users.debtOfficer2.id, 'DEBT_OFFICER', { debtorType: 'CORPORATE' });
  await assign(users.debtOfficer2.id, 'DEBT_OFFICER', { debtorType: 'GOVERNMENT' });
  await assign(users.debtOfficer2.id, 'DEBT_OFFICER', { patients: true });
  await assign(users.claimsOfficer.id, 'CLAIMS_OFFICER', { payerId: payers.JUBILEE });
  await call('debtOfficer', 'POST', '/ar/collections/activities', { companyId: C, party: 'PAYER', payerId: payers.AAR, type: 'CALL', note: 'Spoke to AAR claims desk; payment run on the 28th', nextActionDate: '2026-11-10' });
  await call('debtOfficer', 'POST', '/ar/collections/activities', { companyId: C, party: 'PAYER', payerId: payers.SHA, type: 'EMAIL', note: 'Sent statement and ageing to SHA county office', nextActionDate: '2026-11-20' });
  await call('debtOfficer2', 'POST', '/ar/collections/activities', { companyId: C, party: 'PAYER', payerId: payers.KPC, type: 'LETTER', note: 'Demand letter for 61-90 day balance', nextActionDate: '2026-11-15' });
  await call('debtOfficer2', 'POST', '/ar/collections/activities', { companyId: C, party: 'PAYER', payerId: payers.MOH, type: 'VISIT', note: 'Met MOH finance; awaiting exchequer release', nextActionDate: '2026-12-05' });
  await call('debtOfficer2', 'POST', '/ar/promises', { companyId: C, party: 'PAYER', payerId: payers.KPC, amount: '28000.00', promisedDate: '2026-12-10', note: 'HR confirmed staff medical cover payment' });

  for (const role of ['DEBT_MANAGER', 'DEBT_OFFICER', 'CLAIMS_MANAGER', 'CLAIMS_OFFICER']) await call('debtManager', 'POST', '/kpis/scorecards/generate', { companyId: C, role, periodFrom: '2026-11-01', periodTo: '2026-11-30' });
  const cards: Json[] = (await call('debtManager', 'GET', `/kpis/scorecards?companyId=${C}`)) ?? [];
  for (const c of cards) {
    if (c.role === 'DEBT_OFFICER') await call('debtManager', 'POST', `/kpis/scorecards/${c.id}/review`, { manual: [{ kpiCode: 'DO_DOCUMENTATION', actual: c.subject?.id === users.debtOfficer.id ? '94' : '81', note: 'Sample of 10 files' }], reviewNote: 'Reviewed with the officer' });
    if (c.role === 'CLAIMS_MANAGER') await call('claimsManager', 'POST', `/kpis/scorecards/${c.id}/review`, { manual: [{ kpiCode: 'CM_TEAM_QUALITY', actual: '88', note: 'QA sample of 20 claims' }] });
  }
  for (const c of cards) if (['DEBT_OFFICER', 'CLAIMS_OFFICER', 'CLAIMS_MANAGER'].includes(c.role)) await call('controller', 'POST', `/kpis/scorecards/${c.id}/publish`, {});
  const mine = cards.find((c) => c.role === 'DEBT_OFFICER' && c.subject?.id === users.debtOfficer.id);
  if (mine) await call('debtOfficer', 'POST', `/kpis/scorecards/${mine.id}/appeals`, { kpiCode: 'DO_COLLECTED', reason: 'The AAR receipt of 28 Nov was posted on 1 Dec; it should count in November', proposedActual: '1150000' });

  await call('maker', 'POST', '/cash/forecast/items', { companyId: C, expectedOn: '2026-12-15', direction: 'IN', amount: '2500000.00', description: 'County capitation grant, Q4' });
  await call('maker', 'POST', '/cash/forecast/items', { companyId: C, expectedOn: '2027-01-05', direction: 'OUT', amount: '400000.00', description: 'Equipment loan instalment (theatre lights)' });
  const recips: Json[] = (await call('controller', 'GET', `/reports/schedules/recipients?companyId=${C}`)) ?? [];
  const s = await call('controller', 'POST', '/reports/schedules', { companyId: C, name: 'Weekly cash & collections pack', sections: ['CASH_POSITION', 'CASH_FORECAST', 'AR_AGEING', 'CLAIM_TO_CASH', 'KPI_SCORECARDS'], formats: ['PDF', 'XLSX'], frequency: 'WEEKLY', dayOfWeek: 1, timeOfDay: '07:00', recipients: recips.filter((r) => [users.checker.id, users.debtManager.id].includes(r.id)).map((r) => r.id) });
  await call('checker', 'POST', '/reports/schedules', { companyId: C, name: 'Month-end management pack', sections: ['TRIAL_BALANCE', 'AR_AGEING', 'AP_AGEING', 'BUDGET_VS_ACTUAL', 'PAYROLL_LIABILITIES', 'STATUTORY_AGEING', 'DOCTOR_FUND', 'RECON_EXCEPTIONS'], formats: ['PDF'], frequency: 'MONTHLY', dayOfMonth: 3, timeOfDay: '06:30' });
  if (s?.id) await call('controller', 'POST', `/reports/schedules/${s.id}/run-now`, {});
  log(`4 claims, 4 approved target sets (1 draft), 6 portfolio assignments, ${cards.length} scorecards, 1 appeal, 2 schedules`);
}

// ─────────────────────────────────────────── data protection ───────────────────────────────────────────

async function privacy() {
  section('Data protection: access log entries, holds, retention, data subject requests');
  await call('arOfficer', 'GET', `/ar/statement?companyId=${C}&patientRef=PT-7Q2K91`);
  await call('debtOfficer', 'GET', `/ar/statement?companyId=${C}&patientRef=PT-3M8D20`);
  await call('dpo', 'POST', '/privacy/holds', { companyId: C, recordClass: 'REPORT_FILES', reason: 'KRA audit of FY2025 (notice ref KRA/LTO/2026/118)' });
  const h2 = await call('groupDpo', 'POST', '/privacy/holds', { companyId: C, reason: 'Supplier dispute, ELRC case 44 of 2026' });
  if (h2?.id) await call('dpo', 'POST', `/privacy/holds/${h2.id}/release`, { note: 'Case withdrawn on 25 Nov 2026' });
  await call('groupDpo', 'POST', '/privacy/retention/preview', {});
  const r1 = await call('dpo', 'POST', '/privacy/requests', { companyId: C, subjectType: 'PATIENT', subjectRef: 'PT-7Q2K91', kind: 'ACCESS', receivedOn: '2026-11-27', channel: 'Email' });
  if (r1?.id) await call('dpo', 'GET', `/privacy/requests/${r1.id}/export?format=json`);
  const r2 = await call('dpo', 'POST', '/privacy/requests', { companyId: C, subjectType: 'EMPLOYEE', subjectRef: n('EMP-1006'), kind: 'ERASURE', receivedOn: '2026-11-18', channel: 'Letter' });
  if (r2?.id) await call('dpo', 'POST', `/privacy/requests/${r2.id}/close`, { outcome: 'REJECTED', note: 'Payroll records are kept 7 years under the Tax Procedures Act; processing restricted to that purpose. Letter sent 24 Nov.' });
  await call('dpo', 'POST', '/privacy/requests', { companyId: C, subjectType: 'DOCTOR', subjectRef: 'DR-1001', kind: 'RECTIFICATION', receivedOn: '2026-11-12', channel: 'Email', details: 'Specialty shown wrongly' });
  log('2 statement views logged, 1 active hold, 1 released, a retention preview, 3 data subject requests');
}

// ─────────────────────────────────────────── access ───────────────────────────────────────────

async function access() {
  section('Users and access: a new starter waiting for approval, a conflicting request, a leaver');
  const starter = await call('admin', 'POST', '/access/users', { email: `wanjiru.ap${S.toLowerCase()}@demo.fintrack.local`, displayName: 'Wanjiru New AP Officer' });
  if (starter?.id) await call('admin', 'POST', '/access/requests', { userId: starter.id, kind: 'GRANT', role: 'AP_OFFICER', companyId: C, justification: 'Joins the AP team from 1 December 2026 (HR ref HR/JN/2026/311)' });
  const faith = (await call('admin', 'GET', `/access/users?companyId=${C}&search=Faith`))?.[0];
  if (faith?.id) await call('admin', 'POST', '/access/requests', { userId: faith.id, kind: 'GRANT', role: 'TREASURY_OFFICER', companyId: C, justification: 'Cover for the Treasury Officer during December leave, two weeks only' });
  const leaver = await call('admin', 'POST', '/access/users', { email: `peter.leaver${S.toLowerCase()}@demo.fintrack.local`, displayName: 'Peter Leaver' });
  if (leaver?.id) {
    const g = await call('admin', 'POST', '/access/requests', { userId: leaver.id, kind: 'GRANT', role: 'AR_OFFICER', companyId: C, justification: 'Temporary AR cover for November' });
    if (g?.id) await call('controller', 'POST', `/access/requests/${g.id}/approve`, { note: 'Approved for November' });
  }
  log('1 new starter and 1 conflicting grant waiting for approval; Peter Leaver holds AR Officer');
}

// ─────────────────────────────────────────── finance operations KPIs ───────────────────────────────────────────

async function financeOperationsKpis() {
  section('Finance operations KPIs: framework default targets proposed, one owner named');
  const d = await call('controller', 'POST', '/fop/targets/defaults', { companyId: C, effectiveFrom: '2026-10-01' });
  const dso = (await call('controller', 'GET', `/fop/owner-candidates?companyId=${C}&kpiCode=CREDIT_DSO`))?.people?.[0];
  if (dso?.id) await call('controller', 'POST', '/fop/owners', { companyId: C, kpiCode: 'CREDIT_DSO', userId: dso.id, effectiveFrom: '2026-10-01' });
  log(`${d?.proposed ?? 0} default targets waiting for approval; Rose Credit Control Manager owns 3.1`);
}

// ─────────────────────────────────────────── credit control ───────────────────────────────────────────

async function creditControl(payers: Record<string, string>) {
  section('Credit control: a limit in force, one waiting for approval, a plan to approve, and the reminder ladder');
  await call('creditManager', 'PATCH', `/credit/accounts/${payers.KPC}/contact`, { contactName: 'Jane Wambui, Accounts Payable', contactEmail: 'ap@kpc.example.com', postalAddress: 'Kenya Pipeline Company, PO Box 73442-00200, Nairobi' });
  // KPC: 28,000 invoiced on 30 Jul against a 25,000 limit, so the account is suspended and CliniTrack is told.
  const kpc = await call('debtManager', 'POST', '/credit/reviews', { payerId: payers.KPC, creditLimit: '25000', reviewDate: '2027-06-30', assessment: 'Staff scheme; pays in 70 to 90 days, slower since the August restructuring' });
  if (kpc?.id) await call('creditManager', 'POST', `/credit/reviews/${kpc.id}/approve`, { note: 'Agreed at the November credit meeting' });
  await call('debtManager', 'POST', '/credit/reviews', { payerId: payers.AAR, creditLimit: '50000', reviewDate: '2027-03-31', assessment: 'Contract renewed to March 2027; pays within 45 days on average' });
  await call('debtManager', 'POST', '/credit/plans', { companyId: C, party: 'PAYER', payerId: payers.MOH, note: 'Agreed with the PS office after the exchequer release', instalments: [{ dueDate: '2027-01-15', amount: '20000' }, { dueDate: '2027-02-15', amount: '20000' }] });
  await call('arOfficer', 'POST', '/credit/evaluate', { companyId: C });
  const accounts = (await call('arOfficer', 'GET', `/credit/accounts?companyId=${C}`)) as Json[];
  const run = await call('arOfficer', 'POST', '/credit/dunning/run', { companyId: C });
  log(`suspended: ${accounts.filter((a: Json) => a.status === 'SUSPENDED').map((a: Json) => a.payer.code).join(', ')}; on watch: ${accounts.filter((a: Json) => a.status === 'WATCH').map((a: Json) => a.payer.code).join(', ') || 'none'}`);
  log(`KPC limit 25,000 in force; AAR limit and a MOH plan waiting for approval; ${run?.letters?.length ?? 0} letters produced (${(run?.letters ?? []).map((l: Json) => `${l.payerCode} ${l.ruleCode}`).join(', ')})`);
}

// ─────────────────────────────────────────── prepayments, retention, returns ───────────────────────────────────────────

async function apAdvances(ref: { facilities: { nbo: { id: string } } }) {
  section('Accounts payable: a contractor advance, retention, and a purchase return');
  const st = (type: string, entity: string, id: string, payload: Json) => send('SUPPLYTRACK', type, entity, id, payload);
  // Capital works in progress: not on any vote head, so the budget cases are unaffected.
  const wip = await prisma.account.create({ data: { companyId: C, code: '1650', name: 'Capital Work in Progress', type: 'ASSET', normalBalance: 'DEBIT' } });
  await prisma.accountMapping.create({ data: { companyId: C, mappingKey: 'AP_EXPENSE:CAPITAL_WORKS', accountId: wip.id } });

  const sup = n('S-BUILD');
  await st('supplytrack.supplier.approved', 'supplier', sup, { supplier_id: sup, code: sup, name: 'Jenga Builders Ltd', currency: 'KES', payment_terms_days: 14, withholding_rate: '0.03', payee_ref: `vault:${sup}` });
  const po = n('PO-3101');
  await st('supplytrack.po.approved', 'purchase_order', po, { po_number: po, supplier_id: sup, currency: 'KES', order_date: '2026-11-02', lines: [{ line_ref: '1', description: 'Maternity theatre renovation (lump sum)', qty: '1', unit_price: '2500000', tax_rate: '0.16', expense_key: 'AP_EXPENSE:CAPITAL_WORKS' }] });
  const supplier = (await call('apOfficer', 'GET', `/ap/suppliers?companyId=${C}`) as Json[]).find((x: Json) => x.code === sup);
  const adv = await call('apOfficer', 'POST', '/ap/prepayments', { companyId: C, facilityId: ref.facilities.nbo.id, supplierId: supplier?.id, poNumber: po, currency: 'KES', subtotal: '500000.00', taxAmount: '80000.00', purpose: 'Mobilisation advance, 20% per contract clause 7', requestDate: '2026-11-03', dueDate: '2026-11-06' });
  await call('checker', 'POST', `/ap/prepayments/${adv.id}/approve`, {});
  const run = await call('apOfficer', 'POST', '/ap/payment-runs', { companyId: C, paymentDate: '2026-11-06', currency: 'KES', items: [{ invoiceId: adv.id, amount: '580000.00' }] });
  await call('checker', 'POST', `/ap/payment-runs/${run.id}/approve`, {});
  const ex = await call('treasury', 'POST', `/ap/payment-runs/${run.id}/execute`, {});
  if (ex?.instructions?.[0]) await call('treasury', 'POST', `/ap/payment-items/${ex.instructions[0].itemId}/result`, { status: 'PAID', bankReference: 'FT26310MOB' });
  // Interim certificate 1: 40% of the works accepted, 10% retention held.
  await st('supplytrack.grn.accepted', 'goods_receipt', n('IPC-3101-01'), { grn_number: n('IPC-3101-01'), po_number: po, kind: 'SERVICE', received_date: '2026-11-23', lines: [{ po_line_ref: '1', qty_accepted: '0.4' }] });
  await st('supplytrack.invoice.received', 'supplier_invoice', `SI-${n('JBL-IPC-01')}`, { supplier_id: sup, invoice_number: n('JBL-IPC-01'), po_number: po, match_type: 'THREE_WAY', invoice_date: '2026-11-24', currency: 'KES', subtotal: '1000000.00', tax_amount: '160000.00', total: '1160000.00', retention_amount: '100000.00', lines: [{ po_line_ref: '1', description: 'Interim payment certificate 1 (40%)', qty: '0.4', unit_price: '2500000', tax_amount: '160000.00' }] });
  log(`advance ${adv.invoiceNumber} paid (580,000 less 15,000 withholding); ${n('JBL-IPC-01')} posted with 100,000 retention, advance not yet applied`);

  // Gloves invoiced, then 12 boxes sent back: the invoice is held until Kenya Medical Supplies sends a credit note.
  const gp = n('PO-1003');
  await st('supplytrack.po.approved', 'purchase_order', gp, { po_number: gp, supplier_id: n('S-MEDS'), currency: 'KES', order_date: '2026-11-05', lines: [{ line_ref: '1', description: 'Examination gloves, nitrile M (box of 100)', qty: '120', unit_price: '850', tax_rate: '0.16', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }] });
  await st('supplytrack.grn.accepted', 'goods_receipt', `GRN-${gp}`, { grn_number: `GRN-${gp}`, po_number: gp, received_date: '2026-11-10', lines: [{ po_line_ref: '1', qty_accepted: '120' }] });
  await st('supplytrack.invoice.received', 'supplier_invoice', `SI-${n('KMS-9015')}`, { supplier_id: n('S-MEDS'), invoice_number: n('KMS-9015'), po_number: gp, match_type: 'THREE_WAY', invoice_date: '2026-11-12', currency: 'KES', subtotal: '102000.00', tax_amount: '16320.00', total: '118320.00', lines: [{ po_line_ref: '1', description: 'Examination gloves', qty: '120', unit_price: '850', tax_amount: '16320.00' }] });
  await st('supplytrack.return.dispatched', 'purchase_return', n('RTN-0412'), { return_number: n('RTN-0412'), po_number: gp, return_date: '2026-11-18', reason: 'Punctured boxes', lines: [{ po_line_ref: '1', qty_returned: '12' }] });
  log(`${n('RTN-0412')}: 12 boxes returned; ${n('KMS-9015')} on hold awaiting an 11,832 credit note`);
}

// ─────────────────────────────────────────── month-end close ───────────────────────────────────────────

async function monthEnd() {
  section('Month-end close: reagents received in November, not yet invoiced');
  const st = (type: string, entity: string, id: string, payload: Json) => send('SUPPLYTRACK', type, entity, id, payload);
  const po = n('PO-2003');
  await st('supplytrack.po.approved', 'purchase_order', po, { po_number: po, supplier_id: n('S-LAB'), currency: 'KES', order_date: '2026-11-16', lines: [{ line_ref: '1', description: 'Haematology reagent kits', qty: '60', unit_price: '1450', tax_rate: '0.16', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }] });
  await st('supplytrack.grn.accepted', 'goods_receipt', `GRN-${po}`, { grn_number: `GRN-${po}`, po_number: po, received_date: '2026-11-26', lines: [{ po_line_ref: '1', qty_accepted: '60' }] });
  const nov = ((await call('auditor', 'GET', `/periods?companyId=${C}`)) as Json[]).find((p: Json) => p.code === '2026-11');
  const c = nov ? await call('auditor', 'GET', `/close/periods/${nov.id}/checklist`) : null;
  log(`${po}: 60 kits (87,000 before VAT) received 26 November, no invoice yet; November checklist: ${c ? `${c.passed} passed, ${c.exceptions} need attention` : 'not available'}`);
}

// ─────────────────────────────────────────── fixed assets ───────────────────────────────────────────

async function fixedAssets(ref: { facilities: { nbo: { id: string } } }) {
  section('Fixed assets: a buildings category and a CT scanner brought in from the old system');
  const mk = (code: string, name: string, nb: 'DEBIT' | 'CREDIT') => prisma.account.create({ data: { companyId: C, code, name, type: 'ASSET', normalBalance: nb } });
  const cost = await mk('1700', 'Buildings and Improvements', 'DEBIT');
  const acc = await mk('1710', 'Accumulated Depreciation - Buildings', 'CREDIT');
  const dep = await prisma.account.findFirstOrThrow({ where: { companyId: C, code: '6600' } });
  await call('controller', 'POST', '/assets/categories', { companyId: C, code: 'BUILDINGS', name: 'Buildings and improvements', costAccountId: cost.id, accumAccountId: acc.id, expenseAccountId: dep.id, usefulLifeMonths: 240 });
  const cats = (await call('auditor', 'GET', `/assets/categories?companyId=${C}`)) as Json[];
  const equipment = cats.find((c: Json) => c.code === 'MEDICAL_EQUIPMENT');
  // Bought January 2024 for 4,800,000 over 8 years; 1,650,000 depreciated in the old system up to 30 September 2026.
  const ct = await call('maker', 'POST', '/assets', { companyId: C, categoryId: equipment.id, source: 'OPENING', facilityId: ref.facilities.nbo.id, description: 'CT scanner, radiology', tagNo: 'NBO-RAD-001', serialNo: 'CT-64-8812', cost: '4800000', openingAccumulated: '1650000', usefulLifeMonths: 96, inServiceDate: '2024-01-01', postingDate: '2026-10-01' });
  await call('checker', 'POST', `/assets/${ct.id}/approve`, {});
  const cand = (await call('auditor', 'GET', `/assets/candidates?companyId=${C}`)) as Json[];
  log(`categories MEDICAL_EQUIPMENT (1600/1610/6600) and BUILDINGS (1700/1710/6600); ${ct.assetNo} CT scanner on the register; ${cand.length} supplier invoice line(s) on asset accounts waiting to be capitalised`);
}

// ─────────────────────────────────────────── treasury and cash ───────────────────────────────────────────

async function treasury(ref: { facilities: { nbo: { id: string } }; users: Record<string, { id: string }> }) {
  section('Treasury: rules table, a run waiting for its second signatory, forecast snapshots, petty cash and cashier sessions');
  const nbo = ref.facilities.nbo.id;
  // Rules table: a Nairobi cashier tolerance in force, and a lower voucher approval threshold from January waiting for approval.
  const tol = await call('maker', 'POST', '/treasury/rules', { companyId: C, facilityId: nbo, key: 'CASHIER_VARIANCE_TOLERANCE', value: '50', effectiveFrom: new Date().toISOString().slice(0, 10), reason: 'Coins and rounding at the Nairobi tills' });
  if (tol?.id) await call('checker', 'POST', `/treasury/rules/${tol.id}/approve`, { note: 'Agreed with the finance controller' });
  await call('maker', 'POST', '/treasury/rules', { companyId: C, key: 'PETTY_VOUCHER_APPROVAL_ABOVE', value: '1500', effectiveFrom: '2027-01-01', reason: 'Internal audit asked for a second look at vouchers above 1,500' });

  // The annual malpractice cover, 1,250,000 on its own expense account (no vote head, December, so no November figure
  // moves), is above the 1,000,000 release threshold: George signs, a second signatory is still needed.
  const ins = await prisma.account.create({ data: { companyId: C, code: '6200', name: 'Insurance Premiums', type: 'EXPENSE', normalBalance: 'DEBIT' } });
  await prisma.accountMapping.create({ data: { companyId: C, mappingKey: 'AP_EXPENSE:INSURANCE', accountId: ins.id } });
  const sup = n('S-INSURE');
  await send('SUPPLYTRACK', 'supplytrack.supplier.approved', 'supplier', sup, { supplier_id: sup, code: sup, name: 'Madison Medical Indemnity Ltd', currency: 'KES', payment_terms_days: 30, withholding_rate: '0', payee_ref: `vault:${sup}` });
  await send('SUPPLYTRACK', 'supplytrack.invoice.received', 'supplier_invoice', `SI-${n('MMI-2027-001')}`, { supplier_id: sup, invoice_number: n('MMI-2027-001'), match_type: 'NON_PO', invoice_date: '2026-12-01', currency: 'KES', subtotal: '1250000.00', tax_amount: '0.00', total: '1250000.00', lines: [{ description: 'Medical malpractice cover, calendar 2027', qty: '1', unit_price: '1250000', tax_amount: '0.00', expense_key: 'AP_EXPENSE:INSURANCE' }] });
  const inv = await prisma.apInvoice.findFirst({ where: { companyId: C, invoiceNumber: n('MMI-2027-001') }, include: { exceptions: true } });
  for (const x of inv?.exceptions ?? []) await call('controller', 'POST', `/ap/exceptions/${x.id}/override`, { note: 'Annual insurance premium; no purchase order by policy' });
  if (inv) await call('checker', 'POST', `/ap/invoices/${inv.id}/approve`, {});
  const run = inv ? await call('apOfficer', 'POST', '/ap/payment-runs', { companyId: C, paymentDate: '2026-12-04', currency: 'KES', items: [{ invoiceId: inv.id, amount: '1250000.00' }] }) : null;
  if (run?.id) {
    await call('checker', 'POST', `/ap/payment-runs/${run.id}/approve`, {});
    const first = await call('treasury', 'POST', `/ap/payment-runs/${run.id}/execute`, {});
    if (first?.release?.release !== false) problems.push(`[${step}] ${run.runNo} was released on one signature`);
  } else problems.push(`[${step}] could not prepare the insurance payment run`);

  // Forecast snapshots for the November weeks, frozen from today's records (go-live), so accuracy can be measured.
  for (const monday of ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23']) await call('treasury', 'POST', '/treasury/snapshots', { companyId: C, asOf: monday });

  // Petty cash: a 20,000 float at Nairobi outpatients held by George, two small vouchers, one waiting for approval, and a count 50 short.
  const pc = await prisma.account.create({ data: { companyId: C, code: '1015', name: 'Petty Cash - Nairobi', type: 'ASSET', normalBalance: 'DEBIT' } });
  const fl = await call('maker', 'POST', '/treasury/petty-cash/floats', { companyId: C, facilityId: nbo, code: 'PC-NBO-OPD', name: 'Nairobi outpatient petty cash', custodianId: ref.users.treasury.id, imprest: '20000', accountId: pc.id });
  let pcv = '';
  if (fl?.id) {
    await call('checker', 'POST', `/treasury/petty-cash/floats/${fl.id}/approve`, {});
    const acct = async (code: string) => (await prisma.account.findFirstOrThrow({ where: { companyId: C, code } })).id;
    const today = new Date().toISOString().slice(0, 10);
    await call('treasury', 'POST', `/treasury/petty-cash/floats/${fl.id}/vouchers`, { voucherDate: today, payee: 'Kamau Hardware', description: 'Light bulbs for ward 3', accountId: await acct('6100'), amount: '850' });
    await call('treasury', 'POST', `/treasury/petty-cash/floats/${fl.id}/vouchers`, { voucherDate: today, payee: 'Speedy Couriers', description: 'Lab samples to the referral lab', accountId: await acct('6000'), amount: '1200' });
    const big = await call('treasury', 'POST', `/treasury/petty-cash/floats/${fl.id}/vouchers`, { voucherDate: today, payee: 'Nairobi Water', description: 'Emergency plumbing repair, maternity', accountId: await acct('6100'), amount: '3500' });
    pcv = big?.voucherNo ?? '';
    await call('maker', 'POST', `/treasury/petty-cash/floats/${fl.id}/counts`, { denominations: { '1000': 17, '500': 1, '200': 2 }, witnessName: 'Grace Nurse In-charge', note: '50 short; custodian to check the courier change' });
  }

  // Cashier sessions on 1 December: Wanjiru at Nairobi is 200 short in cash; Otieno at Kisumu balances.
  const day = '2026-12-01';
  const rc = (no: string, method: string, amount: string, session: string, facility?: string) =>
    send('CLINITRACK', 'clinitrack.payment.received', 'receipt', n(no), { receipt_number: n(no), patient_ref: `PT-${no}`, method, amount, currency: 'KES', received_date: day, cashier_session_id: n(session) }, { facility });
  await rc('RCPT-81001', 'CASH', '2500.00', 'CS-NBO-0412');
  await rc('RCPT-81002', 'CASH', '2000.00', 'CS-NBO-0412');
  await rc('RCPT-81003', 'MPESA', '6200.00', 'CS-NBO-0412');
  await rc('RCPT-81010', 'CASH', '1800.00', 'CS-KSM-0077', fac.ksm);
  const session = (id: string, cashier: string, name: string, totals: Json[], facility?: string) =>
    send('CLINITRACK', 'clinitrack.cashier_session.closed', 'cashier_session', n(id), { session_id: n(id), cashier_ref: cashier, cashier_name: name, till_ref: 'TILL-1', business_date: day, opened_at: `${day}T07:00:00+03:00`, closed_at: `${day}T19:00:00+03:00`, currency: 'KES', totals }, { facility });
  await session('CS-NBO-0412', 'CSH-07', 'Wanjiru Kamau', [{ tender: 'CASH', expected: '4500.00', counted: '4300.00', receipts: 2 }, { tender: 'MPESA', expected: '6200.00', counted: '6200.00', receipts: 1 }]);
  await session('CS-KSM-0077', 'CSH-21', 'Otieno Ouma', [{ tender: 'CASH', expected: '1800.00', counted: '1800.00', receipts: 1 }], fac.ksm);
  // The paybill statement for 1 December shows 6,000: 200 less than the receipts (an M-PESA reversal still to be traced).
  const mp = await prisma.bankAccount.findFirst({ where: { companyId: C, code: 'MPESA-PB' } });
  if (mp) {
    const csv = ['Safaricom M-PESA,Statement of account,Paybill 400200', 'Date,Value Date,Narrative,Reference,Debit,Credit,Balance', '01/12/2026,01/12/2026,"PAYBILL SETTLEMENT 01 DEC",MP-0112,,6000.00,6000.00'];
    await call('maker', 'POST', '/cash/statements', { bankAccountId: mp.id, format: 'CSV', content: csv.join('\n'), statementRef: n('MPESA-PB/2026-12-01'), openingBalance: '0.00', periodFrom: day, periodTo: day });
  }
  log(`rules: Nairobi cashier tolerance 50 in force, voucher approval 1,500 from January waiting; ${run?.runNo ?? 'insurance run'} (1,250,000) waiting for a second signatory; 4 November snapshots; PC-NBO-OPD with ${pcv} waiting for approval and a count 50 short; ${n('CS-NBO-0412')} 200 short in cash, ${n('CS-KSM-0077')} balanced; paybill 200 short of receipts on ${day}`);
}

// ─────────────────────────────────────────── reconciliation and reporting governance ───────────────────────────────────────────

/** A one-page PDF with a line of text, as the supporting document a user would attach. */
const pdf = (text: string) => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj 4 0 obj<</Length ${text.length + 40}>>stream\nBT /F1 12 Tf 50 780 Td (${text.replace(/[()\\]/g, '')}) Tj ET\nendstream endobj 5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`).toString('base64');
async function attach(who: string, entityType: string, entityId: string, fileName: string, text: string) {
  return call(who, 'POST', '/governance/documents', { entityType, entityId, fileName, content: pdf(text) });
}

async function governance(ref: { facilities: { nbo: { id: string } }; users: Record<string, { id: string }> }, A: Record<string, string>) {
  section('Governance: reconciliation register, compliance calendar, licences and the cash flow statement');
  const G = '/governance';
  const U = ref.users;
  const nov = ((await call('auditor', 'GET', `/periods?companyId=${C}`)) as Json[]).find((p: Json) => p.code === '2026-11');
  // Register (C4): Amina prepares and Brian reviews the main balance sheet accounts monthly; equity yearly.
  // Every balance sheet account with a balance goes in, except 1400 VAT Input Recoverable, left for GOV-01.
  const reg: Record<string, string> = {};
  const accounts = ((await call('controller', 'GET', `${G}/recon/register?companyId=${C}`))?.accounts ?? []) as Json[];
  const freq = (code: string) => (code.startsWith('3') ? 'ANNUAL' : ['1600', '1610', '1700', '1710'].includes(code) ? 'QUARTERLY' : 'MONTHLY');
  for (const a of accounts.filter((x) => Number(x.balance) !== 0 && x.code !== '1400')) {
    const e = await call('controller', 'POST', `${G}/recon/register`, { companyId: C, accountId: a.accountId, frequency: freq(a.code), preparerId: U.maker.id, reviewerId: U.checker.id });
    if (e?.id) reg[a.code] = e.id;
  }
  if (nov && reg['1500'] && reg['2300']) {
    // Prepayments: the schedule is 41,666.67 lower because November's amortisation is still waiting for approval.
    const pre = await call('maker', 'POST', `${G}/recon/periods/${nov.id}/start/${reg['1500']}`, {});
    if (pre?.id) {
      await call('maker', 'PATCH', `${G}/recon/${pre.id}/support`, { supportingBalance: '458333.33', supportingSource: 'Prepayment schedule at 30 November' });
      await call('maker', 'POST', `${G}/recon/${pre.id}/items`, { description: 'November insurance amortisation, journal awaiting approval', amount: '41666.67', reference: 'Reclass prepaid insurance' });
      await attach('maker', 'RECONCILIATION', pre.id, 'prepayment-schedule-nov-2026.pdf', 'Prepayment schedule 30 November 2026');
      await call('maker', 'POST', `${G}/recon/${pre.id}/prepare`, {});
      await call('checker', 'POST', `${G}/recon/${pre.id}/review`, { note: 'Agreed to the schedule and the pending reclass' });
    }
    // Accrued expenses: prepared to the accruals listing, waiting for Brian's review.
    const acc = await call('maker', 'POST', `${G}/recon/periods/${nov.id}/start/${reg['2300']}`, {});
    if (acc?.id) {
      const v = await call('maker', 'GET', `${G}/recon/${acc.id}`);
      await call('maker', 'PATCH', `${G}/recon/${acc.id}/support`, { supportingBalance: v.ledgerBalance, supportingSource: 'Accruals listing at 30 November' });
      await call('maker', 'POST', `${G}/recon/${acc.id}/prepare`, {});
    }
  } else problems.push(`[${step}] could not set up the November reconciliations`);
  const rp = nov ? await call('auditor', 'GET', `${G}/recon/periods/${nov.id}`) : null;

  // Compliance calendar from 1 November: payroll returns for October filed, one late; the housing levy still overdue.
  await call('controller', 'POST', `${G}/compliance/obligations/standard`, { companyId: C, firstDueFrom: '2026-11-01' });
  const obl = await call('auditor', 'GET', `${G}/compliance/obligations?companyId=${C}`);
  const it = obl?.obligations?.find((o: Json) => o.code === 'INSTALMENT-TAX');
  if (it) await call('controller', 'PATCH', `${G}/compliance/obligations/${it.id}`, { annualAmount: '4800000' });
  const cal = await call('auditor', 'GET', `${G}/compliance/calendar?companyId=${C}&from=2026-11-01&to=2026-11-30`);
  const due = (code: string) => cal?.items?.find((i: Json) => i.code === code);
  for (const [code, who, on, refNo] of [['PAYE', 'payrollAccountant', '2026-11-08', 'KRA-PAYE-2026-10'], ['SHIF', 'payrollAccountant', '2026-11-09', 'SHA-2026-10-7731'], ['NSSF', 'payrollAccountant', '2026-11-12', 'NSSF-2026-10-118'], ['WHT', 'maker', '2026-11-19', 'KRA-WHT-2026-10'], ['VAT', 'maker', '2026-11-20', 'KRA-VAT-2026-10'], ['MGMT-ACCOUNTS', 'checker', '2026-11-10', 'Board pack October']] as const) {
    const i = due(code);
    if (!i) { problems.push(`[${step}] ${code} is not on the November calendar`); continue; }
    await attach(who, 'COMPLIANCE_ITEM', i.id, `${code.toLowerCase()}-acknowledgement.pdf`, `${code} acknowledgement ${refNo}`);
    await call(who, 'POST', `${G}/compliance/items/${i.id}/submit`, { submittedOn: on, reference: refNo });
  }
  const after = await call('auditor', 'GET', `${G}/compliance/calendar?companyId=${C}&from=2026-11-01&to=2026-11-30`);

  // Licences: the Nairobi operating licence is inside its reminder window; the pharmacy licence was renewed.
  const today = new Date();
  const plus = (days: number) => new Date(today.getTime() + days * 86400000).toISOString().slice(0, 10);
  await call('maker', 'POST', `${G}/compliance/licences`, { companyId: C, facilityId: ref.facilities.nbo.id, name: 'Hospital operating licence', authority: 'KMPDC', licenceNo: n('KMPDC-H-0042'), expiryDate: plus(45), reminderDays: 60, ownerUserId: U.controller.id });
  const ppb = await call('maker', 'POST', `${G}/compliance/licences`, { companyId: C, facilityId: ref.facilities.nbo.id, name: 'Pharmacy premises licence', authority: 'PPB', licenceNo: n('PPB-P-1188'), expiryDate: plus(10), reminderDays: 30 });
  if (ppb?.id) {
    await attach('maker', 'LICENCE', ppb.id, 'ppb-licence-2027.pdf', 'PPB pharmacy premises licence 2027');
    await call('maker', 'POST', `${G}/compliance/licences/${ppb.id}/renew`, { newExpiry: plus(375), reference: 'PPB receipt 55120' });
  }
  await call('maker', 'POST', `${G}/compliance/licences`, { companyId: C, name: 'Radiation protection licence', authority: 'KNRA', licenceNo: n('KNRA-0931'), expiryDate: plus(300), reminderDays: 90 });

  const cf = nov ? await call('auditor', 'GET', `/reports/cash-flow?companyId=${C}&periodId=${nov.id}`) : null;
  if (cf && !cf.ties) problems.push(`[${step}] the November cash flow statement does not tie to cash (difference ${cf.current?.difference})`);
  log(`register: ${Object.keys(reg).length} accounts; November: ${rp ? `${rp.summary.reviewed} of ${rp.summary.due} reviewed, ${rp.summary.waiting} awaiting review, ${rp.summary.notInRegister} not in register` : 'not available'}`);
  log(`compliance: ${after?.summary ? `${after.summary.onTime} of ${after.summary.due} November items on time (${after.summary.pct}%), ${after.summary.overdue} overdue` : 'not available'}; instalment tax 4,800,000 a year; 3 licences (KMPDC renewal due, PPB renewed)`);
  log(`cash flow November: operating ${cf?.current?.operating?.total ?? '?'}, net change ${cf?.current?.netChange ?? '?'}, ${cf?.ties ? 'ties to cash' : 'does not tie'}`);
}

// ─────────────────────────────────────────── tariff governance ───────────────────────────────────────────

async function tariff() {
  section('Tariff: chargemaster, costs, price changes with the Tariff Committee, reviews and the billed price check');
  const T = '/tariff';
  const today = new Date().toISOString().slice(0, 10);
  const plus = (days: number) => new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
  const csv = (rows: string[][]) => Buffer.from(rows.map((r) => r.join(',')).join('\n')).toString('base64');
  // Services from CliniTrack, then the rest of the chargemaster from the go-live import.
  const svc = (code: string, name: string, category: string, dept: string, components?: { service_code: string; quantity: string }[]) =>
    send('CLINITRACK', 'clinitrack.service.upserted', 'service', n(code), { service_code: code, name, category, department_code: dept, active: true, ...(components ? { components } : {}) });
  await svc('CONS-GP', 'General practitioner consultation', 'CONSULTATION', 'OPD');
  await svc('CONS-SPEC', 'Specialist consultation', 'CONSULTATION', 'OPD');
  await svc('LAB-FBC', 'Full blood count', 'LABORATORY', 'LAB');
  await svc('LAB-MAL', 'Malaria rapid test', 'LABORATORY', 'LAB');
  await svc('PH-PARA', 'Paracetamol 500 mg (10)', 'PHARMACY', 'PHARM');
  await svc('MAT-NVD', 'Normal delivery package', 'PACKAGE', 'OPD', [{ service_code: 'CONS-SPEC', quantity: '2' }, { service_code: 'LAB-FBC', quantity: '1' }, { service_code: 'BED-GEN', quantity: '2' }]);
  await call('tariffManager', 'POST', `${T}/imports`, { companyId: C, kind: 'SERVICES', fileName: 'chargemaster-go-live.csv', content: csv([
    ['code', 'name', 'category', 'department_code', 'components'],
    ['BED-GEN', 'General ward bed day', 'BED', 'OPD', ''],
    ['XR-CHEST', 'Chest X-ray', 'IMAGING', 'OPD', ''],
    ['PROC-SUTURE', 'Wound suturing', 'PROCEDURE', 'OPD', ''],
    ['THR-CS', 'Caesarean section package', 'PACKAGE', 'OPD', 'CONS-SPEC:3;LAB-FBC:2;BED-GEN:4'],
  ]) });
  await call('tariffManager', 'POST', `${T}/imports`, { companyId: C, kind: 'ITEM_COSTS', fileName: 'item-costs.csv', content: csv([
    ['item_code', 'name', 'unit', 'unit_cost', 'effective_from'],
    ['REAGENT-FBC', 'FBC reagent kit', 'test', '210.00', plus(-30)],
    ['MAL-RDT', 'Malaria RDT cassette', 'test', '95.00', plus(-30)],
    ['GLOVE', 'Examination gloves', 'pair', '20.00', plus(-30)],
    ['PARA-500', 'Paracetamol 500 mg', 'tablet', '1.50', plus(-30)],
    ['SUTURE-KIT', 'Suture kit', 'kit', '650.00', plus(-30)],
  ]) });
  // Staff cost rates: proposed by Tina, approved by a committee member; the radiographer rate still waits.
  const rates: [string, string, string][] = [['GP', 'Medical officer', '1800.00'], ['NURSE', 'Registered nurse', '480.00'], ['LAB_TECH', 'Laboratory technologist', '600.00'], ['RADIOGRAPHER', 'Radiographer', '900.00']];
  for (const [cadre, name, hourlyRate] of rates) {
    const r = await call('tariffManager', 'POST', `${T}/staff-rates`, { companyId: C, cadre, name, hourlyRate, effectiveFrom: today });
    if (r?.id && cadre !== 'RADIOGRAPHER') await call('committee1', 'POST', `${T}/staff-rates/${r.id}/approve`);
  }
  const services = ((await call('tariffManager', 'GET', `${T}/services?companyId=${C}`))?.services ?? []) as Json[];
  const S_ = (code: string) => services.find((x) => x.code === code)?.id;
  const payers = Object.fromEntries((((await call('arOfficer', 'GET', `/ar/payers?companyId=${C}`)) ?? []) as Json[]).map((p: Json) => [p.code, p.id]));
  const line = (id: string, b: Json) => call('tariffManager', 'POST', `${T}/changes/${id}/lines`, b);

  // TCR-000001: the opening tariff, approved by both committee members and published to CliniTrack today.
  const open = await call('tariffManager', 'POST', `${T}/changes`, { companyId: C, title: 'Opening tariff', reason: 'Go-live price list agreed by the Tariff Committee', effectiveFrom: today });
  if (open?.id) {
    await line(open.id, { serviceId: S_('CONS-GP'), proposedPrice: '1500', costs: [{ kind: 'STAFF', ref: 'GP', quantity: '15' }, { kind: 'STAFF', ref: 'NURSE', quantity: '5' }, { kind: 'ITEM', ref: 'GLOVE', quantity: '1' }] });
    await line(open.id, { serviceId: S_('CONS-GP'), payerId: payers.SHA, proposedPrice: '1200' });
    await line(open.id, { serviceId: S_('CONS-GP'), payerId: payers.SHA, schemeCode: 'SHA-INPATIENT', proposedPrice: '1100' });
    await line(open.id, { serviceId: S_('CONS-SPEC'), proposedPrice: '3500', costs: [{ kind: 'STAFF', ref: 'GP', quantity: '30' }] });
    await line(open.id, { serviceId: S_('LAB-FBC'), proposedPrice: '800', costs: [{ kind: 'ITEM', ref: 'REAGENT-FBC', quantity: '1' }, { kind: 'STAFF', ref: 'LAB_TECH', quantity: '15' }, { kind: 'ITEM', ref: 'GLOVE', quantity: '2' }] });
    await line(open.id, { serviceId: S_('LAB-MAL'), proposedPrice: '450', costs: [{ kind: 'ITEM', ref: 'MAL-RDT', quantity: '1' }, { kind: 'STAFF', ref: 'LAB_TECH', quantity: '10' }] });
    await line(open.id, { serviceId: S_('PH-PARA'), proposedPrice: '50', costs: [{ kind: 'ITEM', ref: 'PARA-500', quantity: '10' }] });
    await line(open.id, { serviceId: S_('BED-GEN'), proposedPrice: '4000', costs: [{ kind: 'STAFF', ref: 'NURSE', quantity: '240' }, { kind: 'OTHER', ref: 'LINEN', description: 'Linen and cleaning', quantity: '1', unitCost: '600' }] });
    await line(open.id, { serviceId: S_('MAT-NVD'), proposedPrice: '45000' });
    await line(open.id, { serviceId: S_('MAT-NVD'), payerId: payers.SHA, proposedPrice: '30000' });
    await call('tariffManager', 'POST', `${T}/changes/${open.id}/submit`);
    await call('committee1', 'POST', `${T}/changes/${open.id}/decide`, { decision: 'APPROVE' });
    await call('committee2', 'POST', `${T}/changes/${open.id}/decide`, { decision: 'APPROVE', note: 'Margins reviewed' });
  }
  // Departmental reviews: Outpatient done on time, Laboratory late and leading to TCR-000002, Pharmacy overdue.
  await call('tariffManager', 'POST', `${T}/reviews/schedules`, { companyId: C, departmentCode: 'OPD', name: 'Outpatient', frequency: 'ANNUAL', firstDue: plus(-10), ownerUserId: undefined });
  await call('tariffManager', 'POST', `${T}/reviews/schedules`, { companyId: C, departmentCode: 'LAB', name: 'Laboratory', frequency: 'QUARTERLY', firstDue: plus(-20) });
  await call('tariffManager', 'POST', `${T}/reviews/schedules`, { companyId: C, departmentCode: 'PHARM', name: 'Pharmacy', frequency: 'HALF_YEARLY', firstDue: plus(-3) });
  const rv = await call('tariffManager', 'GET', `${T}/reviews?companyId=${C}&year=${plus(-20).slice(0, 4)}`);
  const first = (dept: string) => rv?.schedules?.find((x: Json) => x.departmentCode === dept)?.reviews?.[0];
  const opd = first('OPD');
  if (opd) await call('tariffManager', 'POST', `${T}/reviews/${opd.id}/complete`, { outcome: 'NO_CHANGE', completedOn: plus(-12), notes: 'Prices in line with the market survey' });
  // TCR-000002: laboratory prices from next month, approved by one committee member so far.
  const lab = first('LAB');
  const next = await call('tariffManager', 'POST', `${T}/changes`, { companyId: C, title: 'Laboratory prices', reason: 'Reagent costs rose in the new supply contract', effectiveFrom: plus(30), reviewId: lab?.id });
  if (next?.id) {
    await line(next.id, { serviceId: S_('LAB-FBC'), proposedPrice: '900', costs: [{ kind: 'ITEM', ref: 'REAGENT-FBC', quantity: '1', unitCost: '260' }, { kind: 'STAFF', ref: 'LAB_TECH', quantity: '15' }, { kind: 'ITEM', ref: 'GLOVE', quantity: '2' }] });
    await call('tariffManager', 'POST', `${T}/changes/${next.id}/submit`);
    await call('committee1', 'POST', `${T}/changes/${next.id}/decide`, { decision: 'APPROVE' });
  }
  if (lab) await call('tariffManager', 'POST', `${T}/reviews/${lab.id}/complete`, { outcome: 'CHANGE_REQUESTED', notes: 'Reagent prices up 24%' });
  // TCR-000003: an X-ray price still in draft.
  const xr = await call('tariffManager', 'POST', `${T}/changes`, { companyId: C, title: 'Imaging prices', reason: 'X-ray has no approved price yet', effectiveFrom: plus(7) });
  if (xr?.id) await line(xr.id, { serviceId: S_('XR-CHEST'), proposedPrice: '2500', costs: [{ kind: 'STAFF', ref: 'GP', quantity: '5' }] });

  // Invoices from CliniTrack with service codes, quantities and unit prices: one on tariff, two off it, one unknown service.
  const billed = (num: string, payer: string | undefined, type: string, lines: [string, string, string, string][], scheme?: string) =>
    send('CLINITRACK', 'clinitrack.invoice.finalized', 'invoice', num, {
      invoice_number: num, currency: 'KES', invoice_date: today, debtor_type: type, debtor_ref: type === 'PATIENT' ? 'SELF' : 'MBR-REDACTED', payer_code: payer, patient_ref: type === 'PATIENT' ? 'PT-9T4R22' : undefined, encounter_ref: `ENC-${num.slice(-4)}`,
      ...(scheme ? { scheme_code: scheme } : {}),
      lines: lines.map(([code, key, qty, price], i) => ({ line_id: `${num}-L${i + 1}`, service_line: key, revenue_mapping_key: key, department_code: key === 'LAB' ? 'LAB' : key === 'PHARMACY' ? 'PHARM' : 'OPD', amount: (Number(qty) * Number(price)).toFixed(2), service_code: code, quantity: qty, unit_price: price })),
    });
  await billed(n('NBO-INV-25001'), 'SHA', 'SHA', [['CONS-GP', 'CONSULTATION', '1', '1200.00'], ['LAB-FBC', 'LAB', '1', '800.00']]);
  await billed(n('NBO-INV-25002'), 'SHA', 'SHA', [['CONS-GP', 'CONSULTATION', '1', '1300.00'], ['LAB-MAL', 'LAB', '1', '450.00']], 'SHA-INPATIENT');
  await billed(n('NBO-INV-25003'), undefined, 'PATIENT', [['CONS-GP', 'CONSULTATION', '1', '1400.00'], ['PH-PARA', 'PHARMACY', '2', '50.00'], ['ECG-12', 'CONSULTATION', '1', '1800.00']]);
  const ex = await call('tariffOfficer', 'GET', `${T}/exceptions?companyId=${C}`);
  const cov = await call('tariffManager', 'GET', `${T}/services?companyId=${C}`);
  const covered = (cov?.services ?? []).filter((x: Json) => x.active && x.priced).length;
  log(`chargemaster: ${(cov?.services ?? []).length} services, ${covered} with an approved price; 3 staff rates approved, 1 waiting; TCR-000001 published, TCR-000002 with the committee (1 of 2), TCR-000003 draft`);
  log(`billed price check: ${ex?.summary?.open ?? '?'} open exceptions (${ex?.summary?.above ?? '?'} above, ${ex?.summary?.below ?? '?'} below, ${ex?.summary?.noTariff ?? '?'} without a tariff)`);
}

// ─────────────────────────────────────────── data feeds (Increment 26) ───────────────────────────────────────────

async function feeds() {
  section('Data feeds: daily billing summaries, unbilled services, sign-off and dispatch times, time bars and stock-outs');
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
  const latest = yesterday > '2026-12-01' ? yesterday : '2026-12-01';
  // What each department rendered and billed, 26 to 30 November at Nairobi, and the services still unbilled each evening.
  const dept = (code: string, r: number, b: number, rv: number, bv: number) => ({ department_code: code, rendered_count: r, billed_count: b, rendered_value: rv.toFixed(2), billed_value: bv.toFixed(2) });
  const U: Record<string, Json> = {
    '1001': { department_code: 'LAB', description: 'Full blood count', service_code: 'LAB-FBC', encounter_ref: 'ENC-7101', rendered_at: '2026-11-26T10:15:00+03:00', value: '800.00' },
    '1002': { department_code: 'PHARM', description: 'Paracetamol 500 mg (10)', service_code: 'PH-PARA', encounter_ref: 'ENC-7102', rendered_at: '2026-11-26T16:40:00+03:00', value: '50.00' },
    '1003': { department_code: 'LAB', description: 'Malaria rapid test', service_code: 'LAB-MAL', encounter_ref: 'ENC-7140', rendered_at: '2026-11-27T09:05:00+03:00', value: '450.00' },
    '1004': { department_code: 'OPD', description: 'Wound suturing', service_code: 'PROC-SUTURE', encounter_ref: 'ENC-7188', rendered_at: '2026-11-28T21:30:00+03:00', value: '2500.00' },
    '1005': { department_code: 'PHARM', description: 'Paracetamol 500 mg (10)', service_code: 'PH-PARA', encounter_ref: 'ENC-7230', rendered_at: '2026-11-30T12:00:00+03:00', value: '50.00' },
    '1006': { department_code: 'LAB', description: 'Full blood count', service_code: 'LAB-FBC', encounter_ref: 'ENC-7301', rendered_at: `${latest}T15:20:00+03:00`, value: '800.00' },
  };
  const items = (refs: string[]) => refs.map((r) => ({ item_ref: n(`ORD-${r}`), ...U[r] }));
  const days: [string, Json[], string[]][] = [
    ['2026-11-26', [dept('OPD', 120, 120, 180000, 180000), dept('LAB', 210, 208, 126000, 124750), dept('PHARM', 180, 177, 54000, 53100)], ['1001', '1002']],
    ['2026-11-27', [dept('OPD', 115, 115, 172500, 172500), dept('LAB', 198, 196, 118800, 117600), dept('PHARM', 170, 168, 51000, 50400)], ['1002', '1003']],
    ['2026-11-28', [dept('OPD', 96, 95, 144000, 141500), dept('LAB', 180, 179, 108000, 107550), dept('PHARM', 150, 150, 45000, 45000)], ['1002', '1003', '1004']],
    ['2026-11-29', [dept('OPD', 60, 60, 90000, 90000), dept('LAB', 95, 95, 57000, 57000), dept('PHARM', 88, 88, 26400, 26400)], ['1003', '1004']],
    ['2026-11-30', [dept('OPD', 64, 64, 96000, 96000), dept('LAB', 102, 101, 61200, 60750), dept('PHARM', 91, 90, 27300, 27250)], ['1003', '1004', '1005']],
    [latest, [dept('OPD', 118, 118, 177000, 177000), dept('LAB', 205, 204, 123000, 122200), dept('PHARM', 175, 175, 52500, 52500)], ['1003', '1004', '1006']],
  ];
  for (const [date, departments, refs] of days) {
    await send('CLINITRACK', 'clinitrack.billing.daily_summary', 'billing_day', n(`NBO-${date}`), { business_date: date, currency: 'KES', departments, unbilled: items(refs) });
  }
  await send('CLINITRACK', 'clinitrack.billing.daily_summary', 'billing_day', n('KSM-2026-11-30'), { business_date: '2026-11-30', currency: 'KES', departments: [dept('OPD', 40, 40, 48000, 48000), dept('LAB', 25, 24, 15000, 14400)], unbilled: [] }, { facility: fac.ksm });
  // The suturing charge waits for theatre notes: billing records why.
  const rep = await call('arOfficer', 'GET', `/feeds/unbilled?companyId=${C}`);
  const sut = rep?.items?.find((i: Json) => i.itemRef === n('ORD-1004'));
  if (sut) await call('arOfficer', 'POST', `/feeds/unbilled/${sut.id}/note`, { rootCause: 'DOCUMENTATION_PENDING', note: 'Procedure note not signed by the duty doctor; ward clerk chasing, bill on signature' });

  // AAR invoices with clinical sign-off and finalisation times (KPI 1.3), and their claims with discharge and dispatch times (KPI 2.1).
  const timed = (num: string, date: string, signoff: string, finalized: string, lines: [string, string][]) =>
    send('CLINITRACK', 'clinitrack.invoice.finalized', 'invoice', num, {
      invoice_number: num, currency: 'KES', invoice_date: date, debtor_type: 'PRIVATE_INSURER', debtor_ref: 'MBR-REDACTED', payer_code: 'AAR', encounter_ref: `ENC-${num.slice(-4)}`,
      clinical_signoff_at: signoff, finalized_at: finalized,
      lines: lines.map(([svc, amt], i) => ({ line_id: `${num}-L${i + 1}`, service_line: svc, revenue_mapping_key: svc, department_code: svc === 'LAB' ? 'LAB' : 'OPD', amount: amt })),
    });
  const [i1, i2, i3] = [n('NBO-INV-26001'), n('NBO-INV-26002'), n('NBO-INV-26003')];
  await timed(i1, '2026-11-24', '2026-11-24T09:10:00+03:00', '2026-11-24T10:40:00+03:00', [['CONSULTATION', '3500.00'], ['LAB', '1250.00']]);
  await timed(i2, '2026-11-24', '2026-11-24T14:00:00+03:00', '2026-11-24T17:30:00+03:00', [['CONSULTATION', '6000.00'], ['LAB', '2400.00']]);
  await timed(i3, '2026-11-25', '2026-11-25T08:00:00+03:00', '2026-11-25T09:00:00+03:00', [['CONSULTATION', '2500.00']]);
  const claim = (c: string, inv: string, amounts: string[], discharge: string, dispatched: string) =>
    send('CLINITRACK', 'clinitrack.claim.submitted', 'claim', c, { claim_number: c, payer_code: 'AAR', invoice_number: inv, submitted_date: dispatched.slice(0, 10), discharge_at: discharge, dispatched_at: dispatched, lines: amounts.map((a, i) => ({ line_id: `${inv}-L${i + 1}`, amount: a })) });
  await claim(n('AAR-C-57001'), i1, ['3500.00', '1250.00'], '2026-11-24T12:00:00+03:00', '2026-11-25T09:00:00+03:00');
  await claim(n('AAR-C-57002'), i2, ['6000.00', '2400.00'], '2026-11-24T18:00:00+03:00', '2026-11-26T10:00:00+03:00');
  await claim(n('AAR-C-57003'), i3, ['2500.00'], '2026-11-25T11:00:00+03:00', '2026-11-25T23:00:00+03:00');
  // AAR pays its agreed consultation price, not ours: a price-mismatch rejection (KPI 6.3), decided in December.
  await send('CLINITRACK', 'clinitrack.claim.adjudicated', 'claim', n('AAR-C-57002'), { claim_number: n('AAR-C-57002'), adjudicated_date: '2026-12-01', payer_reference: 'AAR/ADJ/57002', lines: [{ line_id: `${i2}-L1`, approved_amount: '5000.00', rejected_amount: '1000.00', reason_code: 'AAR-P07', rejection_category: 'PRICE_MISMATCH' }, { line_id: `${i2}-L2`, approved_amount: '2400.00' }] });

  // Claims time bar: each payer's submission window, and an AAR invoice five days from its deadline.
  const payerList = ((await call('arOfficer', 'GET', `/ar/payers?companyId=${C}`)) ?? []) as Json[];
  const windows: Record<string, number> = { SHA: 90, AAR: 60, JUBILEE: 75, KPC: 90 };
  for (const p of payerList) {
    if (windows[p.code]) await call('controller', 'POST', '/ar/payers', { companyId: C, code: p.code, name: p.name, type: p.type, creditTermsDays: p.creditTermsDays, submissionWindowDays: windows[p.code] });
  }
  const near = new Date(Date.parse(today) - 55 * 86400000).toISOString().slice(0, 10);
  await invoice(n('NBO-INV-26010'), 'AAR', 'PRIVATE_INSURER', near, [['CONSULTATION', '4500.00', '450.00'], ['LAB', '3200.00']], 'PT-5K2W80');

  // SupplyTrack: essential items requested from the stores in November and how many met a stock-out (KPI 8.3).
  await send('SUPPLYTRACK', 'supplytrack.stock_out.monthly', 'stock_out_month', n('NBO-2026-11'), { period: '2026-11', requested_items: 420, stock_out_incidents: 4, items: [{ item_code: 'AMOX-500', item_name: 'Amoxicillin 500 mg capsules', incidents: 3, days_out: 4 }, { item_code: 'IV-NS-500', item_name: 'Normal saline 500 ml', incidents: 1, days_out: 1 }] });
  await send('SUPPLYTRACK', 'supplytrack.stock_out.monthly', 'stock_out_month', n('KSM-2026-11'), { period: '2026-11', requested_items: 120, stock_out_incidents: 2, items: [{ item_code: 'ORS', item_name: 'Oral rehydration salts', incidents: 2, days_out: 3 }] }, { facility: fac.ksm });

  const tb = await call('claimsOfficer', 'GET', `/feeds/time-bar?companyId=${C}`);
  const after = await call('arOfficer', 'GET', `/feeds/unbilled?companyId=${C}&from=2026-11-01&to=2026-11-30`);
  log(`November billing completeness ${after?.summary?.completeness ?? '?'}% (${after?.summary?.billed}/${after?.summary?.rendered}); ${after?.summary?.openItems ?? '?'} services still unbilled, ${after?.summary?.needingNote ?? '?'} needing a root cause`);
  log(`time bar: ${tb?.summary?.near ?? '?'} invoice(s) near the deadline, ${tb?.summary?.past ?? '?'} past it; 3 timed AAR invoices and claims; stock-outs for both facilities`);
}

// ─────────────────────────────────────────── banking adapters ───────────────────────────────────────────

async function banking() {
  section('Banking adapters: Equity Bank (stub) and M-PESA (Daraja) connections, a run ready to send, paybill payments');
  const banks = ((await call('controller', 'GET', `/cash/bank-accounts?companyId=${C}`)) ?? []) as Json[];
  const eq = banks.find((b: Json) => b.code === 'EQ-OPS');
  const mp = banks.find((b: Json) => b.code === 'MPESA-PB');
  if (!eq || !mp) return void problems.push(`[${step}] bank accounts EQ-OPS and MPESA-PB are missing`);
  await call('controller', 'POST', '/banking/connections', { companyId: C, bankAccountId: eq.id, provider: 'EQUITY_STUB', environment: 'SANDBOX' });
  const mpc = await call('controller', 'POST', '/banking/connections', {
    companyId: C, bankAccountId: mp.id, provider: 'MPESA_DARAJA', environment: 'SANDBOX', shortCode: '600981', initiatorName: 'fintrack_uat', c2bShortCode: '400200',
    secrets: { consumerKey: 'dev-key', consumerSecret: 'dev-secret', securityCredential: 'uat-sandbox-security-credential' },
  });

  // Two supplier invoices on a released run, not yet sent: the bank will pay one and refuse the other (closed account).
  const st = (type: string, entity: string, id: string, payload: Json) => send('SUPPLYTRACK', type, entity, id, payload);
  const sups: [string, string, string, string, number][] = [
    [n('S-CHK'), 'Crown Healthcare Kenya', `vault:${n('S-CHK')}`, n('CHK-27001'), 20000],
    [n('S-SPH'), 'Surgipharm Ltd', `vault:${n('S-SPH')}-CLOSED`, n('SPH-27002'), 10000],
  ];
  for (const [id, name, payee, inv, net] of sups) {
    await st('supplytrack.supplier.approved', 'supplier', id, { supplier_id: id, code: id, name, currency: 'KES', payment_terms_days: 30, withholding_rate: '0', payee_ref: payee });
    const po = `PO-${inv}`;
    await st('supplytrack.po.approved', 'purchase_order', po, { po_number: po, supplier_id: id, currency: 'KES', order_date: '2026-11-10', lines: [{ line_ref: '1', description: 'Theatre consumables', qty: '1', unit_price: String(net), tax_rate: '0.16', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }] });
    await st('supplytrack.grn.accepted', 'goods_receipt', `GRN-${po}`, { grn_number: `GRN-${po}`, po_number: po, received_date: '2026-11-12', lines: [{ po_line_ref: '1', qty_accepted: '1' }] });
    await st('supplytrack.invoice.received', 'supplier_invoice', `SI-${inv}`, { supplier_id: id, invoice_number: inv, po_number: po, match_type: 'THREE_WAY', invoice_date: '2026-11-14', currency: 'KES', subtotal: net.toFixed(2), tax_amount: (net * 0.16).toFixed(2), total: (net * 1.16).toFixed(2), lines: [{ po_line_ref: '1', description: 'Theatre consumables', qty: '1', unit_price: String(net), tax_amount: (net * 0.16).toFixed(2) }] });
  }
  const invs = ((await call('apOfficer', 'GET', `/ap/due?companyId=${C}&asOf=2026-12-31`)) ?? []) as Json[];
  const items = sups.map(([, , , inv]) => invs.find((x: Json) => x.invoiceNumber === inv)).filter(Boolean);
  if (items.length === 2) {
    const run = await call('apOfficer', 'POST', '/ap/payment-runs', { companyId: C, paymentDate: '2026-12-03', currency: 'KES', items: items.map((x: Json) => ({ invoiceId: x.id, amount: x.payable })) });
    await call('checker', 'POST', `/ap/payment-runs/${run.id}/approve`, {});
    await call('treasury', 'POST', `/ap/payment-runs/${run.id}/execute`, {});
    log(`payment run ${run.runNo} released and ready to send to Equity Bank (Crown Healthcare 23,200; Surgipharm 11,600)`);
  } else problems.push(`[${step}] expected the two Equity invoices to be due, found ${items.length}`);

  // M-PESA: only with the Daraja test double running (pnpm dev:daraja) and the API pointed at it.
  const fake = process.env.DEV_DARAJA_URL?.replace(/\/$/, '');
  if (!fake) return void log('M-PESA paybill payments skipped: set DEV_DARAJA_URL (and run the API with DARAJA_BASE_URL and PUBLIC_API_URL) to include them');
  await call('controller', 'POST', `/banking/connections/${mpc.id}/register-c2b`, {});
  const auth = Buffer.from('dev-key:dev-secret').toString('base64');
  const token = ((await (await fetch(`${fake}/oauth/v1/generate?grant_type=client_credentials`, { headers: { authorization: `Basic ${auth}` } })).json()) as Json).access_token;
  const pay = async (amount: number, msisdn: string, bill: string) => {
    const r = (await (await fetch(`${fake}/mpesa/c2b/v1/simulate`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ ShortCode: '400200', CommandID: 'CustomerPayBillOnline', Amount: amount, Msisdn: msisdn, BillRefNumber: bill }) })).json()) as Json;
    if (r.ResponseCode !== '0') problems.push(`[${step}] C2B simulate -> ${JSON.stringify(r).slice(0, 200)}`);
    return r.OriginatorCoversationID as string;
  };
  const a = await pay(2500, '254712345678', 'PT-4G7H21');
  const b = await pay(1800, '254722111333', 'PT-9Q2M55');
  const c = await pay(3200, '254733555777', 'PT-1Z8K04');
  // CliniTrack receipted the first in full and the third for less, each under its own receipt number with the M-PESA code
  // as the payment reference; the second has no receipt yet.
  const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
  await send('CLINITRACK', 'clinitrack.payment.received', 'receipt', n('RCPT-88101'), { receipt_number: n('RCPT-88101'), payment_reference: a, patient_ref: 'PT-4G7H21', method: 'MPESA', amount: '2500.00', currency: 'KES', received_date: today });
  await send('CLINITRACK', 'clinitrack.payment.received', 'receipt', n('RCPT-88102'), { receipt_number: n('RCPT-88102'), payment_reference: c, patient_ref: 'PT-1Z8K04', method: 'MPESA', amount: '3000.00', currency: 'KES', received_date: today });
  const col = await call('treasury', 'GET', `/banking/collections?companyId=${C}&from=${today}&to=${today}`);
  log(`M-PESA paybill: ${col?.summary?.payments ?? '?'} payments today (${b} has no receipt), ${col?.summary?.matched ?? '?'} receipted`);
}

// ─────────────────────────────────────────── main ───────────────────────────────────────────

// ─────────────────────────────────────────── finance intelligence ───────────────────────────────────────────

async function intelligence(ref: Awaited<ReturnType<typeof setUp>>) {
  section('Finance intelligence');
  if (!(await call('controller', 'GET', `/intelligence/runs?companyId=${C}`)).configured) {
    log('No analysis service is set up (INTELLIGENCE_URL), so there are no findings.');
    return;
  }
  const latest = async () => (await call('controller', 'GET', `/intelligence/runs?companyId=${C}`)).runs[0];
  /** The worker also analyses every company once a day by itself, so one may already be waiting or running. */
  const idle = async () => {
    for (let i = 0; i < 240; i++) {
      const run = await latest();
      if (!run || !['QUEUED', 'RUNNING'].includes(run.status)) return run;
      await sleep(500);
    }
    problems.push(`[${step}] an analysis did not finish within two minutes (is the worker running?)`);
  };
  await idle();
  // The same reclassification entered twice, five days apart, for the analysis to find.
  for (const journalDate of ['2026-11-12', '2026-11-17']) {
    const made = await call('maker', 'POST', '/journals', { companyId: C, journalDate, description: 'Ward income posted to other services, moved', lines: [{ accountId: ref.accounts['4090'], currency: 'KES', debit: '45000', credit: '0' }, { accountId: ref.accounts['4060'], currency: 'KES', debit: '0', credit: '45000' }] });
    for (const [who, action] of [['maker', 'validate'], ['checker', 'approve'], ['checker', 'post']]) await call(who, 'POST', `/journals/${made.journal?.id}/${action}`, {});
  }
  await call('checker', 'PUT', '/intelligence/officers', { companyId: C, domain: 'AP', userId: ref.users.apOfficer.id });
  await call('controller', 'POST', '/intelligence/runs', { companyId: C, asOf: '2026-11-30' });
  const run = await idle();
  if (run?.status !== 'SUCCEEDED') problems.push(`[${step}] analysis ${run?.runNo} ended as ${run?.status}: ${run?.error ?? JSON.stringify(run?.parts).slice(0, 300)}`);
  else log(`Analysis ${run.runNo}: ${run.raised} findings.`);
}

async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('The UAT company is for UAT and development environments, never production.');
  const health = await fetch(API.replace(/\/api\/v1$/, '') + '/health/ready').catch(() => null);
  if (!health?.ok) throw new Error(`The API is not reachable at ${API} (start the API and the worker first).`);
  const started = Date.now();
  const ref = await setUp();
  const A = ref.accounts;
  await ledger(A);
  await payables();
  await receivables(ref.payers);
  await payroll();
  await doctors(ref.payers);
  await budgets(A, ref.payers);
  await cash(A, ref.facilities.nbo.id);
  await kpis(ref.payers, ref.users);
  await privacy();
  await fx(A);
  await access();
  await financeOperationsKpis();
  await creditControl(ref.payers);
  await apAdvances(ref);
  await fixedAssets(ref);
  await monthEnd();
  await treasury(ref);
  await governance(ref, A);
  await tariff();
  await feeds();
  await banking();
  await intelligence(ref);
  console.log(`\nUAT company ${companyCode} built in ${Math.round((Date.now() - started) / 1000)} s.`);
  if (problems.length) {
    console.error(`\n${problems.length} step(s) did not go as planned:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
