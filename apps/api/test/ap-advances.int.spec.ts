import request from 'supertest';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';

const SECRET = 'supply-test-secret';

describe('AP prepayments, retention release and purchase returns (Increment 17)', () => {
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

  // ── event helpers ──
  function envelope(eventType: string, entityType: string, entityId: string, payload: Record<string, unknown>, version = 1) {
    return {
      source_system: 'SUPPLYTRACK',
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
    const s = signedEvent(env, SECRET);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    const status = await inbox.process(r.body.id);
    return { inboxId: r.body.id as string, status };
  }

  async function supplier(opts: { wht?: string; status?: 'ACTIVE' | 'BLOCKED' } = {}) {
    const sid = `SUP-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.supplier.approved', 'supplier', sid, { supplier_id: sid, code: sid, name: `Supplier ${sid}`, currency: 'KES', payment_terms_days: 30, withholding_rate: opts.wht ?? '0', payee_ref: `vault:${sid}`, status: opts.status ?? 'ACTIVE' }));
    return ctx.prisma.supplier.findFirstOrThrow({ where: { sourceSupplierId: sid } });
  }
  async function po(supplierRef: string, lines: { ref: string; qty: string; price: string; tax?: string }[]) {
    const poNo = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.po.approved', 'purchase_order', poNo, {
      po_number: poNo, supplier_id: supplierRef, currency: 'KES', order_date: '2026-11-01',
      lines: lines.map((l) => ({ line_ref: l.ref, description: `Item ${l.ref}`, qty: l.qty, unit_price: l.price, tax_rate: l.tax ?? '0.16', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' })),
    }));
    return poNo;
  }
  async function grn(poNo: string, lines: { ref: string; qty: string }[]) {
    const g = `GRN-${randomUUID().slice(0, 6)}`;
    return deliver(envelope('supplytrack.grn.accepted', 'goods_receipt', g, { grn_number: g, po_number: poNo, received_date: '2026-11-03', lines: lines.map((l) => ({ po_line_ref: l.ref, qty_accepted: l.qty })) }));
  }
  function invoicePayload(supplierRef: string, poNo: string | undefined, number: string, lines: { ref?: string; qty: string; price: string; taxRate?: number; tax?: string; expense?: string }[], extra: Record<string, unknown> = {}) {
    const ls = lines.map((l) => {
      const net = d(l.qty).mul(d(l.price));
      const tax = l.tax ?? net.mul(l.taxRate ?? 0.16).toFixed(4);
      return { po_line_ref: l.ref, description: 'line', qty: l.qty, unit_price: l.price, tax_amount: tax, expense_key: l.expense, net };
    });
    const subtotal = ls.reduce((a, l) => a.plus(l.net), d(0));
    const tax = ls.reduce((a, l) => a.plus(d(l.tax_amount)), d(0));
    return {
      supplier_id: supplierRef, invoice_number: number, po_number: poNo, match_type: poNo ? 'THREE_WAY' : 'NON_PO', invoice_date: '2026-11-05', currency: 'KES',
      subtotal: subtotal.toFixed(4), tax_amount: tax.toFixed(4), total: subtotal.plus(tax).toFixed(4),
      lines: ls.map(({ net: _n, ...rest }) => rest),
      ...extra,
    };
  }
  async function invoice(payload: Record<string, unknown>, entityId = `SINV-${randomUUID().slice(0, 8)}`) {
    const res = await deliver(envelope('supplytrack.invoice.received', 'supplier_invoice', entityId, payload));
    const inv = await ctx.prisma.apInvoice.findFirst({ where: { sourceEntityId: entityId }, include: { exceptions: true } });
    return { ...res, inv, entityId };
  }
  async function journalLines(journalId: string) {
    return ctx.prisma.journalLine.findMany({ where: { journalId }, include: { account: true }, orderBy: { lineNo: 'asc' } });
  }
  async function scenario(opts: { wht?: string; qty?: string; price?: string; received?: string } = {}) {
    const s = await supplier({ wht: opts.wht });
    const poNo = await po(s.sourceSupplierId, [{ ref: '1', qty: '100', price: '50' }]);
    await grn(poNo, [{ ref: '1', qty: opts.received ?? '100' }]);
    const r = await invoice(invoicePayload(s.sourceSupplierId, poNo, `INV-${randomUUID().slice(0, 5)}`, [{ ref: '1', qty: opts.qty ?? '100', price: opts.price ?? '50' }]));
    return { s, poNo, ...r };
  }

  function payRun(invoiceId: string, amount: string, preparer = ctx.ref.users.apOfficer) {
    return http.post('/api/v1/ap/payment-runs').set(auth(preparer)).send({ companyId: ctx.ref.company.id, paymentDate: '2026-11-25', currency: 'KES', items: [{ invoiceId, amount }] });
  }
  async function releaseRun(runId: string) {
    await http.post(`/api/v1/ap/payment-runs/${runId}/approve`).set(auth(ctx.ref.users.checker)).expect(200);
    const ex = await http.post(`/api/v1/ap/payment-runs/${runId}/execute`).set(auth(ctx.ref.users.treasury)).expect(200);
    return ex.body.instructions as { itemId: string; amount: string }[];
  }
  const result = (itemId: string, body: Record<string, unknown>) => http.post(`/api/v1/ap/payment-items/${itemId}/result`).set(auth(ctx.ref.users.treasury)).send(body);

  async function returnGoods(poNo: string, lines: { ref: string; qty: string }[]) {
    const r = `RTN-${randomUUID().slice(0, 6)}`;
    const res = await deliver(envelope('supplytrack.return.dispatched', 'purchase_return', r, { return_number: r, po_number: poNo, return_date: '2026-11-10', reason: 'Damaged in transit', lines: lines.map((l) => ({ po_line_ref: l.ref, qty_returned: l.qty })) }));
    return { ...res, ret: await ctx.prisma.goodsReturn.findFirst({ where: { returnNumber: r } }) };
  }
  async function paid(invoiceId: string, amount: string) {
    const run = await payRun(invoiceId, amount).expect(201);
    const [item] = await releaseRun(run.body.id);
    await result(item.itemId, { status: 'PAID', bankReference: `FT-${randomUUID().slice(0, 4)}` }).expect(200);
    return item.itemId;
  }
  const raise = (s: { id: string }, body: Record<string, unknown> = {}) =>
    http.post('/api/v1/ap/prepayments').set(auth(ctx.ref.users.apOfficer)).send({ companyId: ctx.ref.company.id, facilityId: ctx.ref.facilities.nbo.id, supplierId: s.id, currency: 'KES', subtotal: '2000.00', purpose: 'Deposit on order per contract', ...body });

  // ── prepayments ──
  it('raises, approves (maker-checker), pays and applies a supplier prepayment; balances agree with the ledger', async () => {
    const s = await supplier();
    const poNo = await po(s.sourceSupplierId, [{ ref: '1', qty: '100', price: '50' }]);
    const p = await raise(s, { poNumber: poNo }).expect(201);
    expect(p.body).toMatchObject({ kind: 'PREPAYMENT', status: 'DRAFT', total: '2000', matchType: 'TWO_WAY' });
    expect(p.body.invoiceNumber).toMatch(/^ADV-\d{6}$/);

    // Not payable before approval; the preparer cannot approve; an approver posts it.
    expect((await payRun(p.body.id, '2000.00').expect(409)).body.code).toBe('NOT_PAYABLE');
    await http.post(`/api/v1/ap/prepayments/${p.body.id}/approve`).set(auth(ctx.ref.users.apOfficer)).expect(403);
    const ok = await http.post(`/api/v1/ap/prepayments/${p.body.id}/approve`).set(auth(ctx.ref.users.checker)).expect(200);
    expect(ok.body.status).toBe('POSTED');
    const postJ = await journalLines(ok.body.journalId);
    expect(postJ.map((l) => [l.account.code, l.debit.toString(), l.credit.toString()])).toEqual([['1510', '2000', '0'], ['2000', '0', '2000']]);

    // Applying before it is paid is refused.
    await grn(poNo, [{ ref: '1', qty: '100' }]);
    const inv = (await invoice(invoicePayload(s.sourceSupplierId, poNo, `INV-${randomUUID().slice(0, 5)}`, [{ ref: '1', qty: '100', price: '50' }]))).inv!;
    expect(inv.status).toBe('POSTED');
    const early = await http.post(`/api/v1/ap/prepayments/${p.body.id}/apply`).set(auth(ctx.ref.users.apOfficer)).send({ invoiceId: inv.id, amount: '100.00' }).expect(409);
    expect(early.body.code).toBe('PREPAYMENT_NOT_AVAILABLE');

    // Paid through an ordinary payment run.
    await paid(p.body.id, '2000.00');
    const avail = await http.get(`/api/v1/ap/invoices/${inv.id}/available-prepayments`).set(auth(ctx.ref.users.apOfficer)).expect(200);
    expect(avail.body.map((x: { id: string; available: string }) => [x.id, x.available])).toEqual([[p.body.id, '2000.0000']]);

    // Apply 1,500 of it; more than what is left is refused.
    const ap1 = await http.post(`/api/v1/ap/prepayments/${p.body.id}/apply`).set(auth(ctx.ref.users.apOfficer)).send({ invoiceId: inv.id, amount: '1500.00' }).expect(200);
    expect(ap1.body).toMatchObject({ available: '500.0000', prepaymentApplied: '1500' });
    const over = await http.post(`/api/v1/ap/prepayments/${p.body.id}/apply`).set(auth(ctx.ref.users.apOfficer)).send({ invoiceId: inv.id, amount: '500.01' }).expect(409);
    expect(over.body.code).toBe('PREPAYMENT_NOT_AVAILABLE');
    const app = ap1.body.applications[0];
    expect((await journalLines(app.journalId)).map((l) => [l.account.code, l.debit.toString(), l.credit.toString()])).toEqual([['2000', '1500', '0'], ['1510', '0', '1500']]);
    let cur = await ctx.prisma.apInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect([cur.status, cur.amountSettled.toString()]).toEqual(['PARTIALLY_SETTLED', '1500']);
    expect((await payRun(inv.id, '4300.01').expect(409)).body.details.payable).toBe('4300.0000');

    // The bank returning the prepayment payment is refused while it is applied.
    const item = await ctx.prisma.paymentRunItem.findFirstOrThrow({ where: { invoiceId: p.body.id, status: 'PAID' } });
    expect((await result(item.id, { status: 'FAILED', reason: 'Returned' }).expect(409)).body.code).toBe('PREPAYMENT_APPLIED');

    // Undo: not by the person who applied it; an approver reverses it.
    await http.post(`/api/v1/ap/prepayment-applications/${app.id}/undo`).set(auth(ctx.ref.users.apOfficer)).send({ note: 'Wrong invoice' }).expect(403);
    const undone = await http.post(`/api/v1/ap/prepayment-applications/${app.id}/undo`).set(auth(ctx.ref.users.checker)).send({ note: 'Wrong invoice' }).expect(200);
    expect(undone.body.available).toBe('2000.0000');
    cur = await ctx.prisma.apInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect([cur.status, cur.amountSettled.toString()]).toEqual(['POSTED', '0']);
    expect((await ctx.prisma.journal.findUniqueOrThrow({ where: { id: app.journalId } })).status).toBe('REVERSED');

    // Apply in full again and pay the rest; the supplier statement closes at zero.
    await http.post(`/api/v1/ap/prepayments/${p.body.id}/apply`).set(auth(ctx.ref.users.apOfficer)).send({ invoiceId: inv.id, amount: '2000.00' }).expect(200);
    await paid(inv.id, '3800.00');
    cur = await ctx.prisma.apInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect(cur.status).toBe('SETTLED');
    const stmt = await http.get(`/api/v1/ap/suppliers/${s.id}/statement`).set(auth(ctx.ref.users.apOfficer)).expect(200);
    expect(stmt.body.closingBalance).toBe('0.0000');
    expect(stmt.body.lines.map((l: { type: string }) => l.type)).toContain('PREPAYMENT_APPLIED');
  });

  it('checks prepayment inputs: PO of another supplier, blocked supplier, and rejection', async () => {
    const s = await supplier();
    const other = await supplier();
    const poOther = await po(other.sourceSupplierId, [{ ref: '1', qty: '1', price: '10' }]);
    expect((await raise(s, { poNumber: poOther }).expect(422)).body.code).toBe('PO_SUPPLIER_MISMATCH');
    const blocked = await supplier({ status: 'BLOCKED' });
    expect((await raise(blocked).expect(409)).body.code).toBe('SUPPLIER_BLOCKED');
    const p = await raise(s).expect(201);
    expect(p.body.matchType).toBe('NON_PO');
    await http.post(`/api/v1/ap/prepayments/${p.body.id}/reject`).set(auth(ctx.ref.users.checker)).send({ note: 'No contract clause for a deposit' }).expect(200);
    await http.post(`/api/v1/ap/prepayments/${p.body.id}/approve`).set(auth(ctx.ref.users.checker)).expect(409);
    const list = await http.get(`/api/v1/ap/prepayments?companyId=${ctx.ref.company.id}&supplierId=${s.id}`).set(auth(ctx.ref.users.apOfficer)).expect(200);
    expect(list.body.map((x: { status: string }) => x.status)).toEqual(['REVERSED']);
  });

  it('withholds tax on a prepayment when it is paid, and keeps the invoice withholding exact overall', async () => {
    const s = await supplier({ wht: '0.05' });
    const p = await raise(s, { subtotal: '1000.00', taxAmount: '160.00' }).expect(201);
    expect(p.body.withholdingAmount).toBe('50');
    await http.post(`/api/v1/ap/prepayments/${p.body.id}/approve`).set(auth(ctx.ref.users.checker)).expect(200);
    const itemId = await paid(p.body.id, '1160.00');
    const item = await ctx.prisma.paymentRunItem.findUniqueOrThrow({ where: { id: itemId } });
    expect([item.withholding.toString(), item.netPaid.toString()]).toEqual(['50', '1110']);
  });

  // ── retention ──
  it('releases retention only through a separate approver, and only up to what is held', async () => {
    const s = await supplier();
    const poNo = await po(s.sourceSupplierId, [{ ref: '1', qty: '100', price: '50' }]);
    await grn(poNo, [{ ref: '1', qty: '100' }]);
    const inv = (await invoice(invoicePayload(s.sourceSupplierId, poNo, `INV-${randomUUID().slice(0, 5)}`, [{ ref: '1', qty: '100', price: '50' }], { retention_amount: '580.0000' }))).inv!;
    expect((await payRun(inv.id, '5800.00').expect(409)).body.details.payable).toBe('5220.0000');

    const held = await http.get(`/api/v1/ap/retention?companyId=${ctx.ref.company.id}`).set(auth(ctx.ref.users.apOfficer)).expect(200);
    expect(held.body.find((r: { id: string }) => r.id === inv.id)).toMatchObject({ retention: '580.0000', held: '580.0000', requested: '0.0000' });

    const tooMuch = await http.post(`/api/v1/ap/invoices/${inv.id}/retention-releases`).set(auth(ctx.ref.users.apOfficer)).send({ amount: '580.01', reason: 'Defects period ended' }).expect(409);
    expect(tooMuch.body.code).toBe('OVER_RELEASE');
    const r1 = await http.post(`/api/v1/ap/invoices/${inv.id}/retention-releases`).set(auth(ctx.ref.users.apOfficer)).send({ amount: '300.00', reason: 'Half released at commissioning' }).expect(201);
    // A second request cannot exceed what is left once the first is counted.
    await http.post(`/api/v1/ap/invoices/${inv.id}/retention-releases`).set(auth(ctx.ref.users.apOfficer)).send({ amount: '280.01', reason: 'Rest' }).expect(409);
    await http.post(`/api/v1/ap/retention-releases/${r1.body.id}/decide`).set(auth(ctx.ref.users.apOfficer)).send({ decision: 'APPROVED' }).expect(403);
    await http.post(`/api/v1/ap/retention-releases/${r1.body.id}/decide`).set(auth(ctx.ref.users.checker)).send({ decision: 'APPROVED', note: 'Commissioning certificate seen' }).expect(200);
    expect((await payRun(inv.id, '5800.00').expect(409)).body.details.payable).toBe('5520.0000');

    const r2 = await http.post(`/api/v1/ap/invoices/${inv.id}/retention-releases`).set(auth(ctx.ref.users.apOfficer)).send({ amount: '280.00', reason: 'Defects period ended' }).expect(201);
    await http.post(`/api/v1/ap/retention-releases/${r2.body.id}/decide`).set(auth(ctx.ref.users.checker)).send({ decision: 'REJECTED' }).expect(422);
    await http.post(`/api/v1/ap/retention-releases/${r2.body.id}/decide`).set(auth(ctx.ref.users.checker)).send({ decision: 'REJECTED', note: 'Defects still open' }).expect(200);
    const cur = await ctx.prisma.apInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect([cur.retentionAmount.toString(), cur.retentionReleased.toString()]).toEqual(['580', '300']);
    const due = await http.get(`/api/v1/ap/due?companyId=${ctx.ref.company.id}&asOf=2026-12-31`).set(auth(ctx.ref.users.apOfficer)).expect(200);
    expect(due.body.find((r: { id: string }) => r.id === inv.id)).toMatchObject({ retention: '280.0000', payable: '5520.0000' });
  });

  // ── purchase returns ──
  it('a return of goods not yet invoiced only lowers the received quantity', async () => {
    const s = await supplier();
    const poNo = await po(s.sourceSupplierId, [{ ref: '1', qty: '100', price: '50' }]);
    await grn(poNo, [{ ref: '1', qty: '100' }]);
    const { status, ret } = await returnGoods(poNo, [{ ref: '1', qty: '10' }]);
    expect(status).toBe('PROCESSED');
    expect(ret).toMatchObject({ status: 'NOT_INVOICED', heldInvoiceIds: [] });
    expect(ret!.creditExpected.toString()).toBe('0');
    const line = await ctx.prisma.purchaseOrderLine.findFirstOrThrow({ where: { po: { poNumber: poNo } } });
    expect(line.qtyReceived.toString()).toBe('90');
    // 3-way matching now sees 90 received: invoicing 100 is an exception.
    const r = await invoice(invoicePayload(s.sourceSupplierId, poNo, `INV-${randomUUID().slice(0, 5)}`, [{ ref: '1', qty: '100', price: '50' }]));
    expect(r.inv!.matchStatus).toBe('EXCEPTION');
    // Returning more than was received is refused (dead-letter, nothing changes).
    expect((await returnGoods(poNo, [{ ref: '1', qty: '91' }])).status).toBe('DEAD_LETTER');
  });

  it('a return of invoiced goods holds the invoice until the supplier credit note posts', async () => {
    const s = await supplier();
    const poNo = await po(s.sourceSupplierId, [{ ref: '1', qty: '100', price: '50' }]);
    await grn(poNo, [{ ref: '1', qty: '100' }]);
    const inv = (await invoice(invoicePayload(s.sourceSupplierId, poNo, `INV-${randomUUID().slice(0, 5)}`, [{ ref: '1', qty: '100', price: '50' }]))).inv!;
    const { ret } = await returnGoods(poNo, [{ ref: '1', qty: '10' }]);
    expect(ret).toMatchObject({ status: 'AWAITING_CREDIT', heldInvoiceIds: [inv.id] });
    expect(ret!.creditExpected.toString()).toBe('580');
    expect((await ctx.prisma.apInvoice.findUniqueOrThrow({ where: { id: inv.id } })).controlState).toBe('ON_HOLD');
    expect((await payRun(inv.id, '100.00').expect(409)).body.code).toBe('NOT_PAYABLE');

    const list = await http.get(`/api/v1/ap/returns?companyId=${ctx.ref.company.id}&status=AWAITING_CREDIT`).set(auth(ctx.ref.users.apOfficer)).expect(200);
    expect(list.body.find((r: { id: string }) => r.id === ret!.id).heldInvoices.map((i: { invoiceNumber: string }) => i.invoiceNumber)).toEqual([inv.invoiceNumber]);

    const cn = await invoice(invoicePayload(s.sourceSupplierId, undefined, `CN-${inv.invoiceNumber}`, [{ qty: '10', price: '50', expense: 'AP_EXPENSE:MEDICAL_SUPPLIES' }], { kind: 'CREDIT_NOTE', credits_invoice_number: inv.invoiceNumber, match_type: 'TWO_WAY' }));
    expect(cn.inv!.status).toBe('SETTLED');
    const after = await ctx.prisma.goodsReturn.findUniqueOrThrow({ where: { id: ret!.id } });
    expect([after.status, after.creditNoteId]).toEqual(['CREDITED', cn.inv!.id]);
    const cur = await ctx.prisma.apInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect([cur.controlState, cur.amountSettled.toString()]).toEqual(['NONE', '580']);
    const line = await ctx.prisma.purchaseOrderLine.findFirstOrThrow({ where: { po: { poNumber: poNo } } });
    expect([line.qtyReceived.toString(), line.qtyInvoiced.toString()]).toEqual(['90', '90']);
    await payRun(inv.id, '5220.00').expect(201);
  });

  it('an approver can close a return without a credit note, which lifts the hold', async () => {
    const s = await supplier();
    const poNo = await po(s.sourceSupplierId, [{ ref: '1', qty: '100', price: '50' }]);
    await grn(poNo, [{ ref: '1', qty: '100' }]);
    const inv = (await invoice(invoicePayload(s.sourceSupplierId, poNo, `INV-${randomUUID().slice(0, 5)}`, [{ ref: '1', qty: '100', price: '50' }]))).inv!;
    const a = (await returnGoods(poNo, [{ ref: '1', qty: '5' }])).ret!;
    const b = (await returnGoods(poNo, [{ ref: '1', qty: '5' }])).ret!;
    expect(a.heldInvoiceIds).toEqual([inv.id]);
    expect(b.heldInvoiceIds).toEqual([]); // already held by the first return
    await http.post(`/api/v1/ap/returns/${a.id}/close`).set(auth(ctx.ref.users.apOfficer)).send({ note: 'Supplier replaced the goods' }).expect(403);
    const closed = await http.post(`/api/v1/ap/returns/${a.id}/close`).set(auth(ctx.ref.users.checker)).send({ note: 'Supplier replaced the goods' }).expect(200);
    expect(closed.body.status).toBe('CLOSED');
    expect((await ctx.prisma.apInvoice.findUniqueOrThrow({ where: { id: inv.id } })).controlState).toBe('NONE');
    await http.post(`/api/v1/ap/returns/${a.id}/close`).set(auth(ctx.ref.users.checker)).send({ note: 'again' }).expect(409);
  });

  it('keeps AP control equal to open payables and supplier advances equal to unapplied paid prepayments', async () => {
    const sum = async (code: string, sign: 1 | -1) => {
      const lines = await ctx.prisma.journalLine.findMany({ where: { accountId: ctx.ref.accounts[code], journal: { status: { in: ['POSTED', 'REVERSED'] } } } });
      return lines.reduce((a, l) => a.plus(d(l.debit.toString()).minus(d(l.credit.toString())).mul(sign)), d(0));
    };
    const docs = await ctx.prisma.apInvoice.findMany({ where: { companyId: ctx.ref.company.id, status: { in: ['POSTED', 'PARTIALLY_SETTLED', 'SETTLED'] } } });
    const open = docs.reduce((a, i) => a.plus(d(i.total.toString()).minus(d(i.amountSettled.toString())).mul(i.kind === 'CREDIT_NOTE' ? -1 : 1)), d(0));
    expect((await sum('2000', -1)).toFixed(4)).toBe(open.toFixed(4));
    const adv = docs.filter((i) => i.kind === 'PREPAYMENT').reduce((a, i) => a.plus(d(i.total.toString()).minus(d(i.prepaymentApplied.toString()))), d(0));
    expect((await sum('1510', 1)).toFixed(4)).toBe(adv.toFixed(4));
  });
});
