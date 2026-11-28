import request from 'supertest';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, invoiceEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';

describe('Receivables & claims (CliniTrack -> AR -> remittance -> collections)', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
  });
  afterAll(async () => ctx.app.close());

  // ── helpers ──
  function envelope(eventType: string, entityType: string, entityId: string, payload: Record<string, unknown>, version = 1) {
    return {
      source_system: 'CLINITRACK',
      event_type: eventType,
      source_entity_type: entityType,
      source_entity_id: entityId,
      event_id: randomUUID(),
      source_version: version,
      occurred_at: new Date().toISOString(),
      facility_id: ctx.ref.facilities.nbo.externalId,
      correlation_id: `corr-${entityId}`,
      payload: { company_code: ctx.ref.company.code, ...payload },
    };
  }
  async function deliver(env: Record<string, unknown>) {
    const s = signedEvent(env);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    const status = await inbox.process(r.body.id);
    const ev = await ctx.prisma.inboxEvent.findUniqueOrThrow({ where: { id: r.body.id } });
    return { status, error: ev.lastError };
  }
  async function invoice(opts: Parameters<typeof invoiceEvent>[1] = {}) {
    const env = invoiceEvent(ctx.ref, { date: '2026-11-02', ...opts });
    const res = await deliver(env);
    expect(res).toMatchObject({ status: 'PROCESSED' });
    const inv = await ctx.prisma.arInvoice.findFirstOrThrow({ where: { companyId: ctx.ref.company.id, sourceEntityId: env.source_entity_id, status: { not: 'REVERSED' } }, include: { items: { include: { line: true } }, lines: true } });
    return { env, inv, number: env.payload.invoice_number as string };
  }
  const item = (inv: { items: { party: string; line: { lineNo: number }; id: string }[] }, party: 'PAYER' | 'PATIENT', lineNo: number) => inv.items.find((i) => i.party === party && i.line.lineNo === lineNo)!;
  async function submitClaim(number: string, claimNo: string, lines: { line: string; amount: string }[], version = 1, payer = 'SHA') {
    return deliver(envelope('clinitrack.claim.submitted', 'claim', claimNo, { claim_number: claimNo, payer_code: payer, invoice_number: number, submitted_date: '2026-11-03', lines: lines.map((l) => ({ line_id: l.line, amount: l.amount })) }, version));
  }
  async function adjudicate(claimNo: string, lines: { line: string; approved: string; rejected?: string; reason?: string }[], version = 2) {
    return deliver(envelope('clinitrack.claim.adjudicated', 'claim', claimNo, { claim_number: claimNo, adjudicated_date: '2026-11-10', payer_reference: `SHA-ADJ-${claimNo}`, lines: lines.map((l) => ({ line_id: l.line, approved_amount: l.approved, rejected_amount: l.rejected ?? '0', reason_code: l.reason })) }, version));
  }
  function remit(lines: { invoiceNumber: string; sourceLineId?: string; claimNumber?: string; amount: string }[], amount: string, payer = 'SHA', opts: Record<string, unknown> = {}) {
    return http
      .post('/api/v1/ar/remittances')
      .set(auth(ctx.ref.users.arOfficer))
      .send({ companyId: ctx.ref.company.id, payerId: ctx.ref.payers[payer], reference: `EFT-${randomUUID().slice(0, 8)}`, receivedDate: '2026-11-20', currency: 'KES', amount, lines, ...opts });
  }
  async function gl(code: string) {
    const lines = await ctx.prisma.journalLine.findMany({ where: { accountId: ctx.ref.accounts[code], journal: { status: { in: ['POSTED', 'REVERSED'] } } } });
    return lines.reduce((a, l) => a.plus(d(l.debit.toString())).minus(d(l.credit.toString())), d(0));
  }
  const itemRow = (id: string) => ctx.prisma.arItem.findUniqueOrThrow({ where: { id } });
  async function expectReconciled() {
    const r = await http.get(`/api/v1/ar/reconciliation?companyId=${ctx.ref.company.id}`).set(auth(ctx.ref.users.auditor)).expect(200);
    for (const row of r.body) expect({ code: row.code, difference: row.difference }).toEqual({ code: row.code, difference: '0.0000' });
    return r.body;
  }

  // ── recognition ──
  it('splits each invoice line into payer and patient items, recognising revenue once (no double counting)', async () => {
    const ar1100 = await gl('1100');
    const ar1130 = await gl('1130');
    const { inv } = await invoice({ amounts: ['1000.00', '2000.00'], patientShares: ['200.00', '0'] });
    expect(inv.items.map((i) => `${i.line.lineNo}:${i.party}:${i.amount}`).sort()).toEqual(['1:PATIENT:200', '1:PAYER:800', '2:PAYER:2000']);
    expect(d(inv.total.toString()).toFixed(2)).toBe('3000.00');
    expect((await gl('1100')).minus(ar1100).toFixed(2)).toBe('2800.00');
    expect((await gl('1130')).minus(ar1130).toFixed(2)).toBe('200.00');
    // SHA credit terms (90 days) drive the payer due date; the patient share is due at once.
    expect(item(inv, 'PAYER', 1) && (await itemRow(item(inv, 'PAYER', 1).id)).dueDate.toISOString().slice(0, 10)).toBe('2027-01-31');
    await expectReconciled();
  });

  it('rejects inconsistent splits and unknown payers', async () => {
    const bad = invoiceEvent(ctx.ref, { amounts: ['100.00'], patientShares: ['150.00'] });
    expect((await deliver(bad)).status).toBe('DEAD_LETTER');
    const noPayer = invoiceEvent(ctx.ref, { payerCode: 'NOT-A-PAYER' });
    expect((await deliver(noPayer)).status).toBe('FAILED');
    const wrongType = invoiceEvent(ctx.ref, { debtorType: 'CORPORATE', payerCode: 'SHA' });
    expect((await deliver(wrongType)).status).toBe('DEAD_LETTER');
  });

  it('supersedes an untouched invoice version, but refuses once a claim exists', async () => {
    const { env, number } = await invoice({ amounts: ['500.00'] });
    const v2 = invoiceEvent(ctx.ref, { invoice: env.source_entity_id, version: 2, amounts: ['450.00'], date: '2026-11-02' });
    expect((await deliver(v2)).status).toBe('PROCESSED');
    const versions = await ctx.prisma.arInvoice.findMany({ where: { sourceEntityId: env.source_entity_id }, orderBy: { sourceVersion: 'asc' } });
    expect(versions.map((v) => `${v.sourceVersion}:${v.status}:${v.total}`)).toEqual(['1:REVERSED:500', '2:POSTED:450']);

    expect((await submitClaim(number, `CLM-${randomUUID().slice(0, 6)}`, [{ line: `${number}-L1`, amount: '450.00' }])).status).toBe('PROCESSED');
    const v3 = invoiceEvent(ctx.ref, { invoice: env.source_entity_id, version: 3, amounts: ['400.00'], date: '2026-11-02' });
    const res = await deliver(v3);
    expect(res.status).toBe('DEAD_LETTER');
    expect(res.error).toContain('credit note');
    await expectReconciled();
  });

  // ── claims ──
  it('tracks claim status separately from settlement, and blocks double claiming', async () => {
    const { inv, number } = await invoice({ amounts: ['3000.00', '1000.00'] });
    const claimNo = `CLM-${randomUUID().slice(0, 6)}`;
    const journalsBefore = await ctx.prisma.journal.count({ where: { companyId: ctx.ref.company.id } });
    expect((await submitClaim(number, claimNo, [{ line: `${number}-L1`, amount: '3000.00' }, { line: `${number}-L2`, amount: '1000.00' }])).status).toBe('PROCESSED');
    expect((await submitClaim(number, `CLM-${randomUUID().slice(0, 6)}`, [{ line: `${number}-L1`, amount: '3000.00' }])).error).toContain('double claiming');

    expect((await adjudicate(claimNo, [{ line: `${number}-L1`, approved: '2500.00', rejected: '500.00', reason: 'TARIFF' }, { line: `${number}-L2`, approved: '1000.00' }])).status).toBe('PROCESSED');
    expect(await ctx.prisma.journal.count({ where: { companyId: ctx.ref.company.id } })).toBe(journalsBefore); // claims never post

    const claim = await ctx.prisma.claim.findFirstOrThrow({ where: { claimNumber: claimNo } });
    const view = await http.get(`/api/v1/ar/claims/${claim.id}`).set(auth(ctx.ref.users.claimsOfficer)).expect(200);
    expect(view.body).toMatchObject({ status: 'PARTIALLY_APPROVED', approvedAmount: '3500', rejectedAmount: '500', settlementStatus: 'UNSETTLED', open: '4000.0000' });

    // Approved amount is paid: the claim is still PARTIALLY_APPROVED, settlement becomes PARTIALLY_SETTLED.
    const r = await remit([{ invoiceNumber: number, claimNumber: claimNo, amount: '3500.00' }], '3500.00').expect(201);
    expect(r.body.status).toBe('ALLOCATED');
    const after = await http.get(`/api/v1/ar/claims/${claim.id}`).set(auth(ctx.ref.users.claimsOfficer)).expect(200);
    expect(after.body).toMatchObject({ status: 'PARTIALLY_APPROVED', settlementStatus: 'PARTIALLY_SETTLED', settled: '3500.0000', open: '500.0000' });

    // The rejected 500 can move to the patient, but not more than was rejected.
    const payerItem = item(inv, 'PAYER', 1);
    await http.post(`/api/v1/ar/items/${payerItem.id}/transfer-to-patient`).set(auth(ctx.ref.users.claimsOfficer)).send({ amount: '600.00', reason: 'Tariff excess', patientRef: 'PT-REF-0042' }).expect(409);
    await http.post(`/api/v1/ar/items/${payerItem.id}/transfer-to-patient`).set(auth(ctx.ref.users.arOfficer)).send({ amount: '500.00', reason: 'Tariff excess', patientRef: 'PT-REF-0042' }).expect(403);
    const t = await http.post(`/api/v1/ar/items/${payerItem.id}/transfer-to-patient`).set(auth(ctx.ref.users.claimsOfficer)).send({ amount: '500.00', reason: 'Tariff excess', patientRef: 'PT-REF-0042' }).expect(201);
    expect(t.body).toMatchObject({ party: 'PATIENT', patientRef: 'PT-REF-0042', amount: '500', transferredFromId: payerItem.id });
    expect((await itemRow(payerItem.id)).status).toBe('SETTLED');
    const settled = await http.get(`/api/v1/ar/claims/${claim.id}`).set(auth(ctx.ref.users.claimsOfficer)).expect(200);
    expect(settled.body.settlementStatus).toBe('SETTLED');
    await expectReconciled();
  });

  it('resubmits a queried claim and re-adjudicates', async () => {
    const { number } = await invoice({ amounts: ['800.00'] });
    const claimNo = `CLM-${randomUUID().slice(0, 6)}`;
    await submitClaim(number, claimNo, [{ line: `${number}-L1`, amount: '800.00' }]);
    expect((await deliver(envelope('clinitrack.claim.status_changed', 'claim', claimNo, { claim_number: claimNo, status: 'QUERIED', note: 'Attach discharge summary' }, 2))).status).toBe('PROCESSED');
    expect((await submitClaim(number, claimNo, [{ line: `${number}-L1`, amount: '800.00' }], 3)).status).toBe('PROCESSED');
    expect((await ctx.prisma.claim.findFirstOrThrow({ where: { claimNumber: claimNo } })).status).toBe('RESUBMITTED');
    expect((await adjudicate(claimNo, [{ line: `${number}-L1`, approved: '0', rejected: '800.00', reason: 'NOT_COVERED' }], 4)).status).toBe('PROCESSED');
    expect((await ctx.prisma.claim.findFirstOrThrow({ where: { claimNumber: claimNo } })).status).toBe('REJECTED');
    // An adjudication may not approve more than was claimed.
    const { number: n2 } = await invoice({ amounts: ['100.00'] });
    const c2 = `CLM-${randomUUID().slice(0, 6)}`;
    await submitClaim(n2, c2, [{ line: `${n2}-L1`, amount: '100.00' }]);
    expect((await adjudicate(c2, [{ line: `${n2}-L1`, approved: '120.00' }])).status).toBe('DEAD_LETTER');
  });

  // ── remittances ──
  it('matches one remittance to many invoices at line level, keeping unmatched cash unapplied', async () => {
    const a = await invoice({ amounts: ['1000.00', '500.00'] });
    const b = await invoice({ amounts: ['300.00'] });
    const unapplied = await gl('2400');
    const bank = await gl('1000');
    const r = await remit(
      [
        { invoiceNumber: a.number, sourceLineId: `${a.number}-L2`, amount: '500.00' },
        { invoiceNumber: a.number, amount: '600.00' }, // invoice-level: FIFO onto line 1
        { invoiceNumber: b.number, amount: '350.00' }, // 50 more than open
        { invoiceNumber: 'INV-UNKNOWN', amount: '25.00' },
      ],
      '1500.00',
    ).expect(201);
    expect(r.body).toMatchObject({ status: 'PARTIALLY_ALLOCATED', amountAllocated: '1400' });
    expect(r.body.allocations.map((x: { amount: string; item: { line: { sourceLineId: string } } }) => `${x.item.line.sourceLineId}:${x.amount}`).sort()).toEqual(
      [`${a.number}-L1:600`, `${a.number}-L2:500`, `${b.number}-L1:300`].sort(),
    );
    expect(r.body.lines[2].matchNote).toContain('OVERPAYMENT');
    expect(r.body.lines[3].matchNote).toContain('NO_MATCH');
    expect((await gl('1000')).minus(bank).toFixed(2)).toBe('1500.00');
    expect((await gl('2400')).minus(unapplied).toFixed(2)).toBe('-100.00'); // 100 still unapplied (liability)
    expect((await itemRow(item(a.inv, 'PAYER', 1).id)).status).toBe('PARTIALLY_SETTLED');
    expect((await itemRow(item(a.inv, 'PAYER', 2).id)).status).toBe('SETTLED');

    // Second remittance pays the rest of line 1: many remittances -> one item.
    const r2 = await remit([{ invoiceNumber: a.number, sourceLineId: `${a.number}-L1`, amount: '400.00' }], '400.00').expect(201);
    expect(r2.body.status).toBe('ALLOCATED');
    expect((await itemRow(item(a.inv, 'PAYER', 1).id)).status).toBe('SETTLED');

    // Re-running auto-match does nothing more (idempotent).
    const again = await http.post(`/api/v1/ar/remittances/${r.body.id}/auto-match`).set(auth(ctx.ref.users.arOfficer)).expect(200);
    expect(again.body.amountAllocated).toBe('1400');
    await expectReconciled();
  });

  it('prevents over-allocation, including concurrent allocations of the same item', async () => {
    const { inv } = await invoice({ amounts: ['1000.00'] });
    const target = item(inv, 'PAYER', 1).id;
    const r1 = await remit([], '1000.00', 'SHA', { autoMatch: false }).expect(201);
    const r2 = await remit([], '1000.00', 'SHA', { autoMatch: false }).expect(201);
    await http.post(`/api/v1/ar/remittances/${r1.body.id}/allocations`).set(auth(ctx.ref.users.arOfficer)).send({ allocations: [{ itemId: target, amount: '1200.00' }] }).expect(409);

    const results = await Promise.all(
      [r1, r2].map((r) => http.post(`/api/v1/ar/remittances/${r.body.id}/allocations`).set(auth(ctx.ref.users.arOfficer)).send({ allocations: [{ itemId: target, amount: '1000.00' }] })),
    );
    expect(results.map((x) => x.status).sort()).toEqual([201, 409]);
    const it = await itemRow(target);
    expect(d(it.amountSettled.toString()).toFixed(2)).toBe('1000.00');

    // Wrong debtor: an AAR remittance cannot settle an SHA item.
    const { inv: other } = await invoice({ amounts: ['100.00'] });
    const aar = await remit([], '100.00', 'AAR', { autoMatch: false }).expect(201);
    await http.post(`/api/v1/ar/remittances/${aar.body.id}/allocations`).set(auth(ctx.ref.users.arOfficer)).send({ allocations: [{ itemId: item(other, 'PAYER', 1).id, amount: '100.00' }] }).expect(422);
    await expectReconciled();
  });

  it('rejects a duplicate remittance reference and advice exceeding cash', async () => {
    const ref = `EFT-${randomUUID().slice(0, 8)}`;
    const body = { companyId: ctx.ref.company.id, payerId: ctx.ref.payers.SHA, reference: ref, receivedDate: '2026-11-20', currency: 'KES', amount: '100.00', lines: [] };
    await http.post('/api/v1/ar/remittances').set(auth(ctx.ref.users.arOfficer)).send(body).expect(201);
    await http.post('/api/v1/ar/remittances').set(auth(ctx.ref.users.arOfficer)).send(body).expect(409);
    await http.post('/api/v1/ar/remittances').set(auth(ctx.ref.users.arOfficer)).send({ ...body, reference: `${ref}-2`, lines: [{ invoiceNumber: 'X', amount: '150.00' }] }).expect(422);
  });

  it('reverses a wrong allocation (approver only), reopening the item', async () => {
    const { inv, number } = await invoice({ amounts: ['700.00'] });
    const r = await remit([{ invoiceNumber: number, amount: '700.00' }], '700.00').expect(201);
    const alloc = r.body.allocations[0];
    await http.post(`/api/v1/ar/allocations/${alloc.id}/reverse`).set(auth(ctx.ref.users.arOfficer)).send({ reason: 'Wrong invoice' }).expect(403);
    await http.post(`/api/v1/ar/allocations/${alloc.id}/reverse`).set(auth(ctx.ref.users.controller)).send({ reason: 'Wrong invoice' }).expect(200);
    await http.post(`/api/v1/ar/allocations/${alloc.id}/reverse`).set(auth(ctx.ref.users.controller)).send({ reason: 'Wrong invoice' }).expect(409);
    expect((await itemRow(item(inv, 'PAYER', 1).id)).status).toBe('POSTED');
    const rem = await ctx.prisma.remittance.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(rem.status).toBe('UNALLOCATED');
    await expectReconciled();
  });

  // ── patient payments, credit notes ──
  it('applies a cashier payment to the patient share first and keeps the excess as a deposit', async () => {
    const patientRef = `PT-${randomUUID().slice(0, 6)}`;
    const { inv, number } = await invoice({ amounts: ['1000.00', '400.00'], patientShares: ['250.00', '100.00'], patientRef });
    const cash = await gl('1010');
    const receipt = `RCPT-${randomUUID().slice(0, 6)}`;
    const res = await deliver(envelope('clinitrack.payment.received', 'receipt', receipt, { receipt_number: receipt, patient_ref: patientRef, invoice_number: number, method: 'CASH', amount: '500.00', currency: 'KES', received_date: '2026-11-02' }));
    expect(res.status).toBe('PROCESSED');
    expect((await gl('1010')).minus(cash).toFixed(2)).toBe('500.00');
    expect((await itemRow(item(inv, 'PATIENT', 1).id)).status).toBe('SETTLED');
    expect((await itemRow(item(inv, 'PATIENT', 2).id)).status).toBe('SETTLED');
    expect((await itemRow(item(inv, 'PAYER', 1).id)).status).toBe('POSTED'); // patient cash never settles the payer share
    const rem = await ctx.prisma.remittance.findFirstOrThrow({ where: { reference: receipt } });
    expect(d(rem.amount.toString()).minus(d(rem.amountAllocated.toString())).toFixed(2)).toBe('150.00');
    await expectReconciled();
  });

  it('posts credit notes against open items and refuses to credit more than is open', async () => {
    const { inv, number } = await invoice({ amounts: ['1000.00'], patientShares: ['100.00'] });
    const rev = await gl('4000');
    const credit = `CN-${randomUUID().slice(0, 6)}`;
    const res = await deliver(envelope('clinitrack.invoice.credited', 'credit_note', credit, { credit_number: credit, invoice_number: number, credit_date: '2026-11-05', reason: 'Duplicate consultation', lines: [{ line_id: `${number}-L1`, payer_amount: '300.00', patient_amount: '100.00' }] }));
    expect(res.status).toBe('PROCESSED');
    expect((await gl('4000')).minus(rev).toFixed(2)).toBe('400.00'); // revenue debited
    expect(d((await itemRow(item(inv, 'PAYER', 1).id)).amountCredited.toString()).toFixed(2)).toBe('300.00');
    expect((await itemRow(item(inv, 'PATIENT', 1).id)).status).toBe('SETTLED');

    const tooMuch = `CN-${randomUUID().slice(0, 6)}`;
    const bad = await deliver(envelope('clinitrack.invoice.credited', 'credit_note', tooMuch, { credit_number: tooMuch, invoice_number: number, credit_date: '2026-11-05', reason: 'x', lines: [{ line_id: `${number}-L1`, payer_amount: '700.00' }] }));
    expect(bad.status).toBe('DEAD_LETTER');
    expect(bad.error).toContain('exceeds the open balance');
    await expectReconciled();
  });

  // ── disputes, write-offs, provisions, promises ──
  it('blocks write-off while disputed; write-off needs a different approver and posts against the allowance', async () => {
    const { inv } = await invoice({ amounts: ['900.00'], debtorType: 'CORPORATE' });
    const target = item(inv, 'PAYER', 1);
    const dsp = await http.post(`/api/v1/ar/invoices/${inv.id}/disputes`).set(auth(ctx.ref.users.debtManager)).send({ party: 'PAYER', reason: 'Member not eligible on date', amount: '900.00' }).expect(201);
    await http.post('/api/v1/ar/write-offs').set(auth(ctx.ref.users.debtManager)).send({ itemId: target.id, amount: '900.00', reason: 'Uncollectable' }).expect(409);
    await http.post(`/api/v1/ar/disputes/${dsp.body.id}/resolve`).set(auth(ctx.ref.users.debtManager)).send({ resolution: 'Payer confirmed not liable' }).expect(200);

    const w = await http.post('/api/v1/ar/write-offs').set(auth(ctx.ref.users.debtManager)).send({ itemId: target.id, amount: '900.00', reason: 'Scheme refused, uncollectable' }).expect(201);
    await http.post('/api/v1/ar/write-offs').set(auth(ctx.ref.users.debtManager)).send({ itemId: target.id, amount: '1.00', reason: 'second request' }).expect(409);
    await http.post(`/api/v1/ar/write-offs/${w.body.id}/decide`).set(auth(ctx.ref.users.debtManager)).send({ approve: true, note: 'ok' }).expect(403);
    const allowance = await gl('1190');
    const done = await http.post(`/api/v1/ar/write-offs/${w.body.id}/decide`).set(auth(ctx.ref.users.controller)).send({ approve: true, note: 'Approved per policy' }).expect(200);
    expect(done.body.status).toBe('POSTED');
    expect((await gl('1190')).minus(allowance).toFixed(2)).toBe('900.00');
    expect((await itemRow(target.id)).status).toBe('SETTLED');
    await expectReconciled();
  });

  it('runs the provision matrix with maker-checker and posts only the movement', async () => {
    const run = await http.post('/api/v1/ar/provisions/runs').set(auth(ctx.ref.users.debtManager)).send({ companyId: ctx.ref.company.id, asOf: '2026-11-30' }).expect(201);
    expect(d(run.body.required).gt(0)).toBe(true);
    await http.post(`/api/v1/ar/provisions/runs/${run.body.id}/approve`).set(auth(ctx.ref.users.debtManager)).expect(403);
    const posted = await http.post(`/api/v1/ar/provisions/runs/${run.body.id}/approve`).set(auth(ctx.ref.users.checker)).expect(200);
    expect(posted.body.status).toBe('POSTED');
    const allowance = (await gl('1190')).neg();
    expect(allowance.toFixed(4)).toBe(d(run.body.required).toFixed(4));

    // Nothing changed: the second run's movement is zero and posts no journal.
    const run2 = await http.post('/api/v1/ar/provisions/runs').set(auth(ctx.ref.users.debtManager)).send({ companyId: ctx.ref.company.id, asOf: '2026-11-30' }).expect(201);
    expect(run2.body.delta).toBe('0');
    const p2 = await http.post(`/api/v1/ar/provisions/runs/${run2.body.id}/approve`).set(auth(ctx.ref.users.checker)).expect(200);
    expect(p2.body.journalId).toBeNull();
    // Patient balances 90+ days overdue are provided at a much higher rate than SHA ones.
    const rates = await http.get(`/api/v1/ar/provisions/rates?companyId=${ctx.ref.company.id}`).set(auth(ctx.ref.users.auditor)).expect(200);
    const sha = rates.body.find((r: { debtorType: string }) => r.debtorType === 'SHA');
    const pt = rates.body.find((r: { debtorType: string }) => r.debtorType === 'PATIENT');
    expect(d(pt.d91_180).gt(d(sha.d91_180))).toBe(true);
  });

  it('marks a promise kept when cash arrives, broken when the date passes', async () => {
    const { number } = await invoice({ amounts: ['2000.00'], debtorType: 'PRIVATE_INSURER' });
    const kept = await http.post('/api/v1/ar/promises').set(auth(ctx.ref.users.debtManager)).send({ companyId: ctx.ref.company.id, party: 'PAYER', payerId: ctx.ref.payers.AAR, amount: '1500.00', promisedDate: '2026-12-15' }).expect(201);
    await http.post('/api/v1/ar/promises').set(auth(ctx.ref.users.debtManager)).send({ companyId: ctx.ref.company.id, party: 'PAYER', payerId: ctx.ref.payers.AAR, amount: '999999.00', promisedDate: '2026-12-15' }).expect(422);
    await remit([{ invoiceNumber: number, amount: '1500.00' }], '1500.00', 'AAR').expect(201);
    const list = await http.get(`/api/v1/ar/promises?companyId=${ctx.ref.company.id}&asOf=2026-11-28`).set(auth(ctx.ref.users.debtManager)).expect(200);
    expect(list.body.find((p: { id: string }) => p.id === kept.body.id)).toMatchObject({ status: 'KEPT', collected: '1500' });

    const broken = await http.post('/api/v1/ar/promises').set(auth(ctx.ref.users.debtManager)).send({ companyId: ctx.ref.company.id, party: 'PAYER', payerId: ctx.ref.payers.AAR, amount: '100.00', promisedDate: '2026-12-01' }).expect(201);
    const later = await http.get(`/api/v1/ar/promises?companyId=${ctx.ref.company.id}&asOf=2026-12-05`).set(auth(ctx.ref.users.debtManager)).expect(200);
    expect(later.body.find((p: { id: string }) => p.id === broken.body.id).status).toBe('BROKEN');

    await http.post('/api/v1/ar/collections/activities').set(auth(ctx.ref.users.debtManager)).send({ companyId: ctx.ref.company.id, party: 'PAYER', payerId: ctx.ref.payers.AAR, type: 'CALL', note: 'Spoke to claims desk', nextActionDate: '2026-12-08' }).expect(201);
    const wl = await http.get(`/api/v1/ar/collections/worklist?companyId=${ctx.ref.company.id}&asOf=2027-03-01`).set(auth(ctx.ref.users.debtManager)).expect(200);
    const aar = wl.body.find((r: { payer: { code: string } | null }) => r.payer?.code === 'AAR');
    expect(aar).toMatchObject({ overdue: '500.0000', lastActivity: expect.objectContaining({ type: 'CALL' }) });
  });

  it('ages debtors, produces statements and keeps the sub-ledger reconciled to the GL', async () => {
    const ageing = await http.get(`/api/v1/ar/ageing?companyId=${ctx.ref.company.id}&asOf=2027-06-30`).set(auth(ctx.ref.users.auditor)).expect(200);
    const sha = ageing.body.find((r: { payer: { code: string } | null }) => r.payer?.code === 'SHA');
    expect(d(sha.total).gt(0)).toBe(true);
    expect(d(sha.d91_180).plus(d(sha.d61_90)).gt(0)).toBe(true);

    const st = await http.get(`/api/v1/ar/statement?companyId=${ctx.ref.company.id}&payerId=${ctx.ref.payers.SHA}`).set(auth(ctx.ref.users.auditor)).expect(200);
    const shaOpen = sha.total;
    expect(st.body.closingBalance).toBe(shaOpen);
    expect(st.body.lines.some((l: { type: string }) => l.type === 'RECEIPT')).toBe(true);

    const summary = await http.get(`/api/v1/ar/summary?companyId=${ctx.ref.company.id}`).set(auth(ctx.ref.users.auditor)).expect(200);
    expect(summary.body.claims.length).toBeGreaterThan(0);
    await http.get(`/api/v1/ar/summary?companyId=${ctx.ref.company.id}`).set(auth(ctx.ref.users.apOfficer)).expect(403);
    const recon = await expectReconciled();
    expect(recon.map((r: { code: string }) => r.code)).toEqual(expect.arrayContaining(['1100', '1110', '1120', '1130', '2400']));
  });
});
