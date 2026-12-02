import request from 'supertest';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';
import { JournalsService } from '../src/ledger/journals.service';

const SECRET = 'supply-test-secret';

/**
 * Month-end close (Increment 18): the per-period close checklist with controller sign-offs gating soft-close and
 * lock, the maker-checker received-not-invoiced accrual (posted at the period end, reversed the next day), and the
 * income statement and balance sheet built from the ledger.
 */
describe('Month-end close (Increment 18)', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const nov = () => ctx.ref.periods['2026-11'];
  const dec = () => ctx.ref.periods['2026-12'];
  let supplierRef = '';
  let poNo = '';

  function envelope(eventType: string, entityType: string, entityId: string, payload: Record<string, unknown>) {
    return {
      source_system: 'SUPPLYTRACK', event_type: eventType, source_entity_type: entityType, source_entity_id: entityId, event_id: randomUUID(), source_version: 1,
      occurred_at: new Date().toISOString(), facility_id: ctx.ref.facilities.nbo.externalId, correlation_id: `corr-${entityId}`, payload: { company_code: ctx.ref.company.code, ...payload },
    };
  }
  async function deliver(env: Record<string, unknown>) {
    const s = signedEvent(env, SECRET);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    const status = await inbox.process(r.body.id);
    if (status !== 'PROCESSED') throw new Error(`event ${eventTypeOf(env)} ${status}`);
  }
  const eventTypeOf = (env: Record<string, unknown>) => String(env.event_type);
  async function grn(lines: { ref: string; qty: string }[], kind: 'GOODS' | 'SERVICE', date: string) {
    const g = `GRN-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.grn.accepted', 'goods_receipt', g, { grn_number: g, po_number: poNo, kind, received_date: date, lines: lines.map((l) => ({ po_line_ref: l.ref, qty_accepted: l.qty })) }));
  }
  async function invoice(lines: { ref?: string; qty: string; price: string; expense?: string }[], date: string, po: string | undefined = poNo) {
    const n = `SINV-${randomUUID().slice(0, 6)}`;
    const ls = lines.map((l) => {
      const net = d(l.qty).mul(l.price);
      return { po_line_ref: l.ref, description: 'line', qty: l.qty, unit_price: l.price, tax_amount: net.mul('0.16').toFixed(4), expense_key: l.expense, net };
    });
    const subtotal = ls.reduce((a, l) => a.plus(l.net), d(0));
    const tax = ls.reduce((a, l) => a.plus(l.tax_amount), d(0));
    await deliver(envelope('supplytrack.invoice.received', 'supplier_invoice', n, {
      supplier_id: supplierRef, invoice_number: n, po_number: po, match_type: po ? 'THREE_WAY' : 'NON_PO', invoice_date: date, currency: 'KES',
      subtotal: subtotal.toFixed(4), tax_amount: tax.toFixed(4), total: subtotal.plus(tax).toFixed(4), lines: ls.map(({ net: _n, ...rest }) => rest),
    }));
    return ctx.prisma.apInvoice.findFirstOrThrow({ where: { companyId: cid(), invoiceNumber: n } });
  }
  const checklist = async (pid: string) => (await http.get(`/api/v1/close/periods/${pid}/checklist`).set(auth(u().auditor)).expect(200)).body;
  const item = (c: { items: { code: string }[] }, code: string) => c.items.find((i) => i.code === code) as unknown as { status: string; summary: string; count: number; rows: unknown[]; signoff: unknown; lapsedSignoff: unknown };
  const glBalance = async (code: string, to?: string) => {
    const lines = await ctx.prisma.journalLine.findMany({ where: { accountId: ctx.ref.accounts[code], journal: { status: { in: ['POSTED', 'REVERSED'] }, ...(to ? { journalDate: { lte: new Date(to) } } : {}) } } });
    return lines.reduce((a, l) => a.plus(d(l.baseDebit.toString())).minus(d(l.baseCredit.toString())), d(0)).toFixed(4);
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
    supplierRef = `SUP-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.supplier.approved', 'supplier', supplierRef, { supplier_id: supplierRef, code: supplierRef, name: `Supplier ${supplierRef}`, currency: 'KES', payment_terms_days: 30, withholding_rate: '0', payee_ref: `vault:${supplierRef}`, status: 'ACTIVE' }));
    poNo = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.po.approved', 'purchase_order', poNo, {
      po_number: poNo, supplier_id: supplierRef, currency: 'KES', order_date: '2026-11-01',
      lines: [
        { line_ref: '1', description: 'Gloves', qty: '10', unit_price: '100', tax_rate: '0.16', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' },
        { line_ref: '2', description: 'Syringes', qty: '5', unit_price: '200', tax_rate: '0.16', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' },
        { line_ref: '3', description: 'Generator servicing', qty: '1', unit_price: '3000', tax_rate: '0.16', expense_key: 'AP_EXPENSE:UTILITIES' },
      ],
    }));
    await grn([{ ref: '1', qty: '10' }, { ref: '2', qty: '5' }], 'GOODS', '2026-11-03');
    await grn([{ ref: '3', qty: '1' }], 'SERVICE', '2026-11-20');
    // One syringe goes back to the supplier.
    const r = `RTN-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.return.dispatched', 'purchase_return', r, { return_number: r, po_number: poNo, return_date: '2026-11-10', reason: 'Damaged', lines: [{ po_line_ref: '2', qty_returned: '1' }] }));
    const inv = await invoice([{ ref: '1', qty: '10', price: '100' }], '2026-11-05');
    expect(inv.status).toBe('POSTED');
  });
  afterAll(async () => ctx.app.close());

  it('measures the checklist live and blocks soft-close until exceptions pass or are signed off by the controller', async () => {
    const waiting = await invoice([{ qty: '1', price: '4500', expense: 'AP_EXPENSE:UTILITIES' }], '2026-11-25', undefined);
    expect(waiting.status).not.toBe('POSTED');

    const c = await checklist(nov());
    expect(c.period.code).toBe('2026-11');
    expect(c.ready).toBe(false);
    expect(item(c, 'AP_WAITING')).toMatchObject({ status: 'EXCEPTION', count: 1 });
    expect(item(c, 'GRNI_ACCRUAL')).toMatchObject({ status: 'EXCEPTION', count: 2 });
    expect(item(c, 'GRNI_ACCRUAL').summary).toContain('3800.00 not accrued');
    for (const code of ['UNPOSTED_JOURNALS', 'INTEGRATION_FAILURES', 'AR_RECONCILIATION', 'AP_RECONCILIATION', 'PAYROLL_RECONCILIATION', 'DOCTORS_RECONCILIATION', 'BANK_RECONCILIATIONS', 'FX_REVALUATION']) {
      expect([code, item(c, code).status]).toEqual([code, 'PASS']);
    }

    const blocked = await http.post(`/api/v1/periods/${nov()}/soft-close`).set(auth(u().controller)).send({}).expect(409);
    expect(blocked.body.code).toBe('CLOSE_CHECKLIST_INCOMPLETE');
    expect(blocked.body.details.items.sort()).toEqual(['AP_WAITING', 'BS_RECONCILIATIONS', 'GRNI_ACCRUAL']);
    // C4 (13th item): no reconciliation register yet, so every balance sheet account with a balance is listed.
    expect(item(c, 'BS_RECONCILIATIONS')).toMatchObject({ status: 'EXCEPTION', title: 'Balance sheet reconciliations reviewed' });
    expect(item(c, 'BS_RECONCILIATIONS').summary).toMatch(/not in the register/);

    // Only the finance controller (period:manage) signs off, always with a reason, and only a real exception.
    await http.post(`/api/v1/close/periods/${nov()}/signoffs`).set(auth(u().checker)).send({ itemCode: 'AP_WAITING', reason: 'ok' }).expect(403);
    await http.post(`/api/v1/close/periods/${nov()}/signoffs`).set(auth(u().controller)).send({ itemCode: 'AP_WAITING' }).expect(400);
    expect((await http.post(`/api/v1/close/periods/${nov()}/signoffs`).set(auth(u().controller)).send({ itemCode: 'FX_REVALUATION', reason: 'not needed' }).expect(409)).body.code).toBe('NOTHING_TO_SIGN_OFF');
    expect((await http.post(`/api/v1/close/periods/${nov()}/signoffs`).set(auth(u().controller)).send({ itemCode: 'NOPE', reason: 'x y z' }).expect(422)).body.code).toBe('VALIDATION');
    const s = await http.post(`/api/v1/close/periods/${nov()}/signoffs`).set(auth(u().controller)).send({ itemCode: 'AP_WAITING', reason: 'Non-PO generator invoice is with the CEO for approval' }).expect(201);
    expect(s.body.summary).toContain('1 invoice(s) not posted');
    const c2 = await checklist(nov());
    expect(item(c2, 'AP_WAITING').status).toBe('SIGNED_OFF');
    expect(item(c2, 'AP_WAITING').signoff).toMatchObject({ reason: 'Non-PO generator invoice is with the CEO for approval', signedBy: 'Carol Finance Controller' });

    // A sign-off covers the exception as it stood: another waiting invoice makes it lapse.
    await invoice([{ qty: '1', price: '700', expense: 'AP_EXPENSE:UTILITIES' }], '2026-11-28', undefined);
    const c3 = await checklist(nov());
    expect(item(c3, 'AP_WAITING')).toMatchObject({ status: 'EXCEPTION', count: 2, signoff: null });
    expect(item(c3, 'AP_WAITING').lapsedSignoff).toMatchObject({ reason: 'Non-PO generator invoice is with the CEO for approval' });
    await http.post(`/api/v1/close/periods/${nov()}/signoffs`).set(auth(u().controller)).send({ itemCode: 'AP_WAITING', reason: 'Both non-PO invoices are with the CEO' }).expect(201);
    const c4 = await checklist(nov());
    expect(item(c4, 'AP_WAITING').status).toBe('SIGNED_OFF');
    expect(c4.history).toHaveLength(2);
    expect(c4.history[1].revokedAt).not.toBeNull();
    const audit = await ctx.prisma.auditLog.count({ where: { companyId: cid(), action: 'PERIOD_CLOSE_SIGNED_OFF' } });
    expect(audit).toBe(2);
  });

  it('accrues received-not-invoiced goods and services: maker-checker, posted at the period end and reversed the next day', async () => {
    const p = (await http.get(`/api/v1/close/accruals/preview?companyId=${cid()}&periodId=${nov()}`).set(auth(u().auditor)).expect(200)).body;
    expect(p.asOf).toBe('2026-11-30');
    expect(p.reversalDate).toBe('2026-12-01');
    expect(p.totalBase).toBe('3800.0000');
    expect(p.lines.map((l: Record<string, string>) => [l.lineRef, l.qtyReceived, l.qtyInvoiced, l.qtyAccrued, l.amount, l.accountCode])).toEqual([
      ['2', '4.0000', '0.0000', '4.0000', '800.0000', '6000'],
      ['3', '1.0000', '0.0000', '1.0000', '3000.0000', '6100'],
    ]);

    await http.post('/api/v1/close/accruals').set(auth(u().apOfficer)).send({ companyId: cid(), periodId: nov() }).expect(403);
    const run = (await http.post('/api/v1/close/accruals').set(auth(u().checker)).send({ companyId: cid(), periodId: nov(), note: 'November GRNI' }).expect(201)).body;
    expect(run).toMatchObject({ runNo: 'ACR-000001', status: 'DRAFT', totalBase: '3800' });
    expect((await http.post('/api/v1/close/accruals').set(auth(u().maker)).send({ companyId: cid(), periodId: nov() }).expect(409)).body.code).toBe('DUPLICATE');
    const c = await checklist(nov());
    expect(item(c, 'GRNI_ACCRUAL').summary).toBe('ACR-000001 is waiting for approval');

    expect((await http.post(`/api/v1/close/accruals/${run.id}/approve`).set(auth(u().checker)).expect(403)).body.code).toBe('SOD_VIOLATION');
    await http.post(`/api/v1/close/accruals/${run.id}/approve`).set(auth(u().maker)).expect(403);
    const posted = (await http.post(`/api/v1/close/accruals/${run.id}/approve`).set(auth(u().controller)).expect(200)).body;
    expect(posted.status).toBe('POSTED');

    const detail = (await http.get(`/api/v1/close/accruals/${run.id}`).set(auth(u().auditor)).expect(200)).body;
    expect(detail.journal.journalDate.slice(0, 10)).toBe('2026-11-30');
    expect(detail.reversalJournal.journalDate.slice(0, 10)).toBe('2026-12-01');
    expect(detail.lines).toHaveLength(2);
    expect(detail.periodCode).toBe('2026-11');
    // The liability exists at the period end and is gone the next day; the expense sits in November only.
    expect(await glBalance('2310', '2026-11-30')).toBe('-3800.0000');
    expect(await glBalance('2310')).toBe('0.0000');
    expect(await glBalance('6100', '2026-11-30')).toBe('3000.0000');
    expect(await glBalance('6100')).toBe('0.0000');
    expect(item(await checklist(nov()), 'GRNI_ACCRUAL')).toMatchObject({ status: 'PASS', summary: 'Accrued by ACR-000001 (3800.00)' });
  });

  it('builds the income statement (with comparatives and facility cut) and a balancing balance sheet; both export', async () => {
    const is = (await http.get(`/api/v1/reports/income-statement?companyId=${cid()}&periodId=${nov()}`).set(auth(u().auditor)).expect(200)).body;
    expect([is.from, is.to, is.compareFrom, is.compareTo]).toEqual(['2026-11-01', '2026-11-30', '2026-10-01', '2026-10-31']);
    const exp = is.sections.find((s: { type: string }) => s.type === 'EXPENSE');
    expect(exp.rows.map((r: Record<string, string>) => [r.code, r.current, r.comparative])).toEqual([['6000', '1800.0000', '0.0000'], ['6100', '3000.0000', '0.0000']]);
    expect(is.surplus.current).toBe('-4800.0000');

    // December: the accrual reverses; nothing else posted yet.
    const decIs = (await http.get(`/api/v1/reports/income-statement?companyId=${cid()}&from=2026-12-01&to=2026-12-31`).set(auth(u().auditor)).expect(200)).body;
    expect([decIs.compareFrom, decIs.compareTo]).toEqual(['2026-11-01', '2026-11-30']);
    expect(decIs.surplus).toEqual({ current: '3800.0000', comparative: '-4800.0000', variance: '8600.0000' });

    const ksm = (await http.get(`/api/v1/reports/income-statement?companyId=${cid()}&periodId=${nov()}&facilityId=${ctx.ref.facilities.ksm.id}`).set(auth(u().auditor)).expect(200)).body;
    expect(ksm.surplus.current).toBe('0.0000');
    expect(ksm.facility.name).toBeTruthy();

    const bs = (await http.get(`/api/v1/reports/balance-sheet?companyId=${cid()}&asOf=2026-11-30`).set(auth(u().auditor)).expect(200)).body;
    expect(bs.compareAsOf).toBe('2026-10-31');
    expect(bs.balanced).toBe(true);
    const rows = (type: string) => bs.sections.find((s: { type: string }) => s.type === type).rows.map((r: Record<string, string>) => [r.code, r.current]);
    expect(rows('ASSET')).toEqual([['1400', '160.0000']]);
    expect(rows('LIABILITY')).toEqual([['2000', '1160.0000'], ['2310', '3800.0000']]);
    expect(rows('EQUITY')).toEqual([['', '-4800.0000']]);
    expect(bs.totalAssets.current).toBe('160.0000');
    expect(bs.totalLiabilitiesAndEquity.current).toBe('160.0000');

    await http.get(`/api/v1/reports/balance-sheet?companyId=${cid()}`).set(auth(u().auditor)).expect(400);
    await http.get(`/api/v1/reports/income-statement?companyId=${cid()}`).set(auth(u().auditor)).expect(400);
    await http.get(`/api/v1/reports/income-statement?companyId=${cid()}&periodId=${nov()}`).set(auth(u().dpo)).expect(403);

    const pdf = await http.get(`/api/v1/reports/export?companyId=${cid()}&section=INCOME_STATEMENT&format=PDF&from=2026-11-01&to=2026-11-30`).set(auth(u().controller)).buffer(true).expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    const xlsx = await http.get(`/api/v1/reports/export?companyId=${cid()}&section=BALANCE_SHEET&format=XLSX&asOf=2026-11-30`).set(auth(u().controller)).buffer(true).expect(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
  });

  it('refuses a stale accrual: an invoice posted after preparation must be reflected before approval', async () => {
    // December: line 2 is invoiced on 2 December, so only the service line is still uninvoiced.
    await invoice([{ ref: '2', qty: '4', price: '200' }], '2026-12-02');
    const p = (await http.get(`/api/v1/close/accruals/preview?companyId=${cid()}&periodId=${dec()}`).set(auth(u().auditor)).expect(200)).body;
    expect(p.lines.map((l: Record<string, string>) => [l.lineRef, l.amount])).toEqual([['3', '3000.0000']]);
    const run = (await http.post('/api/v1/close/accruals').set(auth(u().maker)).send({ companyId: cid(), periodId: dec() }).expect(201)).body;
    await invoice([{ ref: '3', qty: '1', price: '3000' }], '2026-12-15');
    expect((await http.post(`/api/v1/close/accruals/${run.id}/approve`).set(auth(u().checker)).expect(409)).body.code).toBe('STALE_ACCRUAL');
    const rej = (await http.post(`/api/v1/close/accruals/${run.id}/reject`).set(auth(u().checker)).send({ reason: 'Invoice arrived; prepare again' }).expect(200)).body;
    expect(rej.status).toBe('REJECTED');
    expect((await http.post('/api/v1/close/accruals').set(auth(u().maker)).send({ companyId: cid(), periodId: dec() }).expect(422)).body.code).toBe('NOTHING_TO_ACCRUE');
    expect(item(await checklist(dec()), 'GRNI_ACCRUAL')).toMatchObject({ status: 'PASS', summary: 'Nothing received and not invoiced at the period end' });
    const list = (await http.get(`/api/v1/close/accruals?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body;
    expect(list.map((r: { runNo: string; status: string; periodCode: string }) => [r.runNo, r.status, r.periodCode])).toEqual([['ACR-000002', 'REJECTED', '2026-12'], ['ACR-000001', 'POSTED', '2026-11']]);
  });

  it('soft-closes once ready; a withdrawn sign-off or a control-account difference blocks the lock', async () => {
    const ap = (await http.get(`/api/v1/ap/reconciliation?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body;
    expect(ap.length).toBeGreaterThan(0);
    expect(ap.every((r: { difference: string }) => d(r.difference).isZero())).toBe(true);

    // The register is exercised in governance.int.spec.ts; here the controller accepts it with a reason (C4 allows that).
    await http.post(`/api/v1/close/periods/${nov()}/signoffs`).set(auth(u().controller)).send({ itemCode: 'BS_RECONCILIATIONS', reason: 'Register being set up this month; reconciliations held on file' }).expect(201);
    expect((await checklist(nov())).ready).toBe(true);
    const sc = await http.post(`/api/v1/periods/${nov()}/soft-close`).set(auth(u().controller)).send({}).expect(200);
    expect(sc.body.status).toBe('SOFT_CLOSED');

    const live = (await checklist(nov())).items.find((i: { code: string }) => i.code === 'AP_WAITING').signoff;
    await http.post(`/api/v1/close/signoffs/${live.id}/revoke`).set(auth(u().checker)).send({}).expect(403);
    await http.post(`/api/v1/close/signoffs/${live.id}/revoke`).set(auth(u().controller)).send({ reason: 'Approve the invoices first' }).expect(200);
    await http.post(`/api/v1/close/signoffs/${live.id}/revoke`).set(auth(u().controller)).send({}).expect(409);
    const lock = await http.post(`/api/v1/periods/${nov()}/lock`).set(auth(u().controller)).send({}).expect(409);
    expect(lock.body.details.items).toEqual(['AP_WAITING']);

    // Something posted straight to AP control (outside the sub-ledger) shows as a reconciliation difference.
    const journals = ctx.app.get(JournalsService);
    await ctx.prisma.tx((tx) =>
      journals.postSystemJournal(tx, u().controller.id, {
        companyId: cid(), facilityId: ctx.ref.facilities.nbo.id, journalDate: '2026-12-05', description: 'Direct creditor adjustment', idempotencyKey: `t-${randomUUID()}`, source: 'FINTRACK',
        lines: [
          { accountId: ctx.ref.accounts['6000'], currency: 'KES', debit: '500', credit: '0', facilityId: ctx.ref.facilities.nbo.id },
          { accountId: ctx.ref.accounts['2000'], currency: 'KES', debit: '0', credit: '500', facilityId: ctx.ref.facilities.nbo.id },
        ],
      }),
    );
    const c = await checklist(dec());
    expect(item(c, 'AP_RECONCILIATION')).toMatchObject({ status: 'EXCEPTION', count: 1 });
    expect(item(c, 'AP_RECONCILIATION').summary).toContain('2000 KES 500.00');
  });
});
