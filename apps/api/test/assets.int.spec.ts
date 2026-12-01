import request from 'supertest';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';

const SECRET = 'supply-test-secret';

/**
 * Fixed assets (Increment 19): categories, capitalisation from supplier invoice lines, work in progress and opening
 * balances (maker-checker), monthly depreciation runs, transfers between facilities, disposals with gain or loss,
 * the register, its reconciliation to the ledger, and the two new close checklist items.
 */
describe('Fixed assets (Increment 19)', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const per = (code: string) => ctx.ref.periods[code];
  const acct: Record<string, string> = {};
  let supplierRef = '';
  let poNo = '';
  let invoiceId = '';
  let buildings = '';
  const ids: Record<string, string> = {};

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
    if (status !== 'PROCESSED') throw new Error(`event ${String(env.event_type)} ${status}`);
  }
  const gl = async (id: string, opts: { to?: string; facilityId?: string } = {}) => {
    const lines = await ctx.prisma.journalLine.findMany({ where: { accountId: id, ...(opts.facilityId ? { facilityId: opts.facilityId } : {}), journal: { status: { in: ['POSTED', 'REVERSED'] }, ...(opts.to ? { journalDate: { lte: new Date(opts.to) } } : {}) } } });
    return lines.reduce((a, l) => a.plus(d(l.baseDebit.toString())).minus(d(l.baseCredit.toString())), d(0)).toFixed(2);
  };
  const checklist = async (pid: string) => (await http.get(`/api/v1/close/periods/${pid}/checklist`).set(auth(u().auditor)).expect(200)).body;
  const item = (c: { items: { code: string }[] }, code: string) => c.items.find((i) => i.code === code) as unknown as { status: string; summary: string; count: number; rows: { ref: string; amount?: string }[] };
  const capitalise = (who: { id: string; roles: unknown[] }, body: Record<string, unknown>) => http.post('/api/v1/assets').set(auth(who)).send({ companyId: cid(), ...body });

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
    Object.assign(acct, ctx.ref.accounts);
    for (const [code, name, nb] of [['1650', 'Capital Work in Progress', 'DEBIT'], ['1700', 'Buildings and Improvements', 'DEBIT'], ['1710', 'Accumulated Depreciation - Buildings', 'CREDIT']] as const) {
      acct[code] = (await ctx.prisma.account.create({ data: { companyId: cid(), code, name, type: 'ASSET', normalBalance: nb } })).id;
    }
    await ctx.prisma.accountMapping.create({ data: { companyId: cid(), mappingKey: 'AP_EXPENSE:CAPITAL_WORKS', accountId: acct['1650'] } });

    supplierRef = `SUP-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.supplier.approved', 'supplier', supplierRef, { supplier_id: supplierRef, code: supplierRef, name: `Medequip ${supplierRef}`, currency: 'KES', payment_terms_days: 30, withholding_rate: '0', payee_ref: `vault:${supplierRef}`, status: 'ACTIVE' }));
    poNo = `PO-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.po.approved', 'purchase_order', poNo, {
      po_number: poNo, supplier_id: supplierRef, currency: 'KES', order_date: '2026-11-01',
      lines: [
        { line_ref: '1', description: 'Infusion pump', qty: '2', unit_price: '60000', tax_rate: '0.16', expense_key: 'AP_EXPENSE:EQUIPMENT' },
        { line_ref: '2', description: 'Ward partitioning works', qty: '1', unit_price: '500000', tax_rate: '0.16', expense_key: 'AP_EXPENSE:CAPITAL_WORKS' },
      ],
    }));
    const g = `GRN-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.grn.accepted', 'goods_receipt', g, { grn_number: g, po_number: poNo, kind: 'GOODS', received_date: '2026-11-10', lines: [{ po_line_ref: '1', qty_accepted: '2' }, { po_line_ref: '2', qty_accepted: '1' }] }));
    const n = `INV-${randomUUID().slice(0, 6)}`;
    await deliver(envelope('supplytrack.invoice.received', 'supplier_invoice', n, {
      supplier_id: supplierRef, invoice_number: n, po_number: poNo, match_type: 'THREE_WAY', invoice_date: '2026-11-12', currency: 'KES', subtotal: '620000.0000', tax_amount: '99200.0000', total: '719200.0000',
      lines: [
        { po_line_ref: '1', description: 'Infusion pump', qty: '2', unit_price: '60000', tax_amount: '19200.0000' },
        { po_line_ref: '2', description: 'Ward partitioning works', qty: '1', unit_price: '500000', tax_amount: '80000.0000' },
      ],
    }));
    const inv = await ctx.prisma.apInvoice.findFirstOrThrow({ where: { companyId: cid(), invoiceNumber: n } });
    expect(inv.status).toBe('POSTED');
    invoiceId = inv.id;
  });
  afterAll(async () => ctx.app.close());

  it('keeps categories with their three accounts; only an approver creates them', async () => {
    const list = (await http.get(`/api/v1/assets/categories?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body;
    expect(list.map((c: { code: string }) => c.code)).toEqual(['MEDICAL_EQUIPMENT']);
    expect(list[0]).toMatchObject({ method: 'STRAIGHT_LINE', usefulLifeMonths: 60, costAccount: { code: '1600' }, accumAccount: { code: '1610' }, expenseAccount: { code: '6600' } });
    const body = { companyId: cid(), code: 'BUILDINGS', name: 'Buildings and improvements', costAccountId: acct['1700'], accumAccountId: acct['1710'], expenseAccountId: acct['6600'], usefulLifeMonths: 240 };
    await http.post('/api/v1/assets/categories').set(auth(u().maker)).send(body).expect(403);
    expect((await http.post('/api/v1/assets/categories').set(auth(u().checker)).send({ ...body, accumAccountId: acct['1700'] }).expect(422)).body.code).toBe('VALIDATION');
    expect((await http.post('/api/v1/assets/categories').set(auth(u().checker)).send({ ...body, expenseAccountId: acct['4000'] }).expect(422)).body.code).toBe('VALIDATION');
    expect((await http.post('/api/v1/assets/categories').set(auth(u().checker)).send({ ...body, method: 'REDUCING_BALANCE' }).expect(422)).body.code).toBe('VALIDATION');
    buildings = (await http.post('/api/v1/assets/categories').set(auth(u().checker)).send(body).expect(201)).body.id;
    expect((await http.post('/api/v1/assets/categories').set(auth(u().checker)).send(body).expect(409)).body.code).toBe('DUPLICATE');
    // Life and method can change for new assets; accounts never change.
    const upd = (await http.patch(`/api/v1/assets/categories/${buildings}`).set(auth(u().controller)).send({ usefulLifeMonths: 300 }).expect(200)).body;
    expect(upd.usefulLifeMonths).toBe(300);
    await http.patch(`/api/v1/assets/categories/${buildings}`).set(auth(u().controller)).send({ usefulLifeMonths: 240 }).expect(200);
  });

  it('capitalises supplier invoice lines on asset accounts, maker-checker, never more than the line', async () => {
    const cand = (await http.get(`/api/v1/assets/candidates?companyId=${cid()}`).set(auth(u().apOfficer)).expect(200)).body;
    expect(cand.map((c: Record<string, unknown>) => [c.lineNo, c.accountCode, c.remaining])).toEqual([[1, '1600', '120000.0000'], [2, '1650', '500000.0000']]);
    // The register is empty while the ledger holds 120,000 of equipment: the close checklist says so.
    const c0 = await checklist(per('2026-11'));
    expect(item(c0, 'ASSET_RECONCILIATION')).toMatchObject({ status: 'EXCEPTION' });
    expect(item(c0, 'ASSET_RECONCILIATION').summary).toContain('1600 120000.00');
    expect(item(c0, 'DEPRECIATION').status).toBe('PASS');

    const cat = ctx.ref.assetCategories.equipment.id;
    await capitalise(u().apOfficer, { categoryId: cat, source: 'AP_INVOICE', apInvoiceId: invoiceId, apInvoiceLineNo: 1, description: 'Infusion pump A', inServiceDate: '2026-11-16' }).expect(403);
    expect((await capitalise(u().maker, { categoryId: cat, source: 'AP_INVOICE', apInvoiceId: invoiceId, apInvoiceLineNo: 1, description: 'Infusion pump A', cost: '130000', inServiceDate: '2026-11-16' }).expect(422)).body.code).toBe('OVER_CAPITALISED');
    const a = (await capitalise(u().maker, { categoryId: cat, source: 'AP_INVOICE', apInvoiceId: invoiceId, apInvoiceLineNo: 1, description: 'Infusion pump A', tagNo: 'NBO-ICU-01', cost: '60000', inServiceDate: '2026-11-16' }).expect(201)).body;
    expect(a).toMatchObject({ status: 'DRAFT', source: 'AP_INVOICE', facilityId: ctx.ref.facilities.nbo.id, sourceAccountId: acct['1600'], cost: '60000' });
    expect(a.assetNo).toMatch(/^FA-\d{6}$/);
    await http.post(`/api/v1/assets/${a.id}/approve`).set(auth(u().maker)).expect(403);
    // A draft counts against the line: only 60,000 is left.
    expect((await capitalise(u().maker, { categoryId: cat, source: 'AP_INVOICE', apInvoiceId: invoiceId, apInvoiceLineNo: 1, description: 'Pump B', cost: '60000.01', inServiceDate: '2026-11-01' }).expect(422)).body.details.remaining).toBe('60000.0000');
    // Another accountant cannot approve either: approval needs asset:approve.
    await http.post(`/api/v1/assets/${a.id}/approve`).set(auth(u().feesAccountant)).expect(403);
    const ok = (await http.post(`/api/v1/assets/${a.id}/approve`).set(auth(u().checker)).expect(200)).body;
    // Already on 1600: no journal, and in the ledger from the invoice date.
    expect(ok).toMatchObject({ status: 'ACTIVE', journalId: null, postingDate: '2026-11-12T00:00:00.000Z' });
    await http.post(`/api/v1/assets/${a.id}/approve`).set(auth(u().controller)).expect(409);
    ids.A = a.id;

    // Default cost is what is left on the line.
    const b = (await capitalise(u().maker, { categoryId: cat, source: 'AP_INVOICE', apInvoiceId: invoiceId, apInvoiceLineNo: 1, description: 'Infusion pump B', inServiceDate: '2026-11-01' }).expect(201)).body;
    expect(b.cost).toBe('60000');
    await http.post(`/api/v1/assets/${b.id}/approve`).set(auth(u().controller)).expect(200);
    ids.B = b.id;
    const cand2 = (await http.get(`/api/v1/assets/candidates?companyId=${cid()}`).set(auth(u().maker)).expect(200)).body;
    expect(cand2.map((c: { lineNo: number }) => c.lineNo)).toEqual([2]);

    // Cancel by the maker, reject by an approver.
    const x = (await capitalise(u().maker, { categoryId: buildings, source: 'AP_INVOICE', apInvoiceId: invoiceId, apInvoiceLineNo: 2, description: 'Partitions (wrong)', cost: '1000', inServiceDate: '2026-11-30' }).expect(201)).body;
    expect((await http.post(`/api/v1/assets/${x.id}/reject`).set(auth(u().maker)).send({ reason: 'Typed the wrong amount' }).expect(200)).body.status).toBe('CANCELLED');
    const y = (await capitalise(u().maker, { categoryId: buildings, source: 'AP_INVOICE', apInvoiceId: invoiceId, apInvoiceLineNo: 2, description: 'Partitions (wrong)', cost: '1000', inServiceDate: '2026-11-30' }).expect(201)).body;
    expect((await http.post(`/api/v1/assets/${y.id}/reject`).set(auth(u().checker)).send({ reason: 'Reclassify from WIP instead' }).expect(200)).body.status).toBe('REJECTED');
    await http.post(`/api/v1/assets/${y.id}/reject`).set(auth(u().checker)).send({ reason: 'again' }).expect(409);
  });

  it('reclassifies work in progress and brings in opening assets, posting the capitalisation journals', async () => {
    const nbo = ctx.ref.facilities.nbo.id;
    expect((await capitalise(u().maker, { categoryId: buildings, source: 'RECLASS', sourceAccountId: acct['1650'], facilityId: nbo, description: 'Ward partitions', cost: '500000.01', inServiceDate: '2026-11-30' }).expect(422)).body.code).toBe('INSUFFICIENT_BALANCE');
    expect((await capitalise(u().maker, { categoryId: buildings, source: 'RECLASS', sourceAccountId: acct['1650'], facilityId: ctx.ref.facilities.ksm.id, description: 'Ward partitions', cost: '1', inServiceDate: '2026-11-30' }).expect(422)).body.code).toBe('INSUFFICIENT_BALANCE');
    expect((await capitalise(u().maker, { categoryId: buildings, source: 'RECLASS', sourceAccountId: acct['1610'], facilityId: nbo, description: 'Wrong account', cost: '1', inServiceDate: '2026-11-30' }).expect(422)).body.code).toBe('VALIDATION');
    const c = (await capitalise(u().maker, { categoryId: buildings, source: 'RECLASS', sourceAccountId: acct['1650'], facilityId: nbo, description: 'Ward partitions', cost: '500000', inServiceDate: '2026-11-30' }).expect(201)).body;
    // The same cost cannot also be capitalised from the invoice line once the reclassification is posted.
    const dup = (await capitalise(u().maker, { categoryId: buildings, source: 'AP_INVOICE', apInvoiceId: invoiceId, apInvoiceLineNo: 2, description: 'Partitions again', inServiceDate: '2026-11-30' }).expect(201)).body;
    const cap = (await http.post(`/api/v1/assets/${c.id}/approve`).set(auth(u().checker)).expect(200)).body;
    expect(cap.journalId).not.toBeNull();
    expect(await gl(acct['1650'])).toBe('0.00');
    expect(await gl(acct['1700'])).toBe('500000.00');
    expect((await http.post(`/api/v1/assets/${dup.id}/approve`).set(auth(u().checker)).expect(422)).body.code).toBe('INSUFFICIENT_BALANCE');
    await http.post(`/api/v1/assets/${dup.id}/reject`).set(auth(u().checker)).send({ reason: 'Already reclassified' }).expect(200);
    ids.C = c.id;

    // An ultrasound bought in January, brought in from the old system at 1 October with 9 months depreciated.
    const e = (await capitalise(u().maker, { categoryId: ctx.ref.assetCategories.equipment.id, source: 'OPENING', facilityId: nbo, description: 'Portable ultrasound', cost: '24000', openingAccumulated: '3600', inServiceDate: '2026-01-01', postingDate: '2026-10-01' }).expect(201)).body;
    expect(e).toMatchObject({ depreciatedTo: '2026-09-30T00:00:00.000Z', accumulatedDepreciation: '3600' });
    await http.post(`/api/v1/assets/${e.id}/approve`).set(auth(u().checker)).expect(200);
    const j = await ctx.prisma.journal.findFirstOrThrow({ where: { sourceEntityType: 'fixed_asset', sourceEntityId: e.id }, include: { lines: { include: { account: true } } } });
    expect(j.journalDate.toISOString().slice(0, 10)).toBe('2026-10-01');
    expect(j.lines.map((l) => [l.account.code, l.debit.toString(), l.credit.toString()]).sort()).toEqual([['1600', '24000', '0'], ['1610', '0', '3600'], ['3000', '0', '24000'], ['3000', '3600', '0']]);
    ids.E = e.id;

    const c1 = await checklist(per('2026-11'));
    expect(item(c1, 'ASSET_RECONCILIATION').status).toBe('PASS');
  });

  it('depreciates monthly by maker-checker: pro rata first month, catch-up, posted by facility and category', async () => {
    const c0 = await checklist(per('2026-11'));
    expect(item(c0, 'DEPRECIATION')).toMatchObject({ status: 'EXCEPTION', count: 4 });
    // A scrapping dated in December is asked for now; it cannot be approved until depreciation is posted to 30 November.
    const scrap = (await http.post(`/api/v1/assets/${ids.E}/disposals`).set(auth(u().maker)).send({ disposalDate: '2026-12-05', reason: 'Dropped and beyond repair' }).expect(201)).body;
    const owed = (await http.post(`/api/v1/assets/disposals/${scrap.id}/approve`).set(auth(u().checker)).expect(409)).body;
    expect(owed.code).toBe('DEPRECIATION_NOT_POSTED');
    expect(owed.details).toMatchObject({ through: '2026-11-30', amount: '800.00' });
    ids.scrap = scrap.id;

    const pv = (await http.get(`/api/v1/assets/depreciation/preview?companyId=${cid()}&periodId=${per('2026-11')}`).set(auth(u().auditor)).expect(200)).body;
    expect(pv.lines.map((l: Record<string, unknown>) => [l.description, l.fromDate, l.toDate, l.months, l.amount])).toEqual([
      ['Infusion pump A', '2026-11-16', '2026-11-30', 1, '500.0000'],
      ['Infusion pump B', '2026-11-01', '2026-11-30', 1, '1000.0000'],
      ['Ward partitions', '2026-11-30', '2026-11-30', 1, '69.4400'],
      ['Portable ultrasound', '2026-10-01', '2026-11-30', 2, '800.0000'],
    ]);
    expect(pv.totalBase).toBe('2369.4400');

    await http.post('/api/v1/assets/depreciation').set(auth(u().checker)).send({ companyId: cid(), periodId: per('2026-11') }).expect(403);
    const run = (await http.post('/api/v1/assets/depreciation').set(auth(u().maker)).send({ companyId: cid(), periodId: per('2026-11') }).expect(201)).body;
    expect(run.runNo).toMatch(/^DEP-\d{6}$/);
    expect((await http.post('/api/v1/assets/depreciation').set(auth(u().feesAccountant)).send({ companyId: cid(), periodId: per('2026-11') }).expect(409)).body.code).toBe('DUPLICATE');
    expect(item(await checklist(per('2026-11')), 'DEPRECIATION').summary).toContain(`${run.runNo} is waiting for approval`);
    expect((await http.post(`/api/v1/assets/depreciation/${run.id}/approve`).set(auth(u().maker)).expect(403)).body).toBeDefined();
    const posted = (await http.post(`/api/v1/assets/depreciation/${run.id}/approve`).set(auth(u().checker)).expect(200)).body;
    expect(posted.status).toBe('POSTED');
    const j = await ctx.prisma.journal.findUniqueOrThrow({ where: { id: posted.journalId }, include: { lines: { include: { account: true } } } });
    expect(j.journalDate.toISOString().slice(0, 10)).toBe('2026-11-30');
    expect(j.lines.map((l) => [l.account.code, l.debit.toFixed(2), l.credit.toFixed(2)]).sort()).toEqual([['1610', '0.00', '2300.00'], ['1710', '0.00', '69.44'], ['6600', '2300.00', '0.00'], ['6600', '69.44', '0.00']]);
    expect(await gl(acct['1610'])).toBe('-5900.00');

    const e = (await http.get(`/api/v1/assets/${ids.E}`).set(auth(u().auditor)).expect(200)).body;
    expect(e).toMatchObject({ accumulatedDepreciation: '4400', depreciatedTo: '2026-11-30', netBookValue: '19600.0000' });
    expect(e.depreciation).toHaveLength(1);
    expect(e.schedule[0]).toMatchObject({ month: '2026-12', amount: '400.00' });

    const c1 = await checklist(per('2026-11'));
    expect(item(c1, 'DEPRECIATION').status).toBe('PASS');
    expect(item(c1, 'DEPRECIATION').summary).toContain(run.runNo);
    expect(item(c1, 'ASSET_RECONCILIATION').status).toBe('PASS');
  });

  it('disposes with the gain or loss, maker-checker, and nothing charged in the disposal month', async () => {
    expect((await http.post(`/api/v1/assets/disposals/${ids.scrap}/approve`).set(auth(u().maker)).expect(403)).body).toBeDefined();
    const scrap = (await http.post(`/api/v1/assets/disposals/${ids.scrap}/approve`).set(auth(u().checker)).expect(200)).body;
    expect(scrap).toMatchObject({ status: 'POSTED', costAtDisposal: '24000', accumulatedAtDisposal: '4400', gainLoss: '-19600' });
    await http.post(`/api/v1/assets/${ids.E}/disposals`).set(auth(u().maker)).send({ disposalDate: '2026-12-10', reason: 'again' }).expect(409);

    expect((await http.post(`/api/v1/assets/${ids.A}/disposals`).set(auth(u().maker)).send({ disposalDate: '2026-11-30', proceeds: '50000', bankMappingKey: 'BANK:DEFAULT', reason: 'Sold' }).expect(409)).body.code).toBe('DEPRECIATED_PAST_DATE');
    expect((await http.post(`/api/v1/assets/${ids.A}/disposals`).set(auth(u().maker)).send({ disposalDate: '2026-12-20', proceeds: '50000', reason: 'Sold' }).expect(422)).body.code).toBe('VALIDATION');
    const sale = (await http.post(`/api/v1/assets/${ids.A}/disposals`).set(auth(u().maker)).send({ disposalDate: '2026-12-20', proceeds: '50000', bankMappingKey: 'BANK:DEFAULT', reason: 'Sold to a mission hospital after upgrade' }).expect(201)).body;
    expect((await http.post(`/api/v1/assets/${ids.A}/disposals`).set(auth(u().maker)).send({ disposalDate: '2026-12-21', reason: 'twice' }).expect(409)).body.code).toBe('DUPLICATE');
    const s = (await http.post(`/api/v1/assets/disposals/${sale.id}/approve`).set(auth(u().controller)).expect(200)).body;
    expect(s).toMatchObject({ gainLoss: '-9500' });
    const j = await ctx.prisma.journal.findUniqueOrThrow({ where: { id: s.journalId }, include: { lines: { include: { account: true } } } });
    expect(j.journalDate.toISOString().slice(0, 10)).toBe('2026-12-20');
    expect(j.lines.map((l) => [l.account.code, l.debit.toFixed(2), l.credit.toFixed(2)]).sort()).toEqual([['1000', '50000.00', '0.00'], ['1600', '0.00', '60000.00'], ['1610', '500.00', '0.00'], ['4970', '9500.00', '0.00']]);
    const a = (await http.get(`/api/v1/assets/${ids.A}`).set(auth(u().auditor)).expect(200)).body;
    expect(a).toMatchObject({ status: 'DISPOSED', disposedOn: '2026-12-20', schedule: [] });
    const list = (await http.get(`/api/v1/assets/disposals?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body;
    expect(list).toHaveLength(2);
  });

  it('transfers between facilities with the ledger, and a run prepared before a transfer goes stale', async () => {
    const ksm = ctx.ref.facilities.ksm.id;
    const nbo = ctx.ref.facilities.nbo.id;
    const run = (await http.post('/api/v1/assets/depreciation').set(auth(u().maker)).send({ companyId: cid(), periodId: per('2026-12') }).expect(201)).body;
    expect(run.lines.map((l: { assetNo: string }) => l.assetNo).length).toBe(2);
    await http.post(`/api/v1/assets/${ids.B}/transfer`).set(auth(u().maker)).send({ toFacilityId: ksm, transferDate: '2026-12-05', reason: 'Moved to the Kisumu ward' }).expect(403);
    expect((await http.post(`/api/v1/assets/${ids.B}/transfer`).set(auth(u().checker)).send({ toFacilityId: ksm, transferDate: '2026-11-29', reason: 'x y z' }).expect(409)).body.code).toBe('DEPRECIATED_PAST_DATE');
    const t = (await http.post(`/api/v1/assets/${ids.B}/transfer`).set(auth(u().checker)).send({ toFacilityId: ksm, transferDate: '2026-12-05', reason: 'Moved to the Kisumu ward' }).expect(201)).body;
    expect(t).toMatchObject({ cost: '60000', accumulated: '1000' });
    expect(await gl(acct['1600'], { facilityId: ksm })).toBe('60000.00');
    expect(await gl(acct['1610'], { facilityId: ksm })).toBe('-1000.00');
    // Both remaining Nairobi pieces of equipment were disposed of in December.
    expect(await gl(acct['1600'], { facilityId: nbo })).toBe('0.00');

    expect((await http.post(`/api/v1/assets/depreciation/${run.id}/approve`).set(auth(u().checker)).expect(409)).body.code).toBe('STALE_DEPRECIATION');
    expect((await http.post(`/api/v1/assets/depreciation/${run.id}/reject`).set(auth(u().checker)).send({ reason: 'Pump B moved to Kisumu' }).expect(200)).body.status).toBe('REJECTED');
    const run2 = (await http.post('/api/v1/assets/depreciation').set(auth(u().maker)).send({ companyId: cid(), periodId: per('2026-12') }).expect(201)).body;
    await http.post(`/api/v1/assets/depreciation/${run2.id}/approve`).set(auth(u().checker)).expect(200);
    expect(await gl(acct['6600'], { facilityId: ksm })).toBe('1000.00');
    expect(await gl(acct['1610'], { facilityId: ksm })).toBe('-2000.00');
    const b = (await http.get(`/api/v1/assets/${ids.B}`).set(auth(u().auditor)).expect(200)).body;
    expect(b.transfers[0]).toMatchObject({ from: { code: ctx.ref.facilities.nbo.code }, to: { code: ctx.ref.facilities.ksm.code } });
    expect(b.depreciation.map((x: { facility: string; amount: string }) => [x.facility, x.amount])).toEqual([[ctx.ref.facilities.nbo.code, '1000'], [ctx.ref.facilities.ksm.code, '1000']]);
  });

  it('reports the register at a date and reconciles it to the ledger; exports as a pack section', async () => {
    const nov = (await http.get(`/api/v1/assets/register?companyId=${cid()}&asOf=2026-11-30`).set(auth(u().auditor)).expect(200)).body;
    expect(nov.rows.map((r: { description: string }) => r.description).sort()).toEqual(['Infusion pump A', 'Infusion pump B', 'Portable ultrasound', 'Ward partitions']);
    expect(nov.totals).toMatchObject({ cost: '644000.0000', accumulated: '5969.4400' });
    const decR = (await http.get(`/api/v1/assets/register?companyId=${cid()}&asOf=2026-12-31`).set(auth(u().auditor)).expect(200)).body;
    expect(decR.rows.map((r: { description: string }) => r.description).sort()).toEqual(['Infusion pump B', 'Ward partitions']);
    const ksmOnly = (await http.get(`/api/v1/assets/register?companyId=${cid()}&asOf=2026-12-31&facilityId=${ctx.ref.facilities.ksm.id}`).set(auth(u().auditor)).expect(200)).body;
    expect(ksmOnly.rows).toHaveLength(1);
    const rec = (await http.get(`/api/v1/assets/reconciliation?companyId=${cid()}&asOf=2026-12-31`).set(auth(u().auditor)).expect(200)).body;
    expect(rec.map((r: Record<string, string>) => [r.code, r.kind, r.difference])).toEqual([['1600', 'COST', '0.0000'], ['1610', 'ACCUMULATED', '0.0000'], ['1700', 'COST', '0.0000'], ['1710', 'ACCUMULATED', '0.0000']]);
    const dec = await checklist(per('2026-12'));
    expect(item(dec, 'DEPRECIATION').status).toBe('PASS');
    expect(item(dec, 'ASSET_RECONCILIATION').status).toBe('PASS');

    // A manual posting to the cost account breaks the reconciliation.
    const j = await http.post('/api/v1/journals').set(auth(u().maker)).set('Idempotency-Key', randomUUID()).send({ companyId: cid(), journalDate: '2026-12-15', description: 'Stray equipment posting', lines: [{ accountId: acct['1600'], currency: 'KES', debit: '1500.00', credit: '0', facilityId: ctx.ref.facilities.nbo.id }, { accountId: acct['6000'], currency: 'KES', debit: '0', credit: '1500.00', facilityId: ctx.ref.facilities.nbo.id }] });
    expect(j.status).toBe(201);
    const jid = j.body.journal.id;
    await http.post(`/api/v1/journals/${jid}/validate`).set(auth(u().maker)).expect(200);
    await http.post(`/api/v1/journals/${jid}/approve`).set(auth(u().checker)).expect(200);
    await http.post(`/api/v1/journals/${jid}/post`).set(auth(u().checker)).expect(200);
    const dec2 = await checklist(per('2026-12'));
    expect(item(dec2, 'ASSET_RECONCILIATION')).toMatchObject({ status: 'EXCEPTION' });
    expect(item(dec2, 'ASSET_RECONCILIATION').rows[0]).toMatchObject({ ref: '1600', amount: '1500.0000' });

    const xlsx = await http.get(`/api/v1/reports/export?companyId=${cid()}&section=ASSET_REGISTER&format=XLSX&asOf=2026-12-31`).set(auth(u().controller)).buffer(true).expect(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    await http.get(`/api/v1/reports/export?companyId=${cid()}&section=ASSET_REGISTER&format=PDF&asOf=2026-12-31`).set(auth(u().controller)).buffer(true).expect(200);
    await http.get(`/api/v1/assets?companyId=${cid()}`).set(auth(u().arOfficer)).expect(403);
    const all = (await http.get(`/api/v1/assets?companyId=${cid()}&status=ACTIVE`).set(auth(u().apOfficer)).expect(200)).body;
    expect(all.map((a: { description: string }) => a.description).sort()).toEqual(['Infusion pump B', 'Ward partitions']);
  });
});
