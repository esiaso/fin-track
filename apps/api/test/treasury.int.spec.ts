import request from 'supertest';
import { randomUUID } from 'crypto';
import { d, fopPeriodFromKey } from '@fintrack/shared';
import { createTestApp, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';
import { FopMetricsService } from '../src/fop/fop-metrics.service';
import { PacksService } from '../src/reports/packs.service';
import { SnapshotsService } from '../src/treasury/snapshots.service';

/**
 * Treasury and cash (Increment 23): the maintained rules table (maker-checker, dated versions), two signatories above
 * the release threshold (C3), frozen forecast snapshots and forecast accuracy (KPI 4.1), petty cash, cashier drawer
 * and till balancing from CliniTrack sessions, the weekly payment-priority list and the payables meeting pack.
 */
describe('Treasury and cash', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const today = new Date().toISOString().slice(0, 10);
  const K = `T${randomUUID().slice(0, 4).toUpperCase()}`;
  const API = '/api/v1/treasury';
  let both: { id: string; roles: { role: string; companyId: string; facilityId: null }[] };

  function envelope(system: 'CLINITRACK' | 'SUPPLYTRACK', eventType: string, entityType: string, entityId: string, payload: Record<string, unknown>, version = 1) {
    return {
      source_system: system, event_type: eventType, source_entity_type: entityType, source_entity_id: entityId, event_id: randomUUID(), source_version: version,
      occurred_at: new Date().toISOString(), facility_id: ctx.ref.facilities.nbo.externalId, correlation_id: `corr-${entityId}`,
      payload: { company_code: ctx.ref.company.code, ...payload },
    };
  }
  async function deliver(env: Record<string, unknown>, secret?: string, expected = 'PROCESSED') {
    const s = signedEvent(env, secret);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    expect(await ctx.app.get(InboxService).process(r.body.id)).toBe(expected);
  }
  const supply = (eventType: string, entityType: string, id: string, payload: Record<string, unknown>) => deliver(envelope('SUPPLYTRACK', eventType, entityType, id, payload), 'supply-test-secret');
  const receipt = (no: string, method: string, amount: string, date: string, session?: string) =>
    deliver(envelope('CLINITRACK', 'clinitrack.payment.received', 'receipt', no, { receipt_number: no, patient_ref: `P-${no}`, method, amount, currency: 'KES', received_date: date, ...(session ? { cashier_session_id: session } : {}) }));
  const session = (id: string, totals: { tender: string; expected: string; counted: string; receipts?: number }[], version = 1, expected = 'PROCESSED') =>
    deliver(envelope('CLINITRACK', 'clinitrack.cashier_session.closed', 'cashier_session', id, {
      session_id: id, cashier_ref: 'CSH-07', cashier_name: 'Wanjiru Cashier', till_ref: 'TILL-1', business_date: '2026-10-07',
      opened_at: '2026-10-07T07:00:00+03:00', closed_at: '2026-10-07T19:00:00+03:00', currency: 'KES', totals,
    }, version), undefined, expected);
  async function approvedRule(key: string, value: string, facilityId?: string) {
    const r = await http.post(`${API}/rules`).set(auth(u().maker)).send({ companyId: cid(), facilityId, key, value, effectiveFrom: today, reason: 'Set for the treasury test' }).expect(201);
    await http.post(`${API}/rules/${r.body.id}/approve`).set(auth(u().checker)).send({}).expect(200);
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    const b = await ctx.prisma.user.create({ data: { email: `both.${K.toLowerCase()}@demo.fintrack.local`, displayName: 'Rita Senior Accountant' } });
    both = { id: b.id, roles: ['ACCOUNTANT', 'CHIEF_ACCOUNTANT'].map((role) => ({ role, companyId: cid(), facilityId: null })) };
    for (const r of both.roles) await ctx.prisma.roleAssignment.create({ data: { userId: b.id, ...r } });
    // Bank, cash office and M-PESA accounts FinTrack holds statements for; their book balances are "cash".
    for (const [code, kind, facilityId] of [['1000', 'BANK', null], ['1010', 'CASH', null], ['1050', 'MPESA', ctx.ref.facilities.nbo.id]] as const) {
      await ctx.prisma.bankAccount.create({ data: { companyId: cid(), accountId: ctx.ref.accounts[code], code: `${K}-${code}`, name: `Account ${code}`, kind, currency: 'KES', facilityId, createdBy: u().maker.id } });
    }
    // Week of 5 Oct: 10,000 M-PESA and 3,000 cash taken in cashier session S1 on 7 Oct (cash 13,000 at 11 Oct).
    // Week of 12 Oct: 5,000 by bank transfer on 14 Oct (cash 18,000 at 18 Oct).
    await receipt(`${K}-R1`, 'MPESA', '10000.00', '2026-10-07', `${K}-S1`);
    await receipt(`${K}-R2`, 'CASH', '3000.00', '2026-10-07', `${K}-S1`);
    await receipt(`${K}-R3`, 'BANK_TRANSFER', '5000.00', '2026-10-14');
  });
  afterAll(async () => ctx.app.close());

  it('rules table: one person proposes a dated value, another approves; history is kept', async () => {
    const base = { companyId: cid(), key: 'PETTY_VOUCHER_MAX', value: '8000', effectiveFrom: today, reason: 'Lower the voucher limit' };
    await http.post(`${API}/rules`).set(auth(u().maker)).send({ ...base, effectiveFrom: '2020-01-01' }).expect(422);
    await http.post(`${API}/rules`).set(auth(u().maker)).send({ ...base, value: '12.345' }).expect(422);
    const plan = await http.post(`${API}/rules`).set(auth(u().debtManager)).send({ ...base, key: 'PLAN_MAX_INSTALMENTS', value: '12', facilityId: ctx.ref.facilities.nbo.id }).expect(422);
    expect(plan.body.message).toMatch(/whole company/);
    await http.post(`${API}/rules`).set(auth(u().arOfficer)).send(base).expect(403); // no cash:manage
    const r = await http.post(`${API}/rules`).set(auth(u().maker)).send(base).expect(201);
    expect(r.body.status).toBe('DRAFT');
    expect((await http.post(`${API}/rules`).set(auth(u().treasury)).send(base).expect(409)).body.code).toBe('RULE_PENDING');
    await http.post(`${API}/rules/${r.body.id}/withdraw`).set(auth(u().treasury)).expect(403);
    await http.post(`${API}/rules/${r.body.id}/approve`).set(auth(u().maker)).send({}).expect(403); // no cash:approve
    const mine = await http.post(`${API}/rules`).set(auth(both)).send({ ...base, key: 'PETTY_VOUCHER_APPROVAL_ABOVE', value: '2000' }).expect(201);
    expect((await http.post(`${API}/rules/${mine.body.id}/approve`).set(auth(both)).send({}).expect(403)).body.code).toBe('SOD_VIOLATION');
    await http.post(`${API}/rules/${mine.body.id}/withdraw`).set(auth(both)).expect(200);
    await http.post(`${API}/rules/${r.body.id}/reject`).set(auth(u().checker)).send({}).expect(422); // a reason is needed
    await http.post(`${API}/rules/${r.body.id}/approve`).set(auth(u().checker)).send({ note: 'Agreed at the treasury meeting' }).expect(200);
    await http.post(`${API}/rules/${r.body.id}/approve`).set(auth(u().checker)).send({}).expect(409);
    // Approved versions cannot be edited, even directly in the database.
    await expect(ctx.prisma.policyRule.update({ where: { id: r.body.id }, data: { value: '9000' } })).rejects.toThrow(/FT_TREASURY_HISTORY_IMMUTABLE/);

    const list = await http.get(`${API}/rules`).query({ companyId: cid() }).set(auth(u().treasury)).expect(200);
    const rule = list.body.rules.find((x: { key: string }) => x.key === 'PETTY_VOUCHER_MAX');
    expect(rule.current).toMatchObject({ value: '8000', source: 'COMPANY', effectiveFrom: today });
    expect(rule.versions[0]).toMatchObject({ status: 'APPROVED', proposedByName: 'Amina Accountant', decidedByName: 'Brian Chief Accountant' });
    expect(list.body.rules.find((x: { key: string }) => x.key === 'RELEASE_DUAL_ABOVE').current).toMatchObject({ value: '1000000', source: 'DEFAULT' });
    // Withdrawn by its proposer.
    const w = await http.post(`${API}/rules`).set(auth(u().maker)).send({ ...base, key: 'PETTY_FLOAT_MAX', value: '40000' }).expect(201);
    expect((await http.post(`${API}/rules/${w.body.id}/withdraw`).set(auth(u().maker)).expect(200)).body.status).toBe('CANCELLED');
  });

  it('a payment run above the release threshold waits for a second signatory (C3)', async () => {
    await approvedRule('RELEASE_DUAL_ABOVE', '5000');
    const sid = `SUP-${K}`;
    await supply('supplytrack.supplier.approved', 'supplier', sid, { supplier_id: sid, code: sid, name: `Supplier ${sid}`, currency: 'KES', payment_terms_days: 30, withholding_rate: '0', payee_ref: `vault:${sid}`, status: 'ACTIVE' });
    const poNo = `PO-${K}`;
    await supply('supplytrack.po.approved', 'purchase_order', poNo, { po_number: poNo, supplier_id: sid, currency: 'KES', order_date: '2026-11-01', lines: [{ line_ref: '1', description: 'Gloves', qty: '100', unit_price: '50', tax_rate: '0.16', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }, { line_ref: '2', description: 'Masks', qty: '10', unit_price: '20', tax_rate: '0', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }] });
    await supply('supplytrack.grn.accepted', 'goods_receipt', `GRN-${K}`, { grn_number: `GRN-${K}`, po_number: poNo, received_date: '2026-11-03', lines: [{ po_line_ref: '1', qty_accepted: '100' }, { po_line_ref: '2', qty_accepted: '10' }] });
    const invId = `SINV-${K}`;
    await supply('supplytrack.invoice.received', 'supplier_invoice', invId, { supplier_id: sid, invoice_number: `INV-${K}`, po_number: poNo, match_type: 'THREE_WAY', invoice_date: '2026-11-05', currency: 'KES', subtotal: '5000.0000', tax_amount: '800.0000', total: '5800.0000', lines: [{ po_line_ref: '1', description: 'Gloves', qty: '100', unit_price: '50', tax_amount: '800.0000' }] });
    const inv = await ctx.prisma.apInvoice.findFirstOrThrow({ where: { sourceEntityId: invId } });
    expect(inv.status).toBe('POSTED');

    const big = await http.post('/api/v1/ap/payment-runs').set(auth(u().apOfficer)).send({ companyId: cid(), paymentDate: '2026-11-25', currency: 'KES', items: [{ invoiceId: inv.id, amount: '5800' }] }).expect(201);
    await http.post(`/api/v1/ap/payment-runs/${big.body.id}/approve`).set(auth(u().checker)).expect(200);
    const first = await http.post(`/api/v1/ap/payment-runs/${big.body.id}/execute`).set(auth(u().treasury)).expect(200);
    expect(first.body.instructions).toHaveLength(0);
    expect(first.body.run.status).toBe('APPROVED');
    expect(first.body.release).toMatchObject({ release: false, needed: 2, threshold: '5000.0000', amountBase: '5800.0000' });
    expect((await http.post(`/api/v1/ap/payment-runs/${big.body.id}/execute`).set(auth(u().treasury)).expect(409)).body.code).toBe('ALREADY_SIGNED');
    const status = await http.get(`${API}/release-status`).query({ docType: 'AP_PAYMENT_RUN', docId: big.body.id }).set(auth(u().apOfficer)).expect(200);
    expect(status.body).toMatchObject({ awaitingSecond: true, needed: 2, signatures: [{ userId: u().treasury.id, name: 'George Treasury Officer' }] });
    const liq = await http.get(`${API}/liquidity`).query({ companyId: cid() }).set(auth(u().treasury)).expect(200);
    expect(liq.body.awaitingRelease).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'SUPPLIERS', id: big.body.id, amount: '5800.0000' })]));

    const second = await http.post(`/api/v1/ap/payment-runs/${big.body.id}/execute`).set(auth(u().controller)).expect(200);
    expect(second.body.run.status).toBe('EXECUTING');
    expect(second.body.instructions).toHaveLength(1);
    expect(second.body.release).toMatchObject({ release: true, needed: 2 });
    expect(second.body.release.signatures.map((s: { userId: string }) => s.userId)).toEqual([u().treasury.id, u().controller.id]);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { entityId: big.body.id, action: 'AP_RUN_RELEASED' } });
    expect((audit.data as { signatories: string[] }).signatories).toEqual([u().treasury.id, u().controller.id]);
    // Signatures are kept for good.
    await expect(ctx.prisma.releaseAuthorisation.deleteMany({ where: { docId: big.body.id } })).rejects.toThrow(/FT_TREASURY_HISTORY_IMMUTABLE/);
  });

  it('the payables meeting pack lists match exceptions, invoices on hold and goods received not invoiced', async () => {
    const sid = `SUP-${K}`;
    const poNo = `PO2-${K}`;
    await supply('supplytrack.po.approved', 'purchase_order', poNo, { po_number: poNo, supplier_id: sid, currency: 'KES', order_date: '2026-11-01', lines: [{ line_ref: '1', description: 'Syringes', qty: '10', unit_price: '100', tax_rate: '0', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }] });
    await supply('supplytrack.grn.accepted', 'goods_receipt', `GRN2-${K}`, { grn_number: `GRN2-${K}`, po_number: poNo, received_date: '2026-11-03', lines: [{ po_line_ref: '1', qty_accepted: '10' }] });
    await supply('supplytrack.invoice.received', 'supplier_invoice', `SINV2-${K}`, { supplier_id: sid, invoice_number: `INV2-${K}`, po_number: poNo, match_type: 'THREE_WAY', invoice_date: '2026-11-05', currency: 'KES', subtotal: '1500.0000', tax_amount: '0', total: '1500.0000', lines: [{ po_line_ref: '1', description: 'Syringes', qty: '10', unit_price: '150', tax_amount: '0' }] });
    await http.get(`${API}/payables-pack`).query({ companyId: cid() }).set(auth(u().maker)).expect(403); // no ap:read
    const p = await http.get(`${API}/payables-pack`).query({ companyId: cid(), asOf: today }).set(auth(u().apOfficer)).expect(200);
    expect(p.body.exceptions).toEqual(expect.arrayContaining([expect.objectContaining({ invoiceNumber: `INV2-${K}`, type: 'PRICE' })]));
    // The masks on the first PO were received but never invoiced.
    expect(p.body.receivedNotInvoiced).toEqual(expect.arrayContaining([expect.objectContaining({ poNumber: `PO-${K}`, lineRef: '2', amount: '200.0000' })]));
  });

  it('forecast snapshots are frozen once a week and accuracy reproduces the hand calculation (KPI 4.1)', async () => {
    // Frozen forecasts for two October weeks: closing cash at the end of week 1 of 12,000 and 19,000.
    await ctx.prisma.forecastSnapshot.createMany({
      data: [
        { companyId: cid(), asOf: new Date('2026-10-05'), currency: 'KES', opening: '0', week1Closing: '12000', closing: '12000', weeks: [], kind: 'BACKDATED', createdBy: u().maker.id },
        { companyId: cid(), asOf: new Date('2026-10-12'), currency: 'KES', opening: '13000', week1Closing: '19000', closing: '19000', weeks: [], kind: 'BACKDATED', createdBy: u().maker.id },
      ],
    });
    // |13,000 − 12,000| / 13,000 = 7.69% → 92.31. |18,000 − 19,000| / 18,000 = 5.56% → 94.44. October: 2,000 / 31,000 = 6.45% → 93.55.
    const a = await http.get(`${API}/forecast-accuracy`).query({ companyId: cid(), from: '2026-10-01', to: '2026-10-31' }).set(auth(u().treasury)).expect(200);
    expect(a.body.weeks).toEqual([
      { asOf: '2026-10-05', weekEnd: '2026-10-11', forecast: '12000.0000', actual: '13000.0000', difference: '1000.0000', accuracy: '92.31' },
      { asOf: '2026-10-12', weekEnd: '2026-10-18', forecast: '19000.0000', actual: '18000.0000', difference: '-1000.0000', accuracy: '94.44' },
    ]);
    expect(a.body.months).toEqual([{ month: '2026-10', weeks: 2, absError: '2000.0000', actual: '31000.0000', accuracy: '93.55' }]);
    const kpi = await ctx.app.get(FopMetricsService).measure('TREASURY_FORECAST_ACCURACY', { companyId: cid(), facilityId: null, period: fopPeriodFromKey('MONTHLY', '2026-10'), today });
    expect(kpi).toMatchObject({ status: 'COMPUTED', numerator: '2000.0000', denominator: '31000.0000', value: '93.55' });
    const nov = await ctx.app.get(FopMetricsService).measure('TREASURY_FORECAST_ACCURACY', { companyId: cid(), facilityId: null, period: fopPeriodFromKey('MONTHLY', '2026-09'), today });
    expect(nov.status).toBe('NO_DATA');

    // Freezing: Mondays only, never ahead, once per week; the worker's sweep adds nothing after a manual freeze.
    await http.post(`${API}/snapshots`).set(auth(u().treasury)).send({ companyId: cid(), asOf: '2026-10-06' }).expect(422);
    await http.post(`${API}/snapshots`).set(auth(u().treasury)).send({ companyId: cid(), asOf: '2099-01-05' }).expect(422);
    await http.post(`${API}/snapshots`).set(auth(u().arOfficer)).send({ companyId: cid() }).expect(403);
    const now = await http.post(`${API}/snapshots`).set(auth(u().treasury)).send({ companyId: cid() }).expect(201);
    expect(now.body.kind).toBe('MANUAL');
    expect((await http.post(`${API}/snapshots`).set(auth(u().treasury)).send({ companyId: cid() }).expect(409)).body.code).toBe('ALREADY_FROZEN');
    const back = await http.post(`${API}/snapshots`).set(auth(u().treasury)).send({ companyId: cid(), asOf: '2026-11-02' }).expect(201);
    expect(back.body.kind).toBe('BACKDATED');
    await ctx.app.get(SnapshotsService).freezeAll();
    const list = await http.get(`${API}/snapshots`).query({ companyId: cid() }).set(auth(u().treasury)).expect(200);
    expect(list.body).toHaveLength(4);
    expect(list.body[0].weeks).toHaveLength(13);
    await expect(ctx.prisma.forecastSnapshot.update({ where: { id: now.body.id }, data: { week1Closing: '1' } })).rejects.toThrow(/FT_TREASURY_HISTORY_IMMUTABLE/);
  });

  it('petty cash: a float within the limit, vouchers by the custodian, replenishment posted on approval, and a count sheet', async () => {
    const acct = await ctx.prisma.account.create({ data: { companyId: cid(), code: '1015', name: 'Petty Cash - Nairobi', type: 'ASSET', normalBalance: 'DEBIT' } });
    const body = { companyId: cid(), facilityId: ctx.ref.facilities.nbo.id, code: `PC-${K}`, name: 'Nairobi outpatient petty cash', custodianId: u().feesAccountant.id, imprest: '60000', accountId: acct.id };
    const people = await http.get(`${API}/petty-cash/custodians`).query({ companyId: cid(), facilityId: ctx.ref.facilities.nbo.id }).set(auth(u().maker)).expect(200);
    expect(people.body.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([u().feesAccountant.id, u().treasury.id]));
    expect(people.body.map((x: { id: string }) => x.id)).not.toContain(u().checker.id); // no cash:manage
    expect((await http.post(`${API}/petty-cash/floats`).set(auth(u().maker)).send(body).expect(422)).body.code).toBe('OVER_LIMIT'); // default 50,000
    const f = await http.post(`${API}/petty-cash/floats`).set(auth(both)).send({ ...body, imprest: '30000' }).expect(201);
    expect((await http.post(`${API}/petty-cash/floats/${f.body.id}/approve`).set(auth(both)).send({}).expect(403)).body.code).toBe('SOD_VIOLATION');
    const funded = await http.post(`${API}/petty-cash/floats/${f.body.id}/approve`).set(auth(u().checker)).send({}).expect(200);
    expect(funded.body.status).toBe('ACTIVE');
    const fj = await ctx.prisma.journalLine.findMany({ where: { journalId: funded.body.fundingJournalId }, include: { account: true }, orderBy: { lineNo: 'asc' } });
    expect(fj.map((l) => [l.account.code, l.debit.toString(), l.credit.toString()])).toEqual([['1015', '30000', '0'], ['1000', '0', '30000']]);

    const v = (amount: string, accountCode = '6100', who = u().feesAccountant) =>
      http.post(`${API}/petty-cash/floats/${f.body.id}/vouchers`).set(auth(who)).send({ voucherDate: today, payee: 'Kamau Hardware', description: 'Bulbs for ward 3', accountId: ctx.ref.accounts[accountCode], amount });
    expect((await v('1500', '6100', u().maker).expect(403)).body.code).toBe('FORBIDDEN'); // only the custodian
    expect((await v('9000').expect(422)).body.code).toBe('OVER_LIMIT'); // 8,000 from the rules table
    await v('500', '2000').expect(422); // a control account
    const small = await v('1500').expect(201);
    expect(small.body.status).toBe('APPROVED'); // within the 2,000 custodian limit
    const large = await v('3000', '6000').expect(201);
    expect(large.body.status).toBe('PENDING');
    await http.post(`${API}/petty-cash/vouchers/${large.body.id}/approve`).set(auth(u().feesAccountant)).send({}).expect(403); // no cash:approve
    await http.post(`${API}/petty-cash/vouchers/${large.body.id}/approve`).set(auth(u().checker)).send({}).expect(200);

    // Count: 30,000 less 4,500 paid out should be in the box.
    const count = (denominations: Record<string, number>, note?: string) => http.post(`${API}/petty-cash/floats/${f.body.id}/counts`).set(auth(u().maker)).send({ denominations, witnessName: 'Grace Nurse', note });
    expect((await count({ '1000': 25 }).expect(422)).body.message).toMatch(/short by 500/);
    const short = await count({ '1000': 25 }, 'Receipt for 500 missing; custodian to trace').expect(201);
    expect(short.body).toMatchObject({ expected: '25500', counted: '25000', difference: '-500' });
    const ok = await count({ '1000': 25, '500': 1 }).expect(201);
    expect(ok.body.difference).toBe('0');

    const rep = await http.post(`${API}/petty-cash/floats/${f.body.id}/replenish`).set(auth(both)).expect(201);
    expect(rep.body.total).toBe('4500');
    await http.post(`${API}/petty-cash/floats/${f.body.id}/replenish`).set(auth(u().maker)).expect(409);
    expect((await http.post(`${API}/petty-cash/replenishments/${rep.body.id}/approve`).set(auth(both)).send({}).expect(403)).body.code).toBe('SOD_VIOLATION');
    const posted = await http.post(`${API}/petty-cash/replenishments/${rep.body.id}/approve`).set(auth(u().checker)).send({}).expect(200);
    const rj = await ctx.prisma.journalLine.findMany({ where: { journalId: posted.body.journalId }, include: { account: true } });
    expect(rj.map((l) => [l.account.code, l.debit.toString(), l.credit.toString()]).sort()).toEqual([['1000', '0', '4500'], ['6000', '3000', '0'], ['6100', '1500', '0']]);
    const detail = await http.get(`${API}/petty-cash/floats/${f.body.id}`).set(auth(u().treasury)).expect(200);
    expect(detail.body.position).toMatchObject({ imprest: '30000.0000', paidOut: '0.0000', inBox: '30000.0000', available: '30000.0000' });
    expect(detail.body.vouchers.map((x: { status: string }) => x.status)).toEqual(['REPLENISHED', 'REPLENISHED']);
    expect(detail.body.limits).toEqual({ voucherMax: '8000.0000', approvalAbove: '2000.0000' });
    expect(detail.body.counts).toHaveLength(2);
  });

  it('cashier sessions from CliniTrack are balanced at the drawer, against receipts and against the till statement', async () => {
    await session(`${K}-S1`, [{ tender: 'CASH', expected: '3000.00', counted: '2900.00', receipts: 4 }, { tender: 'MPESA', expected: '10000.00', counted: '10000.00', receipts: 2 }]);
    const mpesa = await ctx.prisma.bankAccount.findFirstOrThrow({ where: { companyId: cid(), kind: 'MPESA' } });
    await ctx.prisma.bankStatement.create({
      data: {
        companyId: cid(), bankAccountId: mpesa.id, statementRef: `${K}-MP-OCT`, format: 'CSV', fileHash: `hash-${K}`, periodFrom: new Date('2026-10-07'), periodTo: new Date('2026-10-07'),
        openingBalance: '0', closingBalance: '9900', totalIn: '9900', totalOut: '0', lineCount: 1, importedBy: u().maker.id,
        lines: { create: [{ bankAccountId: mpesa.id, lineNo: 1, txnDate: new Date('2026-10-07'), amount: '9900', description: 'Paybill settlement' }] },
      },
    });
    const q = { companyId: cid(), from: '2026-10-01', to: '2026-10-31' };
    let s = (await http.get(`${API}/cashier-sessions`).query(q).set(auth(u().treasury)).expect(200)).body;
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ sessionId: `${K}-S1`, cashierName: 'Wanjiru Cashier', status: 'EXCEPTION', shortage: '-100.0000', overage: '0.0000', tolerance: '0.0000' });
    expect(s[0].tenders).toEqual([
      expect.objectContaining({ tender: 'CASH', expected: '3000.0000', counted: '2900.0000', inFinTrack: '3000.0000', drawer: 'SHORT', receiptsCheck: 'OK' }),
      expect.objectContaining({ tender: 'MPESA', expected: '10000.0000', counted: '10000.0000', inFinTrack: '10000.0000', drawer: 'OK', receiptsCheck: 'OK' }),
    ]);
    let tills = (await http.get(`${API}/tills`).query(q).set(auth(u().treasury)).expect(200)).body;
    expect(tills).toEqual([expect.objectContaining({ day: '2026-10-07', tender: 'MPESA', sessions: 1, counted: '10000.0000', receipts: '10000.0000', statement: '9900.0000', statementDifference: '-100.0000', check: 'SHORT' })]);
    await http.get(`${API}/tills`).query({ companyId: cid() }).set(auth(u().treasury)).expect(422);

    // A tolerance of 100 at Nairobi turns both into balanced items.
    await approvedRule('CASHIER_VARIANCE_TOLERANCE', '100', ctx.ref.facilities.nbo.id);
    s = (await http.get(`${API}/cashier-sessions`).query({ ...q, exceptionsOnly: 'true' }).set(auth(u().treasury)).expect(200)).body;
    expect(s).toHaveLength(0);
    tills = (await http.get(`${API}/tills`).query(q).set(auth(u().treasury)).expect(200)).body;
    expect(tills[0].check).toBe('OK');

    // A corrected session from CliniTrack replaces the totals; an older version is ignored.
    await session(`${K}-S1`, [{ tender: 'CASH', expected: '3000.00', counted: '2500.00' }, { tender: 'MPESA', expected: '10000.00', counted: '10000.00' }], 2);
    await session(`${K}-S1`, [{ tender: 'CASH', expected: '3000.00', counted: '3000.00' }], 1, 'IGNORED_DUPLICATE');
    s = (await http.get(`${API}/cashier-sessions`).query({ ...q, exceptionsOnly: 'true' }).set(auth(u().treasury)).expect(200)).body;
    expect(s[0]).toMatchObject({ version: 2, shortage: '-500.0000' });
    await http.post(`${API}/cashier-sessions/${s[0].id}/review`).set(auth(u().treasury)).send({ note: 'x' }).expect(400);
    const rev = await http.post(`${API}/cashier-sessions/${s[0].id}/review`).set(auth(u().treasury)).send({ note: 'Cashier refunded a patient in cash without a receipt; recovered' }).expect(200);
    expect(rev.body.reviewedBy).toBe(u().treasury.id);
  });

  it('the payment-priority list puts statutory, salaries and doctors ahead of suppliers and stops at the cash available', async () => {
    // Two more matched supplier invoices due 5 December (30-day terms from 5 November): 2,000 and 1,000.
    for (const [n, price] of [['A', '20'], ['B', '10']] as const) {
      const poNo = `PO${n}-${K}`;
      await supply('supplytrack.po.approved', 'purchase_order', poNo, { po_number: poNo, supplier_id: `SUP-${K}`, currency: 'KES', order_date: '2026-11-01', lines: [{ line_ref: '1', description: 'Swabs', qty: '100', unit_price: price, tax_rate: '0', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }] });
      await supply('supplytrack.grn.accepted', 'goods_receipt', `GRN${n}-${K}`, { grn_number: `GRN${n}-${K}`, po_number: poNo, received_date: '2026-11-03', lines: [{ po_line_ref: '1', qty_accepted: '100' }] });
      const total = d(price).times(100).toFixed(4);
      await supply('supplytrack.invoice.received', 'supplier_invoice', `SINV${n}-${K}`, { supplier_id: `SUP-${K}`, invoice_number: `INV${n}-${K}`, po_number: poNo, match_type: 'THREE_WAY', invoice_date: '2026-11-05', currency: 'KES', subtotal: total, tax_amount: '0', total, lines: [{ po_line_ref: '1', description: 'Swabs', qty: '100', unit_price: price, tax_amount: '0' }] });
    }
    const p = await http.get(`${API}/payment-plan`).query({ companyId: cid(), from: '2026-12-01' }).set(auth(u().treasury)).expect(200);
    // Same due date: the smaller one first. The invoice already on a released run is not due again.
    expect(p.body.payments.filter((x: { payee: string }) => x.payee === `Supplier SUP-${K}`).map((x: { ref: string; amount: string; dueDate: string }) => [x.ref, x.amount, x.dueDate])).toEqual([[`INVB-${K}`, '1000.0000', '2026-12-05'], [`INVA-${K}`, '2000.0000', '2026-12-05']]);
    expect(p.body).toMatchObject({ from: '2026-12-01', to: '2026-12-07', currency: 'KES' });
    expect(d(p.body.available).eq(d(p.body.cash).plus(p.body.expectedReceipts))).toBe(true);
    for (const [i, x] of p.body.payments.entries()) expect(x.rank).toBe(i + 1);
    const cats = p.body.payments.map((x: { category: string }) => x.category);
    expect([...cats].sort((a: string, b: string) => ['STATUTORY', 'PAYROLL_NET', 'DOCTORS', 'AP_SUPPLIERS'].indexOf(a) - ['STATUTORY', 'PAYROLL_NET', 'DOCTORS', 'AP_SUPPLIERS'].indexOf(b))).toEqual(cats);
    let open = true;
    for (const x of p.body.payments) { if (d(x.cumulative).gt(p.body.available)) open = false; expect(x.fits).toBe(open); }
    expect(p.body.byCategory.map((c: { category: string }) => c.category)).toEqual(['STATUTORY', 'PAYROLL_NET', 'DOCTORS', 'AP_SUPPLIERS']);
  });

  it('pack sections for liquidity, forecast accuracy, the priority list and the payables meeting', async () => {
    const packs = ctx.app.get(PacksService);
    const pack = await packs.buildPack(ctx.authUser(u().controller), { companyId: cid(), sections: ['LIQUIDITY', 'FORECAST_ACCURACY', 'PAYMENT_PRIORITY', 'PAYABLES_MEETING'], asOf: today, from: '2026-10-01', to: '2026-10-31', name: 'Treasury' });
    expect(pack.sections.map((s) => s.unavailable ?? 'ok')).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(pack.sections[1].tables[0].rows).toEqual([expect.objectContaining({ month: '2026-10', accuracy: '93.55' })]);
    const liq = await http.get(`${API}/liquidity`).query({ companyId: cid() }).set(auth(u().treasury)).expect(200);
    expect(liq.body.byCurrency).toEqual([expect.objectContaining({ currency: 'KES', accounts: 3 })]);
    expect(liq.body.weeks).toHaveLength(13);
    expect(liq.body.runwayDays === null || Number.isInteger(liq.body.runwayDays)).toBe(true);
  });
});
