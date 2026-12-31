import request from 'supertest';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, invoiceEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';
import { JournalsService } from '../src/ledger/journals.service';
import { CommitmentsService } from '../src/budgets/commitments.service';

const SUPPLY = 'supply-test-secret';

/**
 * Budgets & vote heads: appropriations (maker-checker, revisions), SupplyTrack requisition/PO/GRN/invoice
 * commitments, GL actuals from any source, and memo allocations of verified receipts. The five figures
 * (appropriation, allocation, commitment, actual, bank cash) are asserted to stay separate.
 */
describe('Budgets & vote heads', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const vh: Record<string, string> = {};
  let budgetId = '';
  let supplierRef = '';

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
  });
  afterAll(async () => ctx.app.close());

  // ── helpers ──
  function envelope(eventType: string, entityType: string, entityId: string, payload: Record<string, unknown>, version = 1, system = 'SUPPLYTRACK') {
    return {
      source_system: system,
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
  async function deliver(env: Record<string, unknown>, secret = SUPPLY) {
    const s = signedEvent(env, secret);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    const status = await inbox.process(r.body.id);
    if (status !== 'PROCESSED') {
      const ev = await ctx.prisma.inboxEvent.findUniqueOrThrow({ where: { id: r.body.id } });
      throw new Error(`event ${status}: ${ev.lastError}`);
    }
  }
  const poEnv = (poNo: string, lines: { ref: string; qty: string; price: string; key?: string }[], extra: Record<string, unknown> = {}, version = 1) =>
    envelope('supplytrack.po.approved', 'purchase_order', poNo, {
      po_number: poNo,
      supplier_id: supplierRef,
      currency: 'KES',
      order_date: '2026-11-01',
      lines: lines.map((l) => ({ line_ref: l.ref, description: `Item ${l.ref}`, qty: l.qty, unit_price: l.price, tax_rate: '0.16', expense_key: l.key ?? 'AP_EXPENSE:MEDICAL_SUPPLIES' })),
      ...extra,
    }, version);
  async function grn(poNo: string, lines: { ref: string; qty: string }[], kind: 'GOODS' | 'SERVICE' = 'GOODS') {
    const g = `GRN-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.grn.accepted', 'goods_receipt', g, { grn_number: g, po_number: poNo, kind, received_date: '2026-11-03', lines: lines.map((l) => ({ po_line_ref: l.ref, qty_accepted: l.qty })) }));
  }
  async function supplierInvoice(poNo: string, lines: { ref: string; qty: string; price: string }[]) {
    const n = `SINV-${randomUUID().slice(0, 6)}`;
    const ls = lines.map((l) => {
      const net = d(l.qty).mul(l.price);
      return { po_line_ref: l.ref, description: 'line', qty: l.qty, unit_price: l.price, tax_amount: net.mul('0.16').toFixed(4), net };
    });
    const subtotal = ls.reduce((a, l) => a.plus(l.net), d(0));
    const tax = ls.reduce((a, l) => a.plus(l.tax_amount), d(0));
    await deliver(
      envelope('supplytrack.invoice.received', 'supplier_invoice', n, {
        supplier_id: supplierRef, invoice_number: n, po_number: poNo, match_type: 'THREE_WAY', invoice_date: '2026-11-05', currency: 'KES',
        subtotal: subtotal.toFixed(4), tax_amount: tax.toFixed(4), total: subtotal.plus(tax).toFixed(4), lines: ls.map(({ net: _n, ...rest }) => rest),
      }),
    );
    return ctx.prisma.apInvoice.findFirstOrThrow({ where: { companyId: cid(), invoiceNumber: n } });
  }
  const commitmentsOf = (poNo: string) => ctx.prisma.commitment.findMany({ where: { companyId: cid(), documentNo: { startsWith: `${poNo}/` } }, orderBy: { documentNo: 'asc' } });
  const open = (c: { amount: unknown; relieved: unknown; released: unknown }) => d(String(c.amount)).minus(String(c.relieved)).minus(String(c.released)).toFixed(2);
  const position = async () => (await http.get(`/api/v1/budgets/${budgetId}/position`).set(auth(u().auditor)).expect(200)).body;
  const row = (p: { rows: { code: string }[] }, code: string) => p.rows.find((r) => r.code === code) as unknown as Record<string, string>;
  async function postJournal(lines: { account: string; debit?: string; credit?: string }[], date = '2026-11-10') {
    const journals = ctx.app.get(JournalsService);
    await ctx.prisma.tx((tx) =>
      journals.postSystemJournal(tx, u().controller.id, {
        companyId: cid(), facilityId: ctx.ref.facilities.nbo.id, journalDate: date, description: 'Test posting', idempotencyKey: `t-${randomUUID()}`, source: 'PEOPLETRACK',
        lines: lines.map((l) => ({ accountId: ctx.ref.accounts[l.account], currency: 'KES', debit: l.debit ?? '0', credit: l.credit ?? '0', facilityId: ctx.ref.facilities.nbo.id })),
      }),
    );
  }

  // ── tests ──
  it('sets up vote heads and maps GL accounts; budget is maker-checker within approval limits', async () => {
    const heads = [
      ['VH-DRUGS', 'Drugs and medical supplies', ['6000']],
      ['VH-UTIL', 'Utilities', ['6100']],
      ['VH-STAFF', 'Staff costs', ['5000', '5010', '5020']],
      ['VH-DOCTORS', "Doctors' fees", ['5100']],
      ['VH-LAB', 'Laboratory reagents', []],
      ['VH-OPS', 'General operations', []],
    ] as const;
    for (const [code, name, accts] of heads) {
      const r = await http.post('/api/v1/budgets/vote-heads').set(auth(u().maker)).send({ companyId: cid(), code, name }).expect(200);
      vh[code] = r.body.id;
      for (const a of accts) await http.post(`/api/v1/budgets/vote-heads/${r.body.id}/accounts`).set(auth(u().maker)).send({ accountId: ctx.ref.accounts[a] }).expect(201);
    }
    // a control account cannot consume a vote head; an account maps once per facility
    await http.post(`/api/v1/budgets/vote-heads/${vh['VH-OPS']}/accounts`).set(auth(u().maker)).send({ accountId: ctx.ref.accounts['2000'] }).expect(422);
    await http.post(`/api/v1/budgets/vote-heads/${vh['VH-OPS']}/accounts`).set(auth(u().maker)).send({ accountId: ctx.ref.accounts['6000'] }).expect(409);
    await http.post('/api/v1/budgets/vote-heads').set(auth(u().apOfficer)).send({ companyId: cid(), code: 'VH-X', name: 'Nope' }).expect(403);

    const lines = [
      { voteHeadId: vh['VH-DRUGS'], amount: '500000' },
      { voteHeadId: vh['VH-UTIL'], amount: '120000' },
      { voteHeadId: vh['VH-STAFF'], amount: '2000000' },
      { voteHeadId: vh['VH-DOCTORS'], amount: '800000' },
      { voteHeadId: vh['VH-LAB'], amount: '50000' },
      { voteHeadId: vh['VH-OPS'], amount: '300000' },
    ];
    const b = await http.post('/api/v1/budgets').set(auth(u().maker)).send({ companyId: cid(), fiscalYear: 2026, name: 'FY2026 budget', lines }).expect(201);
    budgetId = b.body.id;
    await http.post('/api/v1/budgets').set(auth(u().maker)).send({ companyId: cid(), fiscalYear: 2026, name: 'Duplicate', lines }).expect(409);
    await http.post(`/api/v1/budgets/${budgetId}/approve`).set(auth(u().maker)).expect(403); // no approve permission

    // the preparer cannot approve even when they hold both roles
    const both = { id: u().maker.id, roles: [...u().maker.roles, { role: 'CHIEF_ACCOUNTANT', companyId: cid(), facilityId: null }] };
    const sod = await http.post(`/api/v1/budgets/${budgetId}/approve`).set(auth(both)).expect(403);
    expect(sod.body.code).toBe('SOD_VIOLATION');

    // approval limits: chief up to 1m, controller up to 10m
    await ctx.prisma.approvalLimit.createMany({ data: [{ companyId: cid(), role: 'CHIEF_ACCOUNTANT', docType: 'BUDGET', maxAmount: '1000000' }, { companyId: cid(), role: 'FINANCE_CONTROLLER', docType: 'BUDGET', maxAmount: '10000000' }] });
    await http.post(`/api/v1/budgets/${budgetId}/approve`).set(auth(u().checker)).expect(403);
    const ok = await http.post(`/api/v1/budgets/${budgetId}/approve`).set(auth(u().controller)).expect(200);
    expect(ok.body.status).toBe('APPROVED');
    await http.put(`/api/v1/budgets/${budgetId}/lines`).set(auth(u().maker)).send({ lines }).expect(409); // approved budgets change only by revision
  });

  it('revisions: virements must net to zero; approval is maker-checker and updates the current appropriation', async () => {
    const bad = { kind: 'VIREMENT', reason: 'Move to drugs', effectiveDate: '2026-11-15', lines: [{ voteHeadId: vh['VH-OPS'], amount: '-50000' }, { voteHeadId: vh['VH-DRUGS'], amount: '40000' }] };
    expect((await http.post(`/api/v1/budgets/${budgetId}/revisions`).set(auth(u().maker)).send(bad).expect(422)).body.code).toBe('VIREMENT_NOT_BALANCED');
    const v = await http.post(`/api/v1/budgets/${budgetId}/revisions`).set(auth(u().maker)).send({ ...bad, lines: [bad.lines[0], { voteHeadId: vh['VH-DRUGS'], amount: '50000' }] }).expect(201);
    await http.post(`/api/v1/budgets/revisions/${v.body.id}/approve`).set(auth(u().checker)).expect(200);
    const s = await http.post(`/api/v1/budgets/${budgetId}/revisions`).set(auth(u().maker)).send({ kind: 'SUPPLEMENTARY', reason: 'Too much', effectiveDate: '2026-11-15', lines: [{ voteHeadId: vh['VH-UTIL'], amount: '-1' }] }).expect(422);
    expect(s.body.code).toBe('VALIDATION');
    const sup = await http.post(`/api/v1/budgets/${budgetId}/revisions`).set(auth(u().maker)).send({ kind: 'SUPPLEMENTARY', reason: 'Tariff rise', effectiveDate: '2026-11-15', lines: [{ voteHeadId: vh['VH-UTIL'], amount: '30000' }] }).expect(201);
    await http.post(`/api/v1/budgets/revisions/${sup.body.id}/reject`).set(auth(u().checker)).send({ reason: 'Not justified' }).expect(200);
    await http.post(`/api/v1/budgets/revisions/${sup.body.id}/approve`).set(auth(u().checker)).expect(409);

    const p = await position();
    expect(row(p, 'VH-DRUGS').current).toBe('550000.0000');
    expect(row(p, 'VH-OPS').current).toBe('250000.0000');
    expect(row(p, 'VH-UTIL').current).toBe('120000.0000');
    expect(p.totals.current).toBe('3770000.0000'); // a virement moves money, it does not create it
  });

  it('requisition -> PO -> GRN -> invoice: pre-commitment converts, goods relieved at GRN, actual on invoice (VAT excluded)', async () => {
    const sid = `SUP-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.supplier.approved', 'supplier', sid, { supplier_id: sid, code: sid, name: `Supplier ${sid}`, currency: 'KES', payment_terms_days: 30, withholding_rate: '0', payee_ref: `vault:${sid}`, status: 'ACTIVE' }));
    supplierRef = sid;

    const reqNo = `PR-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.requisition.approved', 'requisition', reqNo, { requisition_number: reqNo, request_date: '2026-11-01', currency: 'KES', lines: [{ line_ref: '1', description: 'Gloves', amount: '110000', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }] }));
    let p = await position();
    expect(row(p, 'VH-DRUGS').preCommitted).toBe('110000.0000');

    const poNo = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(poEnv(poNo, [{ ref: '1', qty: '100', price: '1000' }], { requisition_ref: reqNo }));
    p = await position();
    expect(row(p, 'VH-DRUGS').preCommitted).toBe('0.0000');
    expect(row(p, 'VH-DRUGS').committed).toBe('100000.0000'); // net of 16% VAT
    const req = await ctx.prisma.commitment.findFirstOrThrow({ where: { companyId: cid(), requisitionRef: reqNo, source: 'REQUISITION' }, include: { entries: true } });
    expect(req.status).toBe('CONVERTED');
    expect(req.entries.map((e) => e.kind).sort()).toEqual(['COMMIT', 'CONVERT']);

    await grn(poNo, [{ ref: '1', qty: '40' }]);
    let [c] = await commitmentsOf(poNo);
    expect(open(c)).toBe('60000.00');
    expect(c.receivedNotInvoiced.toString()).toBe('40000');
    p = await position();
    expect(row(p, 'VH-DRUGS').receivedNotInvoiced).toBe('40000.0000');
    expect(row(p, 'VH-DRUGS').actual).toBe('0.0000');

    const inv = await supplierInvoice(poNo, [{ ref: '1', qty: '40', price: '1000' }]);
    expect(inv.status).toBe('POSTED');
    [c] = await commitmentsOf(poNo);
    expect(open(c)).toBe('60000.00');
    expect(c.receivedNotInvoiced.toString()).toBe('0');
    p = await position();
    const drugs = row(p, 'VH-DRUGS');
    expect(drugs.actual).toBe('40000.0000'); // GL 6000 net; VAT went to 1400, not the vote head
    // available = 550,000 - 60,000 open commitment - 40,000 actual
    expect(drugs.available).toBe('450000.0000');
    // replaying the GRN event changes nothing (idempotent inbox + deterministic refresh)
    const before = await ctx.prisma.commitmentEntry.count({ where: { commitmentId: c.id } });
    await ctx.prisma.tx((tx) => ctx.app.get(CommitmentsService).refreshPo(tx, c.poId!, 'replay'));
    expect(await ctx.prisma.commitmentEntry.count({ where: { commitmentId: c.id } })).toBe(before);
  });

  it('services are relieved on invoice; PO amendments and cancellation move the commitment; out-of-order requisition converts at once', async () => {
    const poNo = `PO-${randomUUID().slice(0, 6)}`;
    const reqNo = `PR-${randomUUID().slice(0, 6)}`;
    await deliver(poEnv(poNo, [{ ref: '1', qty: '1', price: '30000', key: 'AP_EXPENSE:UTILITIES' }, { ref: '2', qty: '10', price: '500' }], { requisition_ref: reqNo }));
    // requisition arrives after its PO: it is converted immediately and never double-encumbers
    await deliver(envelope('supplytrack.requisition.approved', 'requisition', reqNo, { requisition_number: reqNo, request_date: '2026-10-30', currency: 'KES', lines: [{ line_ref: '1', description: 'Maintenance', amount: '30000', expense_key: 'AP_EXPENSE:UTILITIES' }] }));
    expect((await ctx.prisma.commitment.findFirstOrThrow({ where: { companyId: cid(), requisitionRef: reqNo, source: 'REQUISITION' } })).status).toBe('CONVERTED');

    await grn(poNo, [{ ref: '1', qty: '1' }], 'SERVICE');
    let [svc] = await commitmentsOf(poNo);
    expect(open(svc)).toBe('30000.00'); // service acceptance does not relieve; the invoice does
    await supplierInvoice(poNo, [{ ref: '1', qty: '1', price: '30000' }]);
    [svc] = await commitmentsOf(poNo);
    expect(open(svc)).toBe('0.00');
    expect(svc.status).toBe('CLOSED');

    // amendment: line 2 up from 10 to 16 units, then the PO is cancelled -> everything open is released
    await deliver(poEnv(poNo, [{ ref: '1', qty: '1', price: '30000', key: 'AP_EXPENSE:UTILITIES' }, { ref: '2', qty: '16', price: '500' }], { requisition_ref: reqNo }, 2));
    let [, l2] = await commitmentsOf(poNo);
    expect(open(l2)).toBe('8000.00');
    await deliver(poEnv(poNo, [{ ref: '1', qty: '1', price: '30000', key: 'AP_EXPENSE:UTILITIES' }, { ref: '2', qty: '16', price: '500' }], { requisition_ref: reqNo, status: 'CANCELLED' }, 3));
    [, l2] = await commitmentsOf(poNo);
    expect(open(l2)).toBe('0.00');
    expect(l2.released.toString()).toBe('8000');
    const kinds = (await ctx.prisma.commitmentEntry.findMany({ where: { commitmentId: l2.id }, orderBy: { createdAt: 'asc' } })).map((e) => `${e.kind}:${e.amount}`);
    expect(kinds).toEqual(['COMMIT:5000', 'AMEND:3000', 'RELEASE:-8000']);
    expect(row(await position(), 'VH-UTIL').actual).toBe('30000.0000');
  });

  it('flags over-budget and unmapped commitments without blocking SupplyTrack; funds check; manual release', async () => {
    const poNo = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(poEnv(poNo, [{ ref: '1', qty: '1', price: '200000', key: 'AP_EXPENSE:UTILITIES' }]));
    let [c] = await commitmentsOf(poNo);
    expect(c.exception).toBe('OVER_BUDGET'); // utilities: 120,000 current, 30,000 spent
    const fc = await http.post('/api/v1/budgets/funds-check').set(auth(u().apOfficer)).send({ companyId: cid(), expenseKey: 'AP_EXPENSE:UTILITIES', amount: '1000' }).expect(200);
    expect(fc.body.sufficient).toBe(false);
    expect(fc.body.available).toBe('-110000.0000');
    const fd = await http.post('/api/v1/budgets/funds-check').set(auth(u().apOfficer)).send({ companyId: cid(), voteHeadId: vh['VH-DRUGS'], amount: '1000' }).expect(200);
    expect(fd.body.sufficient).toBe(true);

    await http.post(`/api/v1/budgets/commitments/${c.id}/acknowledge`).set(auth(u().maker)).send({ note: 'Seen' }).expect(403);
    await http.post(`/api/v1/budgets/commitments/${c.id}/acknowledge`).set(auth(u().checker)).send({ note: 'Board approved overrun' }).expect(200);
    await http.post(`/api/v1/budgets/commitments/${c.id}/release`).set(auth(u().maker)).send({ amount: '200001', reason: 'too much' }).expect(422);
    await http.post(`/api/v1/budgets/commitments/${c.id}/release`).set(auth(u().maker)).send({ amount: '150000', reason: 'Scope reduced' }).expect(200);
    [c] = await commitmentsOf(poNo);
    expect(open(c)).toBe('50000.00');
    expect(c.status).toBe('OPEN');

    // an expense key whose account has no vote head yet: commitment is held as UNASSIGNED, then picked up by the mapping
    await ctx.prisma.account.create({ data: { companyId: cid(), code: '6200', name: 'Repairs', type: 'EXPENSE', normalBalance: 'DEBIT' } });
    const acct = await ctx.prisma.account.findFirstOrThrow({ where: { companyId: cid(), code: '6200' } });
    await ctx.prisma.accountMapping.create({ data: { companyId: cid(), mappingKey: 'AP_EXPENSE:REPAIRS', accountId: acct.id } });
    const po2 = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(poEnv(po2, [{ ref: '1', qty: '2', price: '7500', key: 'AP_EXPENSE:REPAIRS' }]));
    let [u2] = await commitmentsOf(po2);
    expect(u2.voteHeadId).toBeNull();
    expect(u2.exception).toBe('UNMAPPED');
    expect((await position()).outsideBudget.unassignedCommitments).toBe('15000.0000');
    await http.post(`/api/v1/budgets/vote-heads/${vh['VH-OPS']}/accounts`).set(auth(u().maker)).send({ accountId: acct.id }).expect(201);
    [u2] = await commitmentsOf(po2);
    expect(u2.voteHeadId).toBe(vh['VH-OPS']);
    expect(u2.exception).toBeNull();
  });

  it('commitments raised before a budget exists are re-checked when it is approved; the go-live rebuild is idempotent', async () => {
    const poNo = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(poEnv(poNo, [{ ref: '1', qty: '1', price: '1000' }], { order_date: '2027-01-10' }));
    let [c] = await commitmentsOf(poNo);
    expect(c.exception).toBe('NO_BUDGET');
    const b = await http.post('/api/v1/budgets').set(auth(u().maker)).send({ companyId: cid(), fiscalYear: 2027, name: 'FY2027', lines: [{ voteHeadId: vh['VH-DRUGS'], amount: '100000' }] }).expect(201);
    await http.post(`/api/v1/budgets/${b.body.id}/approve`).set(auth(u().controller)).expect(200);
    [c] = await commitmentsOf(poNo);
    expect(c.exception).toBeNull();
    const count = () => ctx.prisma.commitmentEntry.count({ where: { commitment: { companyId: cid() } } });
    const before = await count();
    const r = await http.post('/api/v1/budgets/commitments/rebuild').set(auth(u().maker)).send({ companyId: cid() }).expect(200);
    expect(r.body.purchaseOrders).toBeGreaterThan(3);
    expect(await count()).toBe(before);
  });

  it('foreign-currency commitments count at their booking rate; without an approved rate they wait, then convert on approval', async () => {
    const drugs = async () => row(await position(), 'VH-DRUGS');
    const before = await drugs();
    const before0 = (await position()).outsideBudget;
    const poNo = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(poEnv(poNo, [{ ref: '1', qty: '10', price: '100' }, { ref: '2', qty: '1', price: '50' }], { currency: 'USD', order_date: '2026-11-12' }));
    let cs = await commitmentsOf(poNo);
    expect(cs.map((c) => c.exception)).toEqual(['FOREIGN_CURRENCY', 'FOREIGN_CURRENCY']);
    expect(cs[0].fxRate).toBeNull();
    expect((await drugs()).committed).toBe(before.committed); // not counted yet
    const out = (await position()).outsideBudget;
    expect(out.unconvertedCount).toBe(before0.unconvertedCount + 2);
    const listed = (await http.get(`/api/v1/budgets/commitments?companyId=${cid()}&exceptions=true`).set(auth(u().auditor)).expect(200)).body.items.find((c: { documentNo: string }) => c.documentNo === `${poNo}/1`);
    expect(listed.baseOpen).toBeNull();

    // a rate older than the maximum age does not count; approving one for 10 November converts both lines
    const old = await http.post('/api/v1/fx/rates').set(auth(u().maker)).send({ companyId: cid(), currency: 'USD', rateDate: '2026-10-20', rate: '125' }).expect(201);
    await http.post('/api/v1/fx/rates/approve').set(auth(u().checker)).send({ companyId: cid(), ids: [old.body.id] }).expect(200);
    expect((await commitmentsOf(poNo))[0].fxRate).toBeNull();
    const r = await http.post('/api/v1/fx/rates').set(auth(u().maker)).send({ companyId: cid(), currency: 'USD', rateDate: '2026-11-10', rate: '129.5' }).expect(201);
    await http.post('/api/v1/fx/rates/approve').set(auth(u().checker)).send({ companyId: cid(), ids: [r.body.id] }).expect(200);
    cs = await commitmentsOf(poNo);
    expect(cs.map((c) => String(c.fxRate))).toEqual(['129.5', '129.5']);
    expect(cs.map((c) => c.exception)).toEqual([null, null]);
    expect(d((await drugs()).committed).minus(before.committed).toFixed(2)).toBe('135975.00'); // (1,000 + 50) x 129.5
    expect((await position()).outsideBudget.unconvertedCount).toBe(before0.unconvertedCount);

    // a later rate does not move the booking rate; relief and the open balance stay at 129.5
    const r2 = await http.post('/api/v1/fx/rates').set(auth(u().maker)).send({ companyId: cid(), currency: 'USD', rateDate: '2026-11-13', rate: '131' }).expect(201);
    await http.post('/api/v1/fx/rates/approve').set(auth(u().checker)).send({ companyId: cid(), ids: [r2.body.id] }).expect(200);
    await grn(poNo, [{ ref: '1', qty: '4' }]);
    cs = await commitmentsOf(poNo);
    expect(String(cs[0].fxRate)).toBe('129.5');
    expect(d((await drugs()).committed).minus(before.committed).toFixed(2)).toBe('84175.00'); // (600 + 50) x 129.5
    const one = (await http.get(`/api/v1/budgets/commitments/${cs[0].id}`).set(auth(u().auditor)).expect(200)).body;
    expect(one.baseOpen).toBe('77700.0000');

    // a PO raised once a rate exists is converted at once
    const po2 = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(poEnv(po2, [{ ref: '1', qty: '1', price: '10' }], { currency: 'USD', order_date: '2026-11-14' }));
    const [c2] = await commitmentsOf(po2);
    expect(String(c2.fxRate)).toBe('131');
    expect(c2.fxRateDate?.toISOString().slice(0, 10)).toBe('2026-11-13');
    expect(c2.exception).toBeNull();
  });

  it('payroll and doctor-fee postings consume their vote heads through the GL (actual = debit - credit, reversals included)', async () => {
    await postJournal([{ account: '5000', debit: '150000' }, { account: '5020', debit: '20000' }, { account: '2100', credit: '170000' }]);
    await postJournal([{ account: '5100', debit: '64000' }, { account: '2200', credit: '64000' }]);
    await postJournal([{ account: '5100', credit: '4000' }, { account: '2200', debit: '4000' }]); // fee reversal
    const p = await position();
    expect(row(p, 'VH-STAFF').actual).toBe('170000.0000');
    expect(row(p, 'VH-DOCTORS').actual).toBe('60000.0000');
    // drill-down lists the GL lines behind the figure
    const dd = await http.get(`/api/v1/budgets/${budgetId}/vote-heads/${vh['VH-DOCTORS']}`).set(auth(u().auditor)).expect(200);
    expect(dd.body.actuals).toHaveLength(2);
    expect(dd.body.figures.available).toBe('740000.0000');
    // a reduction below what is consumed is refused at approval
    const r = await http.post(`/api/v1/budgets/${budgetId}/revisions`).set(auth(u().maker)).send({ kind: 'REDUCTION', reason: 'Cut', effectiveDate: '2026-11-20', lines: [{ voteHeadId: vh['VH-DOCTORS'], amount: '-750000' }] }).expect(201);
    expect((await http.post(`/api/v1/budgets/revisions/${r.body.id}/approve`).set(auth(u().checker)).expect(409)).body.code).toBe('INSUFFICIENT_AVAILABLE');
    expect(row(await position(), 'VH-DOCTORS').current).toBe('800000.0000'); // nothing applied
  });

  describe('allocations of verified receipts', () => {
    let allocIds: string[] = [];

    async function invoice(amounts: string[], serviceLines: string[]) {
      const env = invoiceEvent(ctx.ref, { date: '2026-11-02', amounts, serviceLines });
      await deliver(env, 'clini-test-secret');
      return env.payload.invoice_number as string;
    }
    async function collect(number: string, parts: { lineNo: number; amount: string }[], payer = ctx.ref.payers.SHA) {
      const total = parts.reduce((a, x) => a.plus(x.amount), d(0)).toFixed(2);
      const r = await http
        .post('/api/v1/ar/remittances')
        .set(auth(u().arOfficer))
        .send({ companyId: cid(), payerId: payer, reference: `EFT-${randomUUID().slice(0, 8)}`, receivedDate: '2026-11-20', currency: 'KES', amount: total, lines: parts.map((x) => ({ invoiceNumber: number, sourceLineId: `${number}-L${x.lineNo}`, amount: x.amount })) })
        .expect(201);
      return r.body.allocations.map((a: { id: string }) => a.id) as string[];
    }

    it('applies restricted, fixed, priority and percentage rules to matched cash only (partial receipts count as collected, not invoiced)', async () => {
      const rules = [
        { voteHeadId: vh['VH-LAB'], name: 'SHA lab 50%', method: 'PERCENTAGE', priority: 1, pct: '0.5', payerId: ctx.ref.payers.SHA, serviceLine: 'LAB' },
        { voteHeadId: vh['VH-UTIL'], name: 'Utilities fixed', method: 'FIXED', priority: 10, capAmount: '1000' },
        { voteHeadId: vh['VH-DRUGS'], name: 'Drugs first', method: 'PRIORITY', priority: 20, capAmount: '2000' },
        { voteHeadId: vh['VH-OPS'], name: 'Ops 40%', method: 'PERCENTAGE', priority: 30, pct: '0.4' },
      ];
      for (const r of rules) await http.post('/api/v1/budgets/allocation-rules').set(auth(u().maker)).send({ companyId: cid(), effectiveFrom: '2026-01-01', ...r }).expect(201);
      await http.post('/api/v1/budgets/allocation-rules').set(auth(u().maker)).send({ companyId: cid(), voteHeadId: vh['VH-STAFF'], name: 'Too much', method: 'PERCENTAGE', pct: '0.7', effectiveFrom: '2026-01-01' }).expect(422);

      // invoice of 10,000 (6,000 consultation + 4,000 lab); SHA pays only 3,000 + 2,000 so far
      const n = await invoice(['6000.00', '4000.00'], ['CONSULTATION', 'LAB']);
      allocIds = await collect(n, [
        { lineNo: 1, amount: '3000.00' },
        { lineNo: 2, amount: '2000.00' },
      ]);
      const journalsBefore = await ctx.prisma.journal.count({ where: { companyId: cid() } });

      // two preparers at once: exactly one run is created
      const [a, b] = await Promise.all([
        http.post('/api/v1/budgets/allocation-runs').set(auth(u().maker)).send({ companyId: cid() }),
        http.post('/api/v1/budgets/allocation-runs').set(auth(u().feesAccountant)).send({ companyId: cid() }),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      const run = (a.status === 201 ? a : b).body;
      expect(run.totalSource).toBe('5000');

      const detail = (await http.get(`/api/v1/budgets/allocation-runs/${run.id}`).set(auth(u().auditor)).expect(200)).body;
      const by = Object.fromEntries(detail.byVoteHead.map((r: { code: string; total: string }) => [r.code, r.total]));
      expect(by['VH-LAB']).toBe('1000.0000'); // 50% of SHA lab cash (2,000), not of the 4,000 billed
      expect(by['VH-UTIL']).toBe('1000.0000');
      expect(by['VH-DRUGS']).toBe('2000.0000');
      expect(by['VH-OPS']).toBe('400.0000'); // 40% of the 1,000 left
      expect(detail.unallocated).toBe('600');

      await http.post(`/api/v1/budgets/allocation-runs/${run.id}/manual-lines`).set(auth(u().maker)).send({ voteHeadId: vh['VH-STAFF'], amount: '700', note: 'too much' }).expect(422);
      await http.post(`/api/v1/budgets/allocation-runs/${run.id}/manual-lines`).set(auth(u().maker)).send({ voteHeadId: vh['VH-STAFF'], amount: '600', note: 'Remainder to staff welfare' }).expect(201);
      await http.post(`/api/v1/budgets/allocation-runs/${run.id}/approve`).set(auth(u().maker)).expect(403);
      const ok = await http.post(`/api/v1/budgets/allocation-runs/${run.id}/approve`).set(auth(u().checker)).expect(200);
      expect(ok.body.status).toBe('APPROVED');
      expect(ok.body.unallocated).toBe('0');

      // memo only: no journal, and bank cash is unchanged by allocation
      expect(await ctx.prisma.journal.count({ where: { companyId: cid() } })).toBe(journalsBefore);
      const p = await position();
      expect(row(p, 'VH-LAB').allocated).toBe('1000.0000');
      expect(p.totals.allocated).toBe('5000.0000');
      expect(p.bankCash).toBe('5000.0000'); // the 5,000 receipt itself, once

      // the same receipts are never allocated twice
      expect((await http.post('/api/v1/budgets/allocation-runs').set(auth(u().maker)).send({ companyId: cid() }).expect(409)).body.code).toBe('NOTHING_TO_ALLOCATE');
    });

    it('a reversed receipt is clawed back in the next run in its original proportions', async () => {
      // reverse the 2,000 SHA lab receipt (which fed 1,000 to LAB 50%, and part of fixed/priority/percentage)
      const allocs = await ctx.prisma.arAllocation.findMany({ where: { id: { in: allocIds } } });
      const lab = allocs.find((x) => x.amount.toString() === '2000')!;
      await http.post(`/api/v1/ar/allocations/${lab.id}/reverse`).set(auth(u().controller)).send({ reason: 'Paid in error' }).expect(200);

      const run = (await http.post('/api/v1/budgets/allocation-runs').set(auth(u().maker)).send({ companyId: cid() }).expect(201)).body;
      expect(run.totalSource).toBe('-2000');
      const detail = (await http.get(`/api/v1/budgets/allocation-runs/${run.id}`).set(auth(u().auditor)).expect(200)).body;
      const lines = await ctx.prisma.bgAllocationLine.findMany({ where: { runId: run.id } });
      expect(lines.every((l) => l.method === 'CLAWBACK' && d(l.amount.toString()).lt(0))).toBe(true);
      const byHead = Object.fromEntries(detail.byVoteHead.map((r: { code: string; total: string }) => [r.code, r.total]));
      expect(byHead['VH-LAB']).toBe('-1000.0000');
      // the lab slice had 1,850 allocated by rules (LAB 1,000, UTIL 250, DRUGS 500, OPS 100) and 150 left unallocated
      expect(byHead['VH-UTIL']).toBe('-250.0000');
      expect(byHead['VH-DRUGS']).toBe('-500.0000');
      expect(byHead['VH-OPS']).toBe('-100.0000');
      expect(detail.allocated).toBe('-1850');
      await http.post(`/api/v1/budgets/allocation-runs/${run.id}/approve`).set(auth(u().checker)).expect(200);
      expect(row(await position(), 'VH-LAB').allocated).toBe('0.0000');
    });

    it('a cancelled draft releases its receipts to the next run', async () => {
      const n = await invoice(['2500.00'], ['PHARMACY']);
      await collect(n, [{ lineNo: 1, amount: '2500.00' }]);
      const r1 = (await http.post('/api/v1/budgets/allocation-runs').set(auth(u().maker)).send({ companyId: cid() }).expect(201)).body;
      await http.post(`/api/v1/budgets/allocation-runs/${r1.id}/cancel`).set(auth(u().maker)).send({ reason: 'Rules to be changed' }).expect(200);
      const r2 = (await http.post('/api/v1/budgets/allocation-runs').set(auth(u().maker)).send({ companyId: cid() }).expect(201)).body;
      expect(r2.totalSource).toBe('2500');
    });
  });

  it('a received-not-invoiced accrual and its reversal are not budget actuals (the goods already count as received-not-invoiced)', async () => {
    const poNo = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(poEnv(poNo, [{ ref: '1', qty: '10', price: '500' }]));
    await grn(poNo, [{ ref: '1', qty: '10' }]);
    const before = row(await position(), 'VH-DRUGS');
    const pid = ctx.ref.periods['2026-11'];
    // The USD purchase order from the foreign-currency test is received too: it cannot be valued without a closing rate.
    const first = (await http.get(`/api/v1/close/accruals/preview?companyId=${cid()}&periodId=${pid}`).set(auth(u().auditor)).expect(200)).body;
    expect(first.problems).toEqual(['No approved USD closing rate on or shortly before 2026-11-30']);
    expect(first.totalBase).toBeNull();
    expect((await http.post('/api/v1/close/accruals').set(auth(u().maker)).send({ companyId: cid(), periodId: pid }).expect(422)).body.code).toBe('FX_RATE_MISSING');
    await ctx.prisma.fxRate.create({ data: { companyId: cid(), currency: 'USD', rateDate: new Date('2026-11-30'), rate: '129.5', status: 'APPROVED', createdBy: u().maker.id, decidedBy: u().checker.id, decidedAt: new Date() } });
    const preview = (await http.get(`/api/v1/close/accruals/preview?companyId=${cid()}&periodId=${pid}`).set(auth(u().auditor)).expect(200)).body;
    expect(preview.problems).toEqual([]);
    expect(preview.lines.some((l: { poNumber: string; amount: string }) => l.poNumber === poNo && l.amount === '5000.0000')).toBe(true);
    const run = (await http.post('/api/v1/close/accruals').set(auth(u().maker)).send({ companyId: cid(), periodId: pid }).expect(201)).body;
    const posted = (await http.post(`/api/v1/close/accruals/${run.id}/approve`).set(auth(u().checker)).expect(200)).body;
    const after = row(await position(), 'VH-DRUGS');
    expect(after.actual).toBe(before.actual);
    expect(after.receivedNotInvoiced).toBe(before.receivedNotInvoiced);
    const dd = (await http.get(`/api/v1/budgets/${budgetId}/vote-heads/${vh['VH-DRUGS']}`).set(auth(u().auditor)).expect(200)).body;
    const ids = new Set(dd.actuals.map((a: { journal_id: string }) => a.journal_id));
    expect(ids.has(posted.journalId)).toBe(false);
    expect(ids.has(posted.reversalJournalId)).toBe(false);
  });
});
