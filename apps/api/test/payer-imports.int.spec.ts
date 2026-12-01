import request from 'supertest';
import ExcelJS from 'exceljs';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, invoiceEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';

describe('Payer files: remittance and claim status uploads from SHA and insurers', () => {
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

  function envelope(eventType: string, entityType: string, entityId: string, payload: Record<string, unknown>, version = 1) {
    return {
      source_system: 'CLINITRACK', event_type: eventType, source_entity_type: entityType, source_entity_id: entityId, event_id: randomUUID(), source_version: version,
      occurred_at: new Date().toISOString(), facility_id: ctx.ref.facilities.nbo.externalId, correlation_id: `corr-${entityId}`, payload: { company_code: ctx.ref.company.code, ...payload },
    };
  }
  async function deliver(env: Record<string, unknown>) {
    const s = signedEvent(env);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    expect(await inbox.process(r.body.id)).toBe('PROCESSED');
  }
  /** An SHA invoice with a claim over all its lines. */
  async function claimed(amounts: string[], payer = 'SHA') {
    const env = invoiceEvent(ctx.ref, { date: '2026-11-02', amounts, debtorType: payer === 'SHA' ? 'SHA' : 'PRIVATE_INSURER', payerCode: payer });
    await deliver(env);
    const number = env.payload.invoice_number as string;
    const claimNo = `CLM-${randomUUID().slice(0, 8)}`;
    await deliver(envelope('clinitrack.claim.submitted', 'claim', claimNo, { claim_number: claimNo, payer_code: payer, invoice_number: number, submitted_date: '2026-11-03', lines: amounts.map((a, i) => ({ line_id: `${number}-L${i + 1}`, amount: a })) }));
    return { number, claimNo };
  }
  async function adjudicate(number: string, claimNo: string, lines: { approved: string; rejected?: string }[]) {
    await deliver(envelope('clinitrack.claim.adjudicated', 'claim', claimNo, { claim_number: claimNo, adjudicated_date: '2026-11-10', lines: lines.map((l, i) => ({ line_id: `${number}-L${i + 1}`, approved_amount: l.approved, rejected_amount: l.rejected ?? '0' })) }, 2));
  }
  const upload = (who: { id: string; roles: unknown[] }, kind: 'REMITTANCE' | 'CLAIM_STATUS', fileName: string, content: Buffer | string, payer = 'SHA', extra: Record<string, unknown> = {}) =>
    http.post('/api/v1/ar/imports').set(auth(who)).send({ companyId: ctx.ref.company.id, payerId: ctx.ref.payers[payer], kind, fileName, content: Buffer.from(content).toString('base64'), ...extra });
  const claim = (no: string) => ctx.prisma.claim.findFirstOrThrow({ where: { companyId: ctx.ref.company.id, claimNumber: no }, include: { lines: { orderBy: { claimedAmount: 'desc' } } } });
  async function xlsx(rows: (string | number | Date | null)[][]) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    rows.forEach((r) => ws.addRow(r));
    return Buffer.from(await wb.xlsx.writeBuffer());
  }
  async function expectReconciled() {
    const r = await http.get(`/api/v1/ar/reconciliation?companyId=${ctx.ref.company.id}`).set(auth(ctx.ref.users.auditor)).expect(200);
    for (const row of r.body) expect({ code: row.code, difference: row.difference }).toEqual({ code: row.code, difference: '0.0000' });
  }

  it('serves CSV and Excel templates that read back cleanly', async () => {
    const csv = await http.get('/api/v1/ar/imports/template?kind=REMITTANCE&format=CSV').set(auth(ctx.ref.users.arOfficer)).expect(200);
    expect(csv.headers['content-disposition']).toContain('fintrack-remittance-template.csv');
    expect(csv.text.split('\r\n')[0]).toBe('﻿Payment reference,Payment date,Currency,Invoice number,Claim number,Line ID,Amount claimed,Amount approved,Amount rejected,Amount paid,Reason code,Reason');
    const x = await http.get('/api/v1/ar/imports/template?kind=CLAIM_STATUS&format=XLSX').set(auth(ctx.ref.users.claimsOfficer)).buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (c: Buffer) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); }).expect(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Claim status', 'Notes']);
    // The Excel template, uploaded as it is, has no format errors; its example claims are simply not found.
    const up = await upload(ctx.ref.users.claimsOfficer, 'CLAIM_STATUS', 'template.xlsx', x.body).expect(201);
    expect(up.body).toMatchObject({ format: 'XLSX', rowCount: 2, errorCount: 0, warningCount: 2 });
    expect(up.body.lines[0].message).toContain('not found');
    await http.post(`/api/v1/ar/imports/${up.body.id}/cancel`).set(auth(ctx.ref.users.claimsOfficer)).expect(200);
    await http.get('/api/v1/ar/imports/template?kind=OTHER').set(auth(ctx.ref.users.arOfficer)).expect(400);
  });

  it('an SHA remittance advice: previewed on upload, applied by a second person, with decisions, matching and unapplied cash', async () => {
    const a = await claimed(['6000.00', '4000.00']); // undecided: the advice carries the decision
    const b = await claimed(['3000.00']); // decided earlier through CliniTrack
    await adjudicate(b.number, b.claimNo, [{ approved: '3000.00' }]);
    const ref = `SHA-EFT-${randomUUID().slice(0, 6)}`;
    const csv = [
      'SOCIAL HEALTH AUTHORITY',
      'Provider payment advice',
      'EFT No,Value Date,Patient Name,Member No,Claim ID,Provider Invoice No,Amount Claimed,Amount Disallowed,Net Paid,Rejection Reason',
      `${ref},28/11/2026,Jane Doe,SHA-0001,${a.claimNo},${a.number},"10,000.00","1,500.00","8,500.00",Above SHA tariff`,
      `${ref},28/11/2026,John Doe,SHA-0002,${b.claimNo},${b.number},3000,0,3000,`,
      `${ref},28/11/2026,Mary Doe,SHA-0003,CLM-NOT-OURS,INV-NOT-OURS,700,0,700,`,
      ',,,,,Total,"13,700.00","1,500.00","12,200.00",',
    ].join('\r\n');
    const before = await ctx.prisma.remittance.count({ where: { companyId: ctx.ref.company.id } });
    const up = await upload(ctx.ref.users.arOfficer, 'REMITTANCE', 'sha-advice-nov.csv', csv).expect(201);
    expect(up.body).toMatchObject({ status: 'DRAFT', format: 'CSV', headerRow: 3, rowCount: 3, errorCount: 0, warningCount: 1, totalPaid: '12200', ignored: ['Patient Name', 'Member No'] });
    expect(up.body.importNo).toMatch(/^UPL-\d{6}$/);
    const [l1, l2, l3] = up.body.lines;
    expect(l1).toMatchObject({ rowNo: 4, check: 'OK', expectedApplied: '8500', rejectedAmount: '1500', paidAmount: '8500' });
    expect(l1.message).toContain(`Records claim ${a.claimNo} as partially approved`);
    expect(l2).toMatchObject({ check: 'OK', expectedApplied: '3000' });
    expect(l3).toMatchObject({ check: 'WARNING', expectedApplied: '0' });
    expect(l3.message).toContain('INV-NOT-OURS not found');
    // Nothing posts on upload, and patient details are never kept.
    expect(await ctx.prisma.remittance.count({ where: { companyId: ctx.ref.company.id } })).toBe(before);
    const stored = JSON.stringify(await ctx.prisma.payerImportLine.findMany({ where: { importId: up.body.id } }));
    expect(stored).not.toContain('Jane');
    expect(stored).not.toContain('SHA-0001');

    // Maker-checker, and the same file cannot be uploaded twice.
    await http.post(`/api/v1/ar/imports/${up.body.id}/apply`).set(auth(ctx.ref.users.arOfficer)).expect(403);
    await upload(ctx.ref.users.debtOfficer, 'REMITTANCE', 'again.csv', csv).expect(409);
    await http.post(`/api/v1/ar/imports/${up.body.id}/apply`).set(auth(ctx.ref.users.claimsOfficer)).expect(403); // no ar:manage

    const ap = await http.post(`/api/v1/ar/imports/${up.body.id}/apply`).set(auth(ctx.ref.users.debtManager)).expect(200);
    expect(ap.body).toMatchObject({ status: 'APPLIED', decidedByName: 'James Debt Manager', result: { claimsDecided: 1, applied: '11500.0000', unapplied: '700.0000' } });
    expect(ap.body.lines.map((l: { outcome: string; appliedAmount: string }) => `${l.outcome}:${l.appliedAmount}`)).toEqual(['APPLIED:8500', 'APPLIED:3000', 'UNAPPLIED:0']);
    const rem = await ctx.prisma.remittance.findFirstOrThrow({ where: { companyId: ctx.ref.company.id, reference: ref }, include: { lines: true } });
    expect(rem).toMatchObject({ status: 'PARTIALLY_ALLOCATED', currency: 'KES', bankMappingKey: 'BANK:DEFAULT' });
    expect(d(rem.amount.toString()).toFixed(2)).toBe('12200.00');
    expect(d(rem.amountAllocated.toString()).toFixed(2)).toBe('11500.00');
    expect(rem.receivedDate.toISOString().slice(0, 10)).toBe('2026-11-28');

    // Claim A now carries SHA's decision, spread over its lines (approved first); the rejected 1,500 stays open.
    const ca = await claim(a.claimNo);
    expect(ca).toMatchObject({ status: 'PARTIALLY_APPROVED' });
    expect(ca.lines.map((l) => `${l.claimedAmount}:${l.approvedAmount}:${l.rejectedAmount}:${l.status}`)).toEqual(['6000:6000:0:APPROVED', '4000:2500:1500:PARTIALLY_APPROVED']);
    expect(ca.rejectedAt?.toISOString().slice(0, 10)).toBe('2026-11-28');
    const view = await http.get(`/api/v1/ar/claims/${ca.id}`).set(auth(ctx.ref.users.claimsOfficer)).expect(200);
    expect(view.body).toMatchObject({ settled: '8500.0000', open: '1500.0000' });
    expect(await ctx.prisma.outboxEvent.count({ where: { aggregateId: ca.id, eventType: 'fintrack.claim.adjudicated' } })).toBe(1);
    expect((await claim(b.claimNo)).status).toBe('APPROVED');
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { entityId: up.body.id, action: 'AR_PAYER_FILE_APPLIED' } });
    expect(audit.actorId).toBe(ctx.ref.users.debtManager.id);
    await expectReconciled();

    // Applying twice is impossible; a second file naming the same payment is flagged and would skip it.
    await http.post(`/api/v1/ar/imports/${up.body.id}/apply`).set(auth(ctx.ref.users.claimsManager)).expect(409);
    const again = await upload(ctx.ref.users.arOfficer, 'REMITTANCE', 'resent.csv', `Payment reference,Payment date,Invoice number,Amount paid\r\n${ref},2026-11-28,${a.number},10\r\n`).expect(201);
    expect(again.body.lines[0]).toMatchObject({ check: 'WARNING' });
    expect(again.body.lines[0].message).toContain('already recorded');
    const ap2 = await http.post(`/api/v1/ar/imports/${again.body.id}/apply`).set(auth(ctx.ref.users.debtManager)).expect(200);
    expect(ap2.body.lines[0].outcome).toBe('SKIPPED');
    expect(await ctx.prisma.remittance.count({ where: { companyId: ctx.ref.company.id, reference: ref } })).toBe(1);
  });

  it('rows in error block the whole file until it is fixed; the uploader cancels, another person rejects', async () => {
    const a = await claimed(['1000.00'], 'AAR');
    const bad = await xlsx([
      ['Payment reference', 'Payment date', 'Invoice number', 'Amount approved', 'Amount paid'],
      ['AAR-1', new Date('2026-11-29T00:00:00Z'), a.number, 1000, 1000],
      ['AAR-1', new Date('2026-11-30T00:00:00Z'), 'INV-OTHER', 100, 60],
      ['AAR-3', '2026-11-30', 'INV-Y', 50, 60],
      ['AAR-2', 'not a date', 'INV-X', null, -5],
    ]);
    const up = await upload(ctx.ref.users.arOfficer, 'REMITTANCE', 'aar.xlsx', bad, 'AAR').expect(201);
    expect(up.body).toMatchObject({ errorCount: 4 });
    expect(up.body.lines.map((l: { message: string }) => l.message)).toEqual([
      'Payment AAR-1 has more than one date in the file',
      'Payment AAR-1 has more than one date in the file; Invoice INV-OTHER not found; the money will stay unapplied',
      'Amount paid 60.00 is more than amount approved 50.00',
      'Payment date "not a date" is not a date; Amount paid -5 is negative',
    ]);
    await http.post(`/api/v1/ar/imports/${up.body.id}/apply`).set(auth(ctx.ref.users.debtManager)).expect(409);
    await http.post(`/api/v1/ar/imports/${up.body.id}/cancel`).set(auth(ctx.ref.users.debtManager)).expect(403);
    await http.post(`/api/v1/ar/imports/${up.body.id}/reject`).set(auth(ctx.ref.users.arOfficer)).send({ reason: 'mine' }).expect(403);
    const rj = await http.post(`/api/v1/ar/imports/${up.body.id}/reject`).set(auth(ctx.ref.users.debtManager)).send({ reason: 'Wrong dates; ask AAR for a corrected advice' }).expect(200);
    expect(rj.body).toMatchObject({ status: 'REJECTED', rejectReason: 'Wrong dates; ask AAR for a corrected advice' });
    // A rejected file can be uploaded again (e.g. after a mistaken rejection).
    const re = await upload(ctx.ref.users.arOfficer, 'REMITTANCE', 'aar.xlsx', bad, 'AAR').expect(201);
    await http.post(`/api/v1/ar/imports/${re.body.id}/cancel`).set(auth(ctx.ref.users.arOfficer)).expect(200);

    // Files that cannot be read at all are refused outright.
    const xls = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(100)]);
    expect((await upload(ctx.ref.users.arOfficer, 'REMITTANCE', 'old.xls', xls, 'AAR').expect(422)).body.message).toContain('.xlsx or CSV');
    expect((await upload(ctx.ref.users.arOfficer, 'REMITTANCE', 'x.csv', 'Claim,Amount\r\nA,1\r\n', 'AAR').expect(422)).body.message).toContain('No heading row');
    await upload(ctx.ref.users.claimsOfficer, 'REMITTANCE', 'x.csv', 'a', 'AAR').expect(403);
  });

  it('a claim status statement (Excel): approvals, rejections, queries and line decisions, applied by the claims manager', async () => {
    const full = await claimed(['2000.00', '500.00']);
    const rej = await claimed(['1200.00']);
    const qry = await claimed(['800.00']);
    const line = await claimed(['900.00', '300.00']);
    const done = await claimed(['400.00']);
    await adjudicate(done.number, done.claimNo, [{ approved: '400.00' }]);
    const file = await xlsx([
      ['Social Health Authority: claim status report'],
      [],
      ['Claim No', 'Invoice No', 'Claim Status', 'Decision Date', 'Line ID', 'Approved Amount', 'Disallowed Amount', 'Rejection Code', 'Remarks', 'Batch No'],
      [full.claimNo, full.number, 'Accepted', new Date('2026-11-21T00:00:00Z'), null, null, null, null, null, 'B-77'],
      [rej.claimNo, rej.number, 'Declined', '21/11/2026', null, null, null, 'R12', 'Pre-authorisation missing', 'B-77'],
      [qry.claimNo, qry.number, 'Pended', '2026-11-21', null, null, null, 'Q3', 'Attach discharge summary', 'B-77'],
      [line.claimNo, line.number, 'Partially approved', '2026-11-21', `${line.number}-L1`, 700, 200, 'T1', 'Tariff', 'B-77'],
      [line.claimNo, line.number, 'Partially approved', '2026-11-21', `${line.number}-L2`, 300, 0, null, null, 'B-77'],
      [done.claimNo, done.number, 'Approved', '2026-11-21', null, null, null, null, null, 'B-77'],
      ['CLM-UNKNOWN', 'INV-UNKNOWN', 'Approved', '2026-11-21', null, null, null, null, null, 'B-77'],
    ]);
    await upload(ctx.ref.users.arOfficer, 'CLAIM_STATUS', 'status.xlsx', file).expect(403); // claims:manage
    const up = await upload(ctx.ref.users.claimsOfficer, 'CLAIM_STATUS', 'sha-status.xlsx', file).expect(201);
    expect(up.body).toMatchObject({ headerRow: 3, rowCount: 7, errorCount: 0, warningCount: 2 });
    expect(up.body.lines.map((l: { check: string }) => l.check)).toEqual(['OK', 'OK', 'OK', 'OK', 'OK', 'WARNING', 'WARNING']);
    expect(up.body.lines[0].message).toBe(`Records claim ${full.claimNo} as approved: approved 2,500.00, rejected 0.00`);
    expect(up.body.lines[5].message).toContain('already has this decision');
    expect(up.body.lines[6].message).toContain('not found');
    const journals = await ctx.prisma.journal.count({ where: { companyId: ctx.ref.company.id } });

    await http.post(`/api/v1/ar/imports/${up.body.id}/apply`).set(auth(ctx.ref.users.claimsOfficer)).expect(403);
    const ap = await http.post(`/api/v1/ar/imports/${up.body.id}/apply`).set(auth(ctx.ref.users.claimsManager)).expect(200);
    expect(ap.body).toMatchObject({ status: 'APPLIED', result: { claimsDecided: 3, statusChanges: 1, skipped: 2 } });
    expect(await ctx.prisma.journal.count({ where: { companyId: ctx.ref.company.id } })).toBe(journals); // claims never post

    expect(await claim(full.claimNo)).toMatchObject({ status: 'APPROVED', payerReference: 'B-77' });
    const r = await claim(rej.claimNo);
    expect(r).toMatchObject({ status: 'REJECTED' });
    expect(r.lines[0]).toMatchObject({ status: 'REJECTED', reasonCode: 'R12' });
    expect(d(r.rejectedAmount.toString()).toFixed(2)).toBe('1200.00');
    expect(r.rejectedAt?.toISOString().slice(0, 10)).toBe('2026-11-21');
    expect(await claim(qry.claimNo)).toMatchObject({ status: 'QUERIED', queryCount: 1, lastNote: 'Q3 Attach discharge summary' });
    const l = await claim(line.claimNo);
    expect(l.status).toBe('PARTIALLY_APPROVED');
    expect(l.lines.map((x) => `${x.approvedAmount}:${x.rejectedAmount}:${x.status}`)).toEqual(['700:200:PARTIALLY_APPROVED', '300:0:APPROVED']);
    expect(await ctx.prisma.outboxEvent.count({ where: { aggregateId: { in: [(await claim(full.claimNo)).id, r.id, l.id] }, eventType: 'fintrack.claim.adjudicated' } })).toBe(3);

    // The same claim twice without line IDs is a file error.
    const twice = await upload(ctx.ref.users.claimsOfficer, 'CLAIM_STATUS', 'twice.csv', `Claim number,Status,Status date\r\n${qry.claimNo},Approved,2026-11-25\r\n${qry.claimNo},Rejected,2026-11-25\r\n`).expect(201);
    expect(twice.body).toMatchObject({ errorCount: 2 });
    const list = await http.get(`/api/v1/ar/imports?companyId=${ctx.ref.company.id}&kind=CLAIM_STATUS`).set(auth(ctx.ref.users.auditor)).expect(200);
    expect(list.body.map((x: { status: string }) => x.status)).toEqual(['DRAFT', 'APPLIED', 'CANCELLED']);
  });
});
