import request from 'supertest';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, invoiceEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';

/**
 * Doctors' professional fees: CliniTrack fee lines -> collection-backed entitlements -> advances / guarantees ->
 * settlement runs -> disbursement, with GL 2200 / 1310 reconciling to the sub-ledger after every scenario.
 */
describe("Doctors' fees (contracts, entitlements, advances, settlements)", () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
  });
  afterAll(async () => ctx.app.close());

  // ── helpers ──
  async function invoice(opts: Parameters<typeof invoiceEvent>[1]) {
    const env = invoiceEvent(ctx.ref, { date: '2026-11-02', ...opts });
    const s = signedEvent(env);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    expect(r.status).toBeLessThan(300);
    expect(await inbox.process(r.body.id)).toBe('PROCESSED');
    const inv = await ctx.prisma.arInvoice.findFirstOrThrow({ where: { companyId: cid(), sourceEntityId: env.source_entity_id, status: { not: 'REVERSED' } }, include: { items: { include: { line: true } } } });
    return { number: env.payload.invoice_number as string, inv };
  }
  const payerItem = (inv: { items: { party: string; line: { lineNo: number }; id: string }[] }, lineNo: number) => inv.items.find((i) => i.party === 'PAYER' && i.line.lineNo === lineNo)!;
  async function collect(number: string, lineNo: number, amount: string) {
    const r = await http
      .post('/api/v1/ar/remittances')
      .set(auth(u().arOfficer))
      .send({ companyId: cid(), payerId: ctx.ref.payers.SHA, reference: `EFT-${randomUUID().slice(0, 8)}`, receivedDate: '2026-11-20', currency: 'KES', amount, lines: [{ invoiceNumber: number, sourceLineId: `${number}-L${lineNo}`, amount }] })
      .expect(201);
    return r.body.allocations[0].id as string;
  }
  async function writeOff(itemId: string, amount: string) {
    const w = await http.post('/api/v1/ar/write-offs').set(auth(u().debtManager)).send({ itemId, amount, reason: 'Scheme refused, uncollectable' }).expect(201);
    await http.post(`/api/v1/ar/write-offs/${w.body.id}/decide`).set(auth(u().controller)).send({ approve: true, note: 'Approved per policy' }).expect(200);
  }
  const sync = () => http.post('/api/v1/doctors/sync').set(auth(u().feesAccountant)).send({ companyId: cid() }).expect(200);
  async function doctor(terms: Record<string, unknown>, limit?: string) {
    const code = `DR-${randomUUID().slice(0, 6).toUpperCase()}`;
    const doc = await http.post('/api/v1/doctors').set(auth(u().feesAccountant)).send({ companyId: cid(), code, name: `Dr ${code}`, specialty: 'General Surgery', payeeMethod: 'BANK_TRANSFER', payeeAccount: '0123456789012' }).expect(200);
    if (limit) await http.post(`/api/v1/doctors/${doc.body.id}/advance-limit`).set(auth(u().checker)).send({ advanceLimit: limit, reason: 'Credit committee minute 14/2026' }).expect(200);
    const c = await http.post('/api/v1/doctors/contracts').set(auth(u().feesAccountant)).send({ doctorId: doc.body.id, effectiveFrom: '2026-01-01', ...terms }).expect(201);
    await http.post(`/api/v1/doctors/contracts/${c.body.id}/approve`).set(auth(u().checker)).expect(200);
    return { id: doc.body.id as string, code };
  }
  const position = async (doctorId: string) => {
    const r = await http.get(`/api/v1/doctors/positions?companyId=${cid()}`).set(auth(u().auditor)).expect(200);
    return r.body.doctors.find((x: { doctorId: string }) => x.doctorId === doctorId);
  };
  const line = (doctorId: string) => ctx.prisma.doctorFeeLine.findMany({ where: { doctorId }, orderBy: [{ invoiceDate: 'asc' }, { serviceLine: 'asc' }] });
  async function gl(code: string) {
    const ls = await ctx.prisma.journalLine.findMany({ where: { accountId: ctx.ref.accounts[code], journal: { status: { in: ['POSTED', 'REVERSED'] } } } });
    return ls.reduce((a, l) => a.plus(d(l.debit.toString())).minus(d(l.credit.toString())), d(0));
  }
  const f2 = (x: unknown) => d(String(x)).toFixed(2);
  async function expectReconciled() {
    const r = await http.get(`/api/v1/doctors/reconciliation?companyId=${cid()}`).set(auth(u().auditor)).expect(200);
    expect(r.body.map((x: { code: string }) => x.code)).toEqual(['1310', '2200']);
    for (const row of r.body) expect({ code: row.code, difference: row.difference }).toEqual({ code: row.code, difference: '0.0000' });
    // Every journal of the company balances.
    const tb = await ctx.prisma.journalLine.aggregate({ where: { journal: { companyId: cid(), status: { in: ['POSTED', 'REVERSED'] } } }, _sum: { debit: true, credit: true } });
    expect(f2(tb._sum.debit)).toBe(f2(tb._sum.credit));
  }

  // ── contracts ──
  it('validates model terms, enforces maker-checker and refuses overlapping approved contracts', async () => {
    const doc = await http.post('/api/v1/doctors').set(auth(u().feesAccountant)).send({ companyId: cid(), code: `DR-OVL-${randomUUID().slice(0, 4)}`, name: 'Dr Overlap' }).expect(200);
    await http.post('/api/v1/doctors/contracts').set(auth(u().feesAccountant)).send({ doctorId: doc.body.id, model: 'REVENUE_SHARE', effectiveFrom: '2026-01-01', sharePct: '0.6', advancePct: '0.2' }).expect(422);
    await http.post('/api/v1/doctors/contracts').set(auth(u().feesAccountant)).send({ doctorId: doc.body.id, model: 'GUARANTEED_MINIMUM', effectiveFrom: '2026-01-01', sharePct: '0.6' }).expect(422);
    const a = await http.post('/api/v1/doctors/contracts').set(auth(u().feesAccountant)).send({ doctorId: doc.body.id, model: 'REVENUE_SHARE', effectiveFrom: '2026-01-01', sharePct: '0.6' }).expect(201);
    await http.post(`/api/v1/doctors/contracts/${a.body.id}/approve`).set(auth(u().feesAccountant)).expect(403); // no approve permission
    await http.post(`/api/v1/doctors/contracts/${a.body.id}/approve`).set(auth(u().checker)).expect(200);
    const b = await http.post('/api/v1/doctors/contracts').set(auth(u().feesAccountant)).send({ doctorId: doc.body.id, model: 'FULL_COLLECTED', effectiveFrom: '2026-06-01' }).expect(201);
    const over = await http.post(`/api/v1/doctors/contracts/${b.body.id}/approve`).set(auth(u().checker)).expect(409);
    expect(over.body.code).toBe('CONTRACT_OVERLAP');
    await http.post(`/api/v1/doctors/contracts/${a.body.id}/end`).set(auth(u().checker)).send({ effectiveTo: '2026-05-31' }).expect(200);
    await http.post(`/api/v1/doctors/contracts/${b.body.id}/approve`).set(auth(u().checker)).expect(200);
    // Advance limit is a checker decision.
    await http.post(`/api/v1/doctors/${doc.body.id}/advance-limit`).set(auth(u().feesAccountant)).send({ advanceLimit: '1000.00', reason: 'self-approval attempt' }).expect(403);
    const list = await http.get(`/api/v1/doctors?companyId=${cid()}`).set(auth(u().auditor)).expect(200);
    expect(JSON.stringify(list.body)).not.toContain('0123456789012');
  });

  // ── 1. default model: collection-based revenue share ──
  it('REVENUE_SHARE: accrues the share of payments matched to the fee line, follows the fee schedule and reverses with the allocation', async () => {
    const dr = await doctor({ model: 'REVENUE_SHARE', sharePct: '0.6', rates: [{ serviceLine: 'LAB', sharePct: '0.4' }] });
    const { number } = await invoice({ amounts: ['10000.00', '5000.00', '800.00'], doctorRefs: [dr.code, dr.code, undefined] });
    await sync();
    const [cons, lab] = await line(dr.id);
    expect([cons.serviceLine, f2(cons.sharePct), cons.status, f2(cons.accrued)]).toEqual(['CONSULTATION', '0.60', 'OPEN', '0.00']);
    expect(f2(lab.sharePct)).toBe('0.40');
    let p = await position(dr.id);
    expect([f2(p.earned), f2(p.payable), f2(p.exposure)]).toEqual(['8000.00', '0.00', '0.00']); // earned is memo only

    const exp0 = await gl('5100');
    const alloc = await collect(number, 1, '4000.00');
    await collect(number, 2, '5000.00');
    const s = await sync();
    expect(f2(s.body.accrued)).toBe('4400.00'); // 0.6 x 4000 + 0.4 x 5000
    expect((await gl('5100')).minus(exp0).toFixed(2)).toBe('4400.00');
    p = await position(dr.id);
    expect([f2(p.collected), f2(p.payable), f2(p.eligibleSettlement)]).toEqual(['9000.00', '4400.00', '4400.00']);
    expect((await line(dr.id))[1].status).toBe('CLOSED');

    await http.post(`/api/v1/ar/allocations/${alloc}/reverse`).set(auth(u().controller)).send({ reason: 'Wrong invoice' }).expect(200);
    const r = await sync();
    expect(f2(r.body.accrued)).toBe('-2400.00');
    expect(f2((await position(dr.id)).payable)).toBe('2000.00');
    await expectReconciled();
  });

  it('FULL_COLLECTED: pays 100% of what was collected, nothing on what was only billed', async () => {
    const dr = await doctor({ model: 'FULL_COLLECTED' });
    const { number } = await invoice({ amounts: ['6000.00'], doctorRefs: [dr.code] });
    await collect(number, 1, '2500.00');
    await sync();
    const p = await position(dr.id);
    expect([f2(p.earned), f2(p.accrued), f2(p.payable)]).toEqual(['6000.00', '2500.00', '2500.00']);
    await expectReconciled();
  });

  // ── 2. retention split with pre-collection advance ──
  it('RETENTION_ADVANCE: advance within the approved limit, over-allocation refused, concurrent approvals serialised, recovered from first collections', async () => {
    const dr = await doctor({ model: 'RETENTION_ADVANCE', retentionPct: '0.3', advancePct: '0.5' }, '5000.00');
    const { number } = await invoice({ amounts: ['20000.00'], doctorRefs: [dr.code] });
    await sync();
    const el = await http.get(`/api/v1/doctors/${dr.id}/eligibility`).set(auth(u().auditor)).expect(200);
    expect([f2(el.body.lineCapacity), f2(el.body.eligible)]).toEqual(['7000.00', '5000.00']); // 0.5 x 14000 capped by limit

    const over = await http.post('/api/v1/doctors/advances').set(auth(u().feesAccountant)).send({ doctorId: dr.id, amount: '6000.00', reason: 'Theatre list' }).expect(409);
    expect(over.body.code).toBe('OVER_ALLOCATION');
    const a1 = await http.post('/api/v1/doctors/advances').set(auth(u().feesAccountant)).send({ doctorId: dr.id, amount: '3000.00', reason: 'Theatre list week 1' }).expect(201);
    const a2 = await http.post('/api/v1/doctors/advances').set(auth(u().feesAccountant)).send({ doctorId: dr.id, amount: '3000.00', reason: 'Theatre list week 2' }).expect(201);
    const both = await Promise.all([a1, a2].map((a) => http.post(`/api/v1/doctors/advances/${a.body.id}/approve`).set(auth(u().checker))));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const approved = both.find((r) => r.status === 200)!.body;
    const rejected = [a1, a2].map((a) => a.body.id).find((id) => id !== approved.id)!;
    await http.post(`/api/v1/doctors/advances/${rejected}/cancel`).set(auth(u().feesAccountant)).send({ reason: 'Exceeds limit' }).expect(200);

    const bank0 = await gl('1000');
    const wht0 = await gl('2120');
    await http.post(`/api/v1/doctors/advances/${approved.id}/pay`).set(auth(u().feesAccountant)).send({ reference: 'EFT-ADV-1' }).expect(403);
    const paid = await http.post(`/api/v1/doctors/advances/${approved.id}/pay`).set(auth(u().treasury)).send({ reference: 'EFT-ADV-1' }).expect(200);
    expect([paid.body.status, f2(paid.body.withholding)]).toEqual(['PAID', '150.00']);
    expect((await gl('1000')).minus(bank0).toFixed(2)).toBe('-2850.00');
    expect((await gl('2120')).minus(wht0).toFixed(2)).toBe('-150.00');
    let p = await position(dr.id);
    expect([f2(p.exposureAdvances), f2(p.payable), f2(p.eligibleAdvance)]).toEqual(['3000.00', '0.00', '2000.00']);
    await expectReconciled();

    // First collections recover the advance before anything becomes payable.
    await collect(number, 1, '2000.00'); // share 1400
    await sync();
    p = await position(dr.id);
    expect([f2(p.accrued), f2(p.recovered), f2(p.payable), f2(p.exposure)]).toEqual(['1400.00', '1400.00', '0.00', '1600.00']);
    await collect(number, 1, '8000.00'); // share +5600
    await sync();
    p = await position(dr.id);
    expect([f2(p.accrued), f2(p.recovered), f2(p.payable), f2(p.exposure)]).toEqual(['7000.00', '3000.00', '4000.00', '0.00']);
    await expectReconciled();
  });

  // ── 5. hybrid advance + collection settlement, collection risk stays with the doctor ──
  it('HYBRID_ADVANCE: an advance on a line that is later written off is recovered from the fund (doctor overpaid, no hospital exposure)', async () => {
    const dr = await doctor({ model: 'HYBRID_ADVANCE', sharePct: '0.5', advancePct: '0.4' }, '10000.00');
    const { number, inv } = await invoice({ amounts: ['10000.00'], doctorRefs: [dr.code] });
    await sync();
    const a = await http.post('/api/v1/doctors/advances').set(auth(u().feesAccountant)).send({ doctorId: dr.id, amount: '2000.00', reason: 'Monthly hybrid advance' }).expect(201);
    await http.post(`/api/v1/doctors/advances/${a.body.id}/approve`).set(auth(u().controller)).expect(200);
    await http.post(`/api/v1/doctors/advances/${a.body.id}/pay`).set(auth(u().treasury)).send({ reference: 'EFT-HYB-1' }).expect(200);
    await collect(number, 1, '1000.00');
    await sync();
    let p = await position(dr.id);
    expect([f2(p.accrued), f2(p.exposure)]).toEqual(['500.00', '1500.00']);
    await writeOff(payerItem(inv, 1).id, '9000.00');
    await sync();
    p = await position(dr.id);
    expect([f2(p.payable), f2(p.exposure), p.overpaid]).toEqual(['-1500.00', '0.00', true]);
    expect((await line(dr.id))[0].status).toBe('CLOSED');
    await expectReconciled();
  });

  // ── concurrency on the sync itself ──
  it('posts an entitlement change exactly once under concurrent syncs', async () => {
    const dr = await doctor({ model: 'REVENUE_SHARE', sharePct: '0.5' });
    const { number } = await invoice({ amounts: ['3000.00'], doctorRefs: [dr.code] });
    await collect(number, 1, '3000.00');
    const exp0 = await gl('5100');
    const rs = await Promise.all([1, 2, 3].map(() => http.post('/api/v1/doctors/sync').set(auth(u().feesAccountant)).send({ companyId: cid() })));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await gl('5100')).minus(exp0).toFixed(2)).toBe('1500.00');
    expect(f2((await position(dr.id)).payable)).toBe('1500.00');
    await expectReconciled();
  });

  it('keeps lines with no doctor or no contract as exceptions and applies a contract approved later', async () => {
    const code = `DR-LATE-${randomUUID().slice(0, 4)}`;
    const { number } = await invoice({ amounts: ['4000.00'], doctorRefs: [code] });
    await collect(number, 1, '4000.00');
    await sync();
    let pos = await http.get(`/api/v1/doctors/positions?companyId=${cid()}`).set(auth(u().auditor)).expect(200);
    expect(pos.body.uncontracted.find((x: { doctorRef: string }) => x.doctorRef === code)).toMatchObject({ lines: 1, knownDoctor: false });
    const dr = await doctor({ model: 'REVENUE_SHARE', sharePct: '0.25' }).then(async (x) => {
      // re-key: register the doctor under the code CliniTrack already used
      await ctx.prisma.doctor.update({ where: { id: x.id }, data: { code } });
      return { ...x, code };
    });
    await sync();
    pos = await http.get(`/api/v1/doctors/positions?companyId=${cid()}`).set(auth(u().auditor)).expect(200);
    expect(pos.body.uncontracted.find((x: { doctorRef: string }) => x.doctorRef === code)).toBeUndefined();
    expect(f2((await position(dr.id)).payable)).toBe('1000.00');
    await expectReconciled();
  });

  // ── 4. guaranteed minimum + settlement run with WHT ──
  it('GUARANTEED_MINIMUM: tops up the period shortfall at approval, pays with withholding, recovers from later collections and releases the rest', async () => {
    const dr = await doctor({ model: 'GUARANTEED_MINIMUM', sharePct: '0.5', guaranteeUnit: 'SESSION', guaranteeRate: '5000.00' });
    const i1 = await invoice({ amounts: ['4000.00', '4000.00'], doctorRefs: [dr.code, dr.code], date: '2026-10-05' });
    const i2 = await invoice({ amounts: ['4000.00'], doctorRefs: [dr.code], date: '2026-10-06' });
    await collect(i1.number, 1, '4000.00'); // share 2000
    const run = await http.post('/api/v1/doctors/settlement-runs').set(auth(u().feesAccountant)).send({ companyId: cid(), periodCode: '2026-10', payDate: '2026-11-30' }).expect(201);
    await http.post('/api/v1/doctors/settlement-runs').set(auth(u().feesAccountant)).send({ companyId: cid(), periodCode: '2026-10', payDate: '2026-11-30' }).expect(409);
    const mine = run.body.lines.find((l: { doctorId: string }) => l.doctorId === dr.id);
    // 2 sessions x 5000 = 10000 guaranteed; 2000 already accrued -> 8000 top-up; 4000 of it is covered by uncollected share.
    expect([mine.guaranteeUnits, f2(mine.balance), f2(mine.topUp), f2(mine.topUpRecoverable), f2(mine.gross), f2(mine.withholding), f2(mine.net)]).toEqual([2, '2000.00', '8000.00', '4000.00', '10000.00', '500.00', '9500.00']);

    await http.post(`/api/v1/doctors/settlement-runs/${run.body.id}/approve`).set(auth(u().feesAccountant)).expect(403);
    const ok = await http.post(`/api/v1/doctors/settlement-runs/${run.body.id}/approve`).set(auth(u().checker)).expect(200);
    expect(ok.body.status).toBe('APPROVED');
    let p = await position(dr.id);
    expect([f2(p.payable), f2(p.exposureGuarantee)]).toEqual(['10000.00', '4000.00']);
    await expectReconciled();

    // Pay everyone in the run (other scenarios' doctors too); one payment fails and stays in the fund.
    const others = ok.body.lines.filter((l: { doctorId: string }) => l.doctorId !== dr.id);
    const bank0 = await gl('1000');
    const res = await http
      .post(`/api/v1/doctors/settlement-runs/${run.body.id}/results`)
      .set(auth(u().treasury))
      .send({ results: [{ doctorId: dr.id, status: 'PAID', reference: 'EFT-DR-1' }, ...others.map((l: { doctorId: string }, i: number) => ({ doctorId: l.doctorId, status: i === 0 ? 'FAILED' : 'PAID', reason: 'Account closed', reference: `EFT-O-${i}` }))] })
      .expect(200);
    expect(res.body.status).toBe('COMPLETED');
    const paidNet = res.body.lines.filter((l: { status: string }) => l.status === 'PAID').reduce((a: ReturnType<typeof d>, l: { net: string }) => a.plus(d(l.net)), d(0));
    expect((await gl('1000')).minus(bank0).toFixed(2)).toBe(paidNet.negated().toFixed(2));
    expect(f2((await position(dr.id)).payable)).toBe('0.00');
    if (others.length) expect(f2((await position(others[0].doctorId)).payable)).toBe(f2(others[0].gross));
    await expectReconciled();

    // A later collection recovers the top-up instead of paying the doctor twice.
    await collect(i1.number, 2, '4000.00');
    await sync();
    p = await position(dr.id);
    expect([f2(p.payable), f2(p.exposureGuarantee)]).toEqual(['0.00', '2000.00']);
    // The last line is written off: the unrecovered top-up becomes hospital cost, not doctor debt.
    const exp0 = await gl('5100');
    await writeOff(payerItem(i2.inv, 1).id, '4000.00');
    await sync();
    p = await position(dr.id);
    expect([f2(p.payable), f2(p.exposure)]).toEqual(['0.00', '0.00']);
    expect((await gl('5100')).minus(exp0).toFixed(2)).toBe('2000.00');
    await expectReconciled();

    // A returned payment reverses the disbursement and puts the balance back in the fund.
    await http.post(`/api/v1/doctors/settlement-runs/${run.body.id}/results`).set(auth(u().treasury)).send({ results: [{ doctorId: dr.id, status: 'FAILED', reason: 'Returned by bank' }] }).expect(200);
    expect(f2((await position(dr.id)).payable)).toBe('10000.00');
    const st = await http.get(`/api/v1/doctors/${dr.id}/statement?from=2026-01-01&to=2026-12-31`).set(auth(u().auditor)).expect(200);
    expect(st.body.movements.map((m: { kind: string }) => m.kind)).toEqual(expect.arrayContaining(['ACCRUAL', 'TOP_UP', 'DISBURSEMENT', 'RECOVERY']));
    expect(f2(st.body.closing)).toBe('10000.00');
    await expectReconciled();
  });
});
