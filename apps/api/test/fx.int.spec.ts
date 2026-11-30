import request from 'supertest';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, invoiceEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';

/**
 * Increment 12: exchange-rate register, foreign-currency receivables and payables with realised differences,
 * cross-currency transfers and period-end revaluation. Cases run in order and share one company.
 */
describe('Multi-currency and FX', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const acc = (code: string) => ctx.ref.accounts[code];

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
  });
  afterAll(async () => ctx.app.close());

  function envelope(source: string, eventType: string, entityType: string, entityId: string, payload: Record<string, unknown>) {
    return {
      source_system: source, event_type: eventType, source_entity_type: entityType, source_entity_id: entityId, event_id: randomUUID(), source_version: 1,
      occurred_at: new Date().toISOString(), facility_id: ctx.ref.facilities.nbo.externalId, correlation_id: `corr-${entityId}`, payload: { company_code: ctx.ref.company.code, ...payload },
    };
  }
  async function deliver(env: Record<string, unknown>, secret?: string) {
    const s = signedEvent(env, secret);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    const status = await inbox.process(r.body.id);
    const ev = await ctx.prisma.inboxEvent.findUniqueOrThrow({ where: { id: r.body.id } });
    return { status, error: ev.lastError };
  }
  const lines = (journalId: string) => ctx.prisma.journalLine.findMany({ where: { journalId }, include: { account: true }, orderBy: { lineNo: 'asc' } });
  const view = (ls: Awaited<ReturnType<typeof lines>>) => ls.map((l) => [l.account.code, l.currency, d(l.debit).toFixed(2), d(l.credit).toFixed(2), d(l.baseDebit).toFixed(2), d(l.baseCredit).toFixed(2)]);
  async function balance(code: string, currency: string) {
    const r = await ctx.prisma.$queryRaw<{ f: string | null; b: string | null }[]>`
      SELECT sum(jl.debit - jl.credit)::text AS f, sum(jl.base_debit - jl.base_credit)::text AS b
        FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
       WHERE jl.account_id = ${acc(code)}::uuid AND jl.currency = ${currency} AND j.status IN ('POSTED', 'REVERSED')`;
    return { foreign: d(r[0].f ?? 0).toFixed(2), base: d(r[0].b ?? 0).toFixed(2) };
  }

  // ── rates ──
  it('keeps a maker-checker register of daily rates, entered by hand or imported', async () => {
    const r1 = await http.post('/api/v1/fx/rates').set(auth(u().maker)).send({ companyId: cid(), currency: 'usd', rateDate: '2026-11-02', rate: '128.50' }).expect(201);
    expect(r1.body).toMatchObject({ currency: 'USD', status: 'DRAFT', source: 'MANUAL' });
    await http.post('/api/v1/fx/rates').set(auth(u().maker)).send({ companyId: cid(), currency: 'USD', rateDate: '2026-11-02', rate: '128.55' }).expect(409); // one pending per day
    await http.post('/api/v1/fx/rates').set(auth(u().maker)).send({ companyId: cid(), currency: 'KES', rateDate: '2026-11-02', rate: '1' }).expect(422); // base currency
    await http.post('/api/v1/fx/rates').set(auth(u().arOfficer)).send({ companyId: cid(), currency: 'USD', rateDate: '2026-11-03', rate: '1' }).expect(403);
    // the person who entered a rate cannot approve it, and an unapproved rate is never used
    await http.post('/api/v1/fx/rates/approve').set(auth(u().maker)).send({ companyId: cid(), ids: [r1.body.id] }).expect(403);
    const missing = await http.get(`/api/v1/fx/rates/lookup?companyId=${cid()}&currency=USD&date=2026-11-04`).set(auth(u().auditor)).expect(422);
    expect(missing.body.code).toBe('FX_RATE_MISSING');
    await http.post('/api/v1/fx/rates/approve').set(auth(u().checker)).send({ companyId: cid(), ids: [r1.body.id] }).expect(200);

    const csv = 'Date,Currency,Mean,Buy,Sell\n20/11/2026,US DOLLAR,130.0000,129.9,130.1\n30/11/2026,US DOLLAR,131.0000,130.9,131.1\n30/11/2026,EURO,140.00,139.9,140.1\n30/11/2026,KES,1,1,1\n';
    const imp = await http.post('/api/v1/fx/rates/import').set(auth(u().treasury)).send({ companyId: cid(), csv }).expect(201);
    expect(imp.body).toMatchObject({ created: 3, skipped: 0, ignoredBaseCurrency: 1 });
    await http.post('/api/v1/fx/rates/import').set(auth(u().treasury)).send({ companyId: cid(), csv: 'date,currency,rate\n2026-11-31,USD,1\n' }).expect(422);
    await http.post('/api/v1/fx/rates/approve').set(auth(u().controller)).send({ companyId: cid(), ids: imp.body.rates.map((r: { id: string }) => r.id) }).expect(200);

    // a posting takes the latest approved rate on or before its date, at most FX_RATE_MAX_AGE_DAYS (7) old
    const l1 = await http.get(`/api/v1/fx/rates/lookup?companyId=${cid()}&currency=USD&date=2026-11-08`).set(auth(u().auditor)).expect(200);
    expect(l1.body).toMatchObject({ rateDate: '2026-11-02' });
    expect(d(l1.body.rate).toFixed(2)).toBe('128.50');
    await http.get(`/api/v1/fx/rates/lookup?companyId=${cid()}&currency=USD&date=2026-11-10`).set(auth(u().auditor)).expect(422);

    // a corrected rate supersedes the approved one when it is itself approved
    const fix = await http.post('/api/v1/fx/rates').set(auth(u().maker)).send({ companyId: cid(), currency: 'EUR', rateDate: '2026-11-30', rate: '140.25' }).expect(201);
    await http.post('/api/v1/fx/rates').set(auth(u().maker)).send({ companyId: cid(), currency: 'USD', rateDate: '2026-11-30', rate: '131' }).expect(409); // unchanged
    await http.post('/api/v1/fx/rates/approve').set(auth(u().checker)).send({ companyId: cid(), ids: [fix.body.id] }).expect(200);
    const eur = (await http.get(`/api/v1/fx/rates?companyId=${cid()}&currency=EUR`).set(auth(u().auditor)).expect(200)).body as { status: string; rate: string }[];
    expect(eur.map((r) => [r.status, d(r.rate).toFixed(2)]).sort()).toEqual([['APPROVED', '140.25'], ['SUPERSEDED', '140.00']]);
    const latest = (await http.get(`/api/v1/fx/rates/latest?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body;
    expect(latest.rates.map((r: { currency: string; rateDate: string }) => [r.currency, r.rateDate])).toEqual([['EUR', '2026-11-30'], ['USD', '2026-11-30']]);
  });

  it('converts foreign-currency manual journals at the register rate, and refuses them without one', async () => {
    const body = (date: string) => ({ companyId: cid(), journalDate: date, description: 'USD accrual', lines: [
      { accountId: acc('1500'), currency: 'USD', debit: '100.00', credit: '0' },
      { accountId: acc('2300'), currency: 'USD', debit: '0', credit: '100.00' },
    ] });
    const ok = await http.post('/api/v1/journals').set({ ...auth(u().maker), 'idempotency-key': randomUUID() }).send(body('2026-11-03')).expect(201);
    expect(view([...ok.body.journal.lines].sort((a: { lineNo: number }, b: { lineNo: number }) => a.lineNo - b.lineNo).map((l: object) => ({ ...l, account: { code: '' } })) as Parameters<typeof view>[0])).toEqual([
      ['', 'USD', '100.00', '0.00', '12850.00', '0.00'],
      ['', 'USD', '0.00', '100.00', '0.00', '12850.00'],
    ]);
    const no = await http.post('/api/v1/journals').set({ ...auth(u().maker), 'idempotency-key': randomUUID() }).send(body('2026-10-15')).expect(422);
    expect(no.body.code).toBe('FX_RATE_MISSING');
  });

  // ── receivables ──
  let usdInvoice = '';
  it('books a USD invoice at the invoice-date rate and realises the difference when the payer pays', async () => {
    const env = invoiceEvent(ctx.ref, { currency: 'USD', date: '2026-11-02', debtorType: 'PRIVATE_INSURER', payerCode: 'AAR', amounts: ['1000.00'] });
    expect(await deliver(env)).toMatchObject({ status: 'PROCESSED' });
    usdInvoice = env.payload.invoice_number as string;
    const inv = await ctx.prisma.arInvoice.findFirstOrThrow({ where: { companyId: cid(), invoiceNumber: usdInvoice }, include: { items: true } });
    expect(d(inv.fxRate).toFixed(2)).toBe('128.50');
    expect(d(inv.items[0].fxRate).toFixed(2)).toBe('128.50');
    expect(view(await lines(inv.journalId!))).toEqual([
      ['1110', 'USD', '1000.00', '0.00', '128500.00', '0.00'],
      ['4000', 'USD', '0.00', '1000.00', '0.00', '128500.00'],
    ]);

    // the payer pays USD 1,000 on 20 November at 130.00: cash lands in the USD account, the debtor clears at 128.50
    const rem = await http.post('/api/v1/ar/remittances').set(auth(u().arOfficer)).send({
      companyId: cid(), payerId: ctx.ref.payers.AAR, reference: `AAR-USD-${randomUUID().slice(0, 6)}`, receivedDate: '2026-11-20', currency: 'USD', amount: '1000.00',
      lines: [{ invoiceNumber: usdInvoice, amount: '1000.00' }],
    }).expect(201);
    expect(rem.body).toMatchObject({ status: 'ALLOCATED', bankMappingKey: 'BANK:USD' });
    expect(d(rem.body.fxRate).toFixed(2)).toBe('130.00');
    expect(view(await lines(rem.body.journalId))).toEqual([
      ['1020', 'USD', '1000.00', '0.00', '130000.00', '0.00'],
      ['2400', 'USD', '0.00', '1000.00', '0.00', '130000.00'],
    ]);
    expect(view(await lines(rem.body.allocations[0].journalId))).toEqual([
      ['2400', 'USD', '1000.00', '0.00', '130000.00', '0.00'],
      ['1110', 'USD', '0.00', '1000.00', '0.00', '128500.00'],
      ['4950', 'KES', '0.00', '0.00', '0.00', '1500.00'],
    ]);
    // both the debtor and unapplied cash are cleared in USD and in KES
    expect(await balance('1110', 'USD')).toEqual({ foreign: '0.00', base: '0.00' });
    expect(await balance('2400', 'USD')).toEqual({ foreign: '0.00', base: '0.00' });

    // a USD remittance cannot pay a KES invoice
    const kes = invoiceEvent(ctx.ref, { date: '2026-11-02', debtorType: 'PRIVATE_INSURER', payerCode: 'AAR', amounts: ['500.00'] });
    await deliver(kes);
    const kesItem = await ctx.prisma.arItem.findFirstOrThrow({ where: { companyId: cid(), invoice: { invoiceNumber: kes.payload.invoice_number as string } } });
    const rem2 = await http.post('/api/v1/ar/remittances').set(auth(u().arOfficer)).send({ companyId: cid(), payerId: ctx.ref.payers.AAR, reference: `AAR-USD-${randomUUID().slice(0, 6)}`, receivedDate: '2026-11-20', currency: 'USD', amount: '10.00', lines: [] }).expect(201);
    const bad = await http.post(`/api/v1/ar/remittances/${rem2.body.id}/allocations`).set(auth(u().arOfficer)).send({ allocations: [{ itemId: kesItem.id, amount: '5.00' }] }).expect(422);
    expect(bad.body.code).toBe('CURRENCY_MISMATCH');

    // the control reconciliation compares each currency in its own terms; the USD 10 unapplied shows on its own row
    const recon = (await http.get(`/api/v1/ar/reconciliation?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body as { code: string; currency: string; difference: string; glBalance: string }[];
    for (const r of recon) expect({ code: r.code, currency: r.currency, difference: r.difference }).toEqual({ code: r.code, currency: r.currency, difference: '0.0000' });
    expect(recon.find((r) => r.code === '2400' && r.currency === 'USD')?.glBalance).toBe('-10.0000');
    const summary = (await http.get(`/api/v1/ar/summary?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body;
    expect(summary.currency).toBe('KES');
  });

  it('retries a foreign-currency invoice until a rate for its date is approved', async () => {
    const env = invoiceEvent(ctx.ref, { currency: 'USD', date: '2026-10-01', debtorType: 'PRIVATE_INSURER', payerCode: 'AAR', amounts: ['10.00'] });
    const res = await deliver(env);
    expect(res.status).not.toBe('PROCESSED');
    expect(res.error).toMatch(/No approved USD rate/);
    expect(await ctx.prisma.arInvoice.count({ where: { companyId: cid(), invoiceNumber: env.payload.invoice_number as string } })).toBe(0);
  });

  // ── payables ──
  it('books a USD supplier invoice at its date and realises the difference when it is paid', async () => {
    const SECRET = 'supply-test-secret';
    const sid = `SUP-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('SUPPLYTRACK', 'supplytrack.supplier.approved', 'supplier', sid, { supplier_id: sid, code: sid, name: `Supplier ${sid}`, currency: 'USD', payment_terms_days: 30, withholding_rate: '0', payee_ref: `vault:${sid}`, status: 'ACTIVE' }), SECRET);
    const poNo = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('SUPPLYTRACK', 'supplytrack.po.approved', 'purchase_order', poNo, { po_number: poNo, supplier_id: sid, currency: 'USD', order_date: '2026-11-01', lines: [{ line_ref: '1', description: 'Imported reagent', qty: '10', unit_price: '50', tax_rate: '0', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }] }), SECRET);
    const g = `GRN-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('SUPPLYTRACK', 'supplytrack.grn.accepted', 'goods_receipt', g, { grn_number: g, po_number: poNo, received_date: '2026-11-03', lines: [{ po_line_ref: '1', qty_accepted: '10' }] }), SECRET);
    const eid = `SINV-${randomUUID().slice(0, 8)}`;
    const r = await deliver(envelope('SUPPLYTRACK', 'supplytrack.invoice.received', 'supplier_invoice', eid, {
      supplier_id: sid, invoice_number: `USD-${randomUUID().slice(0, 5)}`, po_number: poNo, match_type: 'THREE_WAY', invoice_date: '2026-11-05', currency: 'USD',
      subtotal: '500.0000', tax_amount: '0.0000', total: '500.0000', lines: [{ po_line_ref: '1', description: 'line', qty: '10', unit_price: '50', tax_amount: '0' }],
    }), SECRET);
    expect(r.status).toBe('PROCESSED');
    const inv = await ctx.prisma.apInvoice.findFirstOrThrow({ where: { sourceEntityId: eid } });
    expect(inv.status).toBe('POSTED');
    expect(d(inv.fxRate).toFixed(2)).toBe('128.50');
    expect(view(await lines(inv.journalId!))).toEqual([
      ['6000', 'USD', '500.00', '0.00', '64250.00', '0.00'],
      ['2000', 'USD', '0.00', '500.00', '0.00', '64250.00'],
    ]);

    const run = await http.post('/api/v1/ap/payment-runs').set(auth(u().apOfficer)).send({ companyId: cid(), paymentDate: '2026-11-25', currency: 'USD', items: [{ invoiceId: inv.id, amount: '500.00' }] }).expect(201);
    expect(run.body.bankMappingKey).toBe('BANK:USD');
    await http.post(`/api/v1/ap/payment-runs/${run.body.id}/approve`).set(auth(u().checker)).expect(200);
    const ex = await http.post(`/api/v1/ap/payment-runs/${run.body.id}/execute`).set(auth(u().treasury)).expect(200);
    await http.post(`/api/v1/ap/payment-items/${ex.body.instructions[0].itemId}/result`).set(auth(u().treasury)).send({ status: 'PAID', bankReference: 'SWIFT-001' }).expect(200);
    const item = await ctx.prisma.paymentRunItem.findUniqueOrThrow({ where: { id: ex.body.instructions[0].itemId } });
    // paid on 25 November at 130.00 (the 20 November rate): USD 500 costs KES 65,000 against KES 64,250 booked
    expect(view(await lines(item.journalId!))).toEqual([
      ['2000', 'USD', '500.00', '0.00', '64250.00', '0.00'],
      ['1020', 'USD', '0.00', '500.00', '0.00', '65000.00'],
      ['4950', 'KES', '0.00', '0.00', '750.00', '0.00'],
    ]);
    expect(await balance('2000', 'USD')).toEqual({ foreign: '0.00', base: '0.00' });
  });

  // ── cash ──
  let usdBank = '';
  let kesBank = '';
  it('transfers between accounts in different currencies, realising the dealing difference', async () => {
    usdBank = (await http.post('/api/v1/cash/bank-accounts').set(auth(u().controller)).send({ companyId: cid(), accountId: acc('1020'), code: 'EQ-USD', name: 'Equity Bank USD account', currency: 'USD' }).expect(201)).body.id;
    kesBank = (await http.post('/api/v1/cash/bank-accounts').set(auth(u().controller)).send({ companyId: cid(), accountId: acc('1000'), code: 'EQ-KES', name: 'Equity Bank KES account' }).expect(201)).body.id;
    const base = { companyId: cid(), fromBankAccountId: usdBank, toBankAccountId: kesBank, transferDate: '2026-11-20', amount: '200.00' };
    await http.post('/api/v1/cash/transfers').set(auth(u().treasury)).send({ ...base, reference: 'FXDEAL-0' }).expect(422); // amount received is required
    const t = await http.post('/api/v1/cash/transfers').set(auth(u().treasury)).send({ ...base, toAmount: '26200.00', reference: 'FXDEAL-1' }).expect(201);
    const ok = await http.post(`/api/v1/cash/transfers/${t.body.id}/approve`).set(auth(u().checker)).expect(200);
    expect(view(await lines(ok.body.journalId))).toEqual([
      ['1000', 'KES', '26200.00', '0.00', '26200.00', '0.00'],
      ['1990', 'KES', '0.00', '26200.00', '0.00', '26200.00'],
      ['1990', 'USD', '200.00', '0.00', '26200.00', '0.00'],
      ['1020', 'USD', '0.00', '200.00', '0.00', '26000.00'],
      ['4950', 'KES', '0.00', '0.00', '0.00', '200.00'],
    ]);
    // clearing only joins the two legs: it is zero in base
    const clearing = await ctx.prisma.journalLine.aggregate({ where: { accountId: acc('1990') }, _sum: { baseDebit: true, baseCredit: true } });
    expect(d(clearing._sum.baseDebit).minus(d(clearing._sum.baseCredit)).toFixed(2)).toBe('0.00');
  });

  // ── revaluation ──
  it('revalues foreign-currency balances at month end with maker-checker, and reverses the next day', async () => {
    // USD account: +1,000 (130.00) +10 (130.00) -500 (130.00) -200 (130.00) = USD 310 booked at KES 40,300; at 131.00 = 40,610
    const ex = (await http.get(`/api/v1/fx/exposure?companyId=${cid()}&asOf=2026-11-30`).set(auth(u().auditor)).expect(200)).body;
    const usd = ex.lines.find((l: { accountCode: string }) => l.accountCode === '1020');
    expect([d(usd.foreignBalance).toFixed(2), d(usd.bookBase).toFixed(2), d(usd.revaluedBase).toFixed(2), d(usd.difference).toFixed(2)]).toEqual(['310.00', '40300.00', '40610.00', '310.00']);
    // unapplied USD 10 at 130.00 is a liability: it loses 10 at 131.00
    const unapplied = ex.lines.find((l: { accountCode: string }) => l.accountCode === '2400');
    expect(d(unapplied.difference).toFixed(2)).toBe('-10.00');
    // settled debtors and creditors carry nothing; non-monetary accounts (prepayments, accruals) are not revalued
    expect(ex.lines.map((l: { accountCode: string }) => l.accountCode).sort()).toEqual(['1020', '2400']);
    expect(ex.netDifference).toBe('300.00');

    await http.post('/api/v1/fx/revaluations').set(auth(u().auditor)).send({ companyId: cid(), asOfDate: '2026-11-30' }).expect(403);
    const draft = await http.post('/api/v1/fx/revaluations').set(auth(u().maker)).send({ companyId: cid(), asOfDate: '2026-11-30' }).expect(201);
    expect(draft.body).toMatchObject({ status: 'DRAFT' });
    expect(d(draft.body.netDifference).toFixed(2)).toBe('300.00');
    await http.post('/api/v1/fx/revaluations').set(auth(u().maker)).send({ companyId: cid(), asOfDate: '2026-11-30' }).expect(409);
    await http.post(`/api/v1/fx/revaluations/${draft.body.id}/approve`).set(auth(u().maker)).expect(403);

    // a USD movement after preparation makes the draft stale
    const t = await http.post('/api/v1/cash/transfers').set(auth(u().treasury)).send({ companyId: cid(), fromBankAccountId: kesBank, toBankAccountId: usdBank, transferDate: '2026-11-30', amount: '13100.00', toAmount: '100.00', reference: 'FXDEAL-2' }).expect(201);
    await http.post(`/api/v1/cash/transfers/${t.body.id}/approve`).set(auth(u().checker)).expect(200);
    const stale = await http.post(`/api/v1/fx/revaluations/${draft.body.id}/approve`).set(auth(u().checker)).expect(409);
    expect(stale.body.code).toBe('STALE_REVALUATION');
    await http.post(`/api/v1/fx/revaluations/${draft.body.id}/reject`).set(auth(u().checker)).send({ reason: 'Prepared before the last deal' }).expect(200);

    const again = await http.post('/api/v1/fx/revaluations').set(auth(u().maker)).send({ companyId: cid(), asOfDate: '2026-11-30' }).expect(201);
    const posted = await http.post(`/api/v1/fx/revaluations/${again.body.id}/approve`).set(auth(u().checker)).expect(200);
    expect(posted.body.status).toBe('POSTED');
    const full = (await http.get(`/api/v1/fx/revaluations/${again.body.id}`).set(auth(u().auditor)).expect(200)).body;
    expect(full.journal.journalDate.slice(0, 10)).toBe('2026-11-30');
    expect(full.reversalJournal.journalDate.slice(0, 10)).toBe('2026-12-01');
    expect(view(await lines(posted.body.journalId))).toEqual([
      ['1020', 'USD', '0.00', '0.00', '310.00', '0.00'],
      ['4960', 'KES', '0.00', '0.00', '0.00', '310.00'],
      ['2400', 'USD', '0.00', '0.00', '0.00', '10.00'],
      ['4960', 'KES', '0.00', '0.00', '10.00', '0.00'],
    ]);
    // at the month end the balances now stand at the closing rate; the next day they are back at booking rates
    const after = (await http.get(`/api/v1/fx/exposure?companyId=${cid()}&asOf=2026-11-30`).set(auth(u().auditor)).expect(200)).body;
    expect(after.netDifference).toBe('0.00');
    const next = (await http.get(`/api/v1/fx/exposure?companyId=${cid()}&asOf=2026-12-01`).set(auth(u().auditor)).expect(200)).body;
    expect(next.netDifference).toBe('300.00');
    expect(await balance('4960', 'KES')).toEqual({ foreign: '0.00', base: '0.00' });
  });
});
