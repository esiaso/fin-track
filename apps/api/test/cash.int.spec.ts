import request from 'supertest';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, TestCtx } from './helpers';
import { JournalsService } from '../src/ledger/journals.service';

/**
 * Cash, bank & reconciliation: statement import (CSV, MT940), rule-based and manual matching against GL bank lines,
 * maker-checker bank entries and transfers, reconciliation sign-off and its freeze, and refunds of unapplied cash.
 */
describe('Cash, bank & reconciliation', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let journals: JournalsService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const acc = (code: string) => ctx.ref.accounts[code];
  let bankId = '';
  let mpesaId = '';
  const jl: Record<string, string> = {}; // label -> bank-side journal line id

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    journals = ctx.app.get(JournalsService);
  });
  afterAll(async () => ctx.app.close());

  /** Post a balanced journal: amount > 0 debits the bank account (money in). Returns the bank line id. */
  async function postBank(label: string, date: string, amount: string, description: string, other: string, bank = '1000') {
    const a = d(amount);
    const abs = a.abs().toFixed(4);
    const { journal } = await ctx.prisma.tx((tx) =>
      journals.postSystemJournal(tx, u().maker.id, {
        companyId: cid(),
        journalDate: date,
        description,
        idempotencyKey: `TEST:${label}:${randomUUID()}`,
        source: 'FINTRACK',
        lines: [
          { accountId: acc(bank), currency: 'KES', debit: a.gt(0) ? abs : '0', credit: a.gt(0) ? '0' : abs, description },
          { accountId: acc(other), currency: 'KES', debit: a.gt(0) ? '0' : abs, credit: a.gt(0) ? abs : '0', description },
        ],
      }),
    );
    jl[label] = journal.lines.find((l) => l.accountId === acc(bank))!.id;
    return jl[label];
  }
  const workbench = async (id = bankId) => (await http.get(`/api/v1/cash/bank-accounts/${id}/workbench`).set(auth(u().maker)).expect(200)).body;
  const lineByDesc = async (re: RegExp) => (await ctx.prisma.bankStatementLine.findFirstOrThrow({ where: { bankAccountId: bankId, description: { contains: re.source } } }));
  async function glBalance(code: string) {
    const lines = await ctx.prisma.journalLine.findMany({ where: { accountId: acc(code), journal: { status: { in: ['POSTED', 'REVERSED'] } } } });
    return lines.reduce((x, l) => x.plus(d(l.debit.toString())).minus(d(l.credit.toString())), d(0)).toFixed(2);
  }

  const CSV1 = [
    'Equity Bank Kenya,Statement of account,Account ****9012',
    'Date,Value Date,Narrative,Reference,Debit,Credit,Balance',
    '01/11/2026,01/11/2026,RTGS SHA REMITTANCE,SHA-REM-881,,"150,000.00","650,000.00"',
    '02/11/2026,02/11/2026,PAYMENT RUN PR-000123,PR-000123,"84,000.00",,"566,000.00"',
    '04/11/2026,04/11/2026,CHQ 004512,,"7,500.00",,"558,500.00"',
    '05/11/2026,05/11/2026,LEDGER FEE OCT,,350.00,,"558,150.00"',
    '12/11/2026,12/11/2026,INTEREST CREDIT,,,"2,400.00","560,550.00"',
    '15/11/2026,15/11/2026,CASH DEPOSIT BRANCH 044,,,"5,000.00","565,550.00"',
  ].join('\n');

  it('registers bank accounts against GL bank accounts (checker only) and rules', async () => {
    const cand = await http.get(`/api/v1/cash/bank-accounts/candidates?companyId=${cid()}`).set(auth(u().maker)).expect(200);
    expect(cand.body.map((a: { code: string }) => a.code)).toEqual(['1000', '1010', '1020', '1050', '1060']);
    const body = { companyId: cid(), accountId: acc('1000'), code: 'EQ-OPS', name: 'Equity operating', bankName: 'Equity Bank Kenya', accountNoLast4: '9012' };
    await http.post('/api/v1/cash/bank-accounts').set(auth(u().maker)).send(body).expect(403);
    await http.post('/api/v1/cash/bank-accounts').set(auth(u().controller)).send({ ...body, accountId: acc('2000'), code: 'BAD' }).expect(422);
    bankId = (await http.post('/api/v1/cash/bank-accounts').set(auth(u().controller)).send(body).expect(201)).body.id;
    await http.post('/api/v1/cash/bank-accounts').set(auth(u().controller)).send({ ...body, code: 'EQ-2' }).expect(409);
    mpesaId = (await http.post('/api/v1/cash/bank-accounts').set(auth(u().controller)).send({ companyId: cid(), accountId: acc('1050'), code: 'MPESA', name: 'M-PESA paybill 400200', kind: 'MPESA' }).expect(201)).body.id;
    // a bank-charge rule only drafts entries, against an ordinary (non-control) account
    await http.post('/api/v1/cash/rules').set(auth(u().controller)).send({ companyId: cid(), name: 'Ledger fees', kind: 'BANK_CHARGE', keywords: 'LEDGER FEE|SERVICE CHARGE', offsetAccountId: acc('2000') }).expect(422);
    const rule = await http.post('/api/v1/cash/rules').set(auth(u().controller)).send({ companyId: cid(), name: 'Ledger fees', kind: 'BANK_CHARGE', keywords: 'LEDGER FEE|SERVICE CHARGE', offsetAccountId: acc('6900'), autoConfirm: true }).expect(201);
    expect(rule.body.autoConfirm).toBe(false);
    const rules = await http.get(`/api/v1/cash/rules?companyId=${cid()}`).set(auth(u().auditor)).expect(200);
    expect(rules.body.defaultsInUse).toBe(true);
  });

  it('rejects statements that do not add up, belong elsewhere or are not readable', async () => {
    const bad = CSV1.replace('"565,550.00"', '"565,560.00"');
    const r = await http.post('/api/v1/cash/statements').set(auth(u().maker)).send({ bankAccountId: bankId, format: 'CSV', content: bad }).expect(422);
    expect(r.body.code).toBe('STATEMENT_INVALID');
    await http.post('/api/v1/cash/statements').set(auth(u().maker)).send({ bankAccountId: bankId, format: 'CSV', content: 'hello,world\n1,2' }).expect(422);
    const mt = ':20:X\n:25:0123456789999\n:28C:1\n:60F:C261101KES0,00\n:61:2611011101C10,00NTRFX\n:62F:C261101KES10,00\n-';
    expect((await http.post('/api/v1/cash/statements').set(auth(u().maker)).send({ bankAccountId: bankId, format: 'MT940', content: mt }).expect(422)).body.code).toBe('WRONG_ACCOUNT');
    await http.post('/api/v1/cash/statements').set(auth(u().auditor)).send({ bankAccountId: bankId, format: 'CSV', content: CSV1 }).expect(403);
    expect(await ctx.prisma.bankStatement.count({ where: { bankAccountId: bankId } })).toBe(0);
  });

  it('imports a CSV statement idempotently and auto-matches by reference, by group and (proposed) by amount and date', async () => {
    await postBank('J0', '2026-10-31', '500000', 'Opening funds brought forward', '3000');
    await postBank('J1', '2026-11-01', '150000', 'Remittance SHA-REM-881 from SHA', '3000');
    await postBank('J2', '2026-11-02', '-50000', 'Supplier payment PR-000123 / KMS77120', '2000');
    await postBank('J3', '2026-11-02', '-34000', 'Supplier payment PR-000123 / NBI-4410', '2000');
    await postBank('J4', '2026-11-03', '-7500', 'Petty cash top-up', '1500');
    await postBank('J6', '2026-11-10', '-12000', 'Cheque 004520 to Nairobi Water', '6100');
    await postBank('J5', '2026-11-14', '20000', 'Deposit DEP-77001 cashier banking', '3000');

    const r = await http.post('/api/v1/cash/statements').set(auth(u().maker)).send({ bankAccountId: bankId, format: 'CSV', content: CSV1, fileName: 'eq-nov-1.csv' }).expect(201);
    expect(r.body.duplicate).toBe(false);
    expect(r.body.statement).toMatchObject({ lineCount: 6, openingBalance: '500000', closingBalance: '565550', continuityDiff: null });
    expect(r.body.autoMatch).toMatchObject({ confirmed: 2, proposed: 1, bankEntriesDrafted: 1 });

    const again = await http.post('/api/v1/cash/statements').set(auth(u().maker)).send({ bankAccountId: bankId, format: 'CSV', content: CSV1 }).expect(201);
    expect(again.body.duplicate).toBe(true);
    expect(await ctx.prisma.bankStatementLine.count({ where: { bankAccountId: bankId } })).toBe(6);

    const overlap = 'Date,Description,Amount,Balance\n2026-11-14,LATE,100,565650\n2026-11-20,X,-100,565550\n';
    expect((await http.post('/api/v1/cash/statements').set(auth(u().maker)).send({ bankAccountId: bankId, format: 'CSV', content: overlap }).expect(409)).body.code).toBe('STATEMENT_OVERLAP');

    const wb = await workbench();
    expect(wb.proposals).toHaveLength(1);
    expect(wb.proposals[0]).toMatchObject({ kind: 'AUTO', total: '-7500.0000' });
    expect(wb.proposals[0].glLines[0].id).toBe(jl.J4);
    // the bulk payment-run debit cleared both supplier payments
    const group = await ctx.prisma.cbMatchItem.findMany({ where: { active: true, journalLineId: { in: [jl.J2, jl.J3] } }, include: { match: true } });
    expect(group).toHaveLength(2);
    expect(group[0].matchId).toBe(group[1].matchId);
    expect(group[0].match).toMatchObject({ kind: 'AUTO', status: 'CONFIRMED', matchKey: 'PR000123' });
    // J4 is held by the proposal, so only these are open
    expect(wb.glLines.map((g: { id: string }) => g.id).sort()).toEqual([jl.J0, jl.J5, jl.J6].sort());
    expect(wb.glLines.find((g: { id: string }) => g.id === jl.J0).beforeStatements).toBe(true);
    await http.post(`/api/v1/cash/matches/${wb.proposals[0].id}/confirm`).set(auth(u().treasury)).expect(200);
  });

  it('posts bank-originated items only through maker-checker bank entries', async () => {
    const [entry] = (await http.get(`/api/v1/cash/bank-entries?companyId=${cid()}&status=DRAFT`).set(auth(u().maker)).expect(200)).body;
    expect(entry).toMatchObject({ amount: '-350', status: 'DRAFT', description: 'Ledger fees: LEDGER FEE OCT' });
    expect(entry.offsetAccount.code).toBe('6900');
    await http.post(`/api/v1/cash/bank-entries/${entry.id}/approve`).set(auth(u().maker)).expect(403);
    await http.post(`/api/v1/cash/bank-entries/${entry.id}/approve`).set(auth(u().checker)).expect(200);
    const posted = await ctx.prisma.cbBankEntry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(posted.status).toBe('POSTED');
    const j = await ctx.prisma.journal.findUniqueOrThrow({ where: { id: posted.journalId! }, include: { lines: true } });
    expect(j.status).toBe('POSTED');
    expect(j.lines.find((l) => l.accountId === acc('6900'))!.debit.toString()).toBe('350');
    expect((await lineByDesc(/LEDGER FEE/)).status).toBe('MATCHED');

    // interest: drafted by hand; a control account is refused as the offset
    const interest = await lineByDesc(/INTEREST CREDIT/);
    await http.post('/api/v1/cash/bank-entries').set(auth(u().treasury)).send({ bankAccountId: bankId, statementLineIds: [interest.id], offsetAccountId: acc('2400'), description: 'Interest November' }).expect(422);
    const e2 = await http.post('/api/v1/cash/bank-entries').set(auth(u().treasury)).send({ bankAccountId: bankId, statementLineIds: [interest.id], offsetAccountId: acc('4900'), description: 'Interest November' }).expect(201);
    expect(e2.body).toMatchObject({ amount: '2400', entryDate: '2026-11-12T00:00:00.000Z' });
    // the same line cannot be in a second entry while the first is pending
    expect((await http.post('/api/v1/cash/bank-entries').set(auth(u().treasury)).send({ bankAccountId: bankId, statementLineIds: [interest.id], offsetAccountId: acc('4900'), description: 'Again' }).expect(409)).body.code).toBe('ALREADY_MATCHED');
    await http.post(`/api/v1/cash/bank-entries/${e2.body.id}/approve`).set(auth(u().controller)).expect(200);
    expect(await glBalance('4900')).toBe('-2400.00');
  });

  it('refuses unequal manual matches and lets one of two concurrent matches win', async () => {
    const dep = await lineByDesc(/CASH DEPOSIT/);
    const bad = await http.post(`/api/v1/cash/bank-accounts/${bankId}/matches`).set(auth(u().maker)).send({ statementLineIds: [dep.id], glLineIds: [jl.J5] }).expect(422);
    expect(bad.body.code).toBe('TOTALS_DIFFER');
    // J0 + J6 + J5 ... none equals 5000; contra of two equal-and-opposite GL lines is allowed with no statement line
    const a = await postBank('C1', '2026-11-06', '-999', 'Cheque 004513 issued in error', '6100');
    const b = await postBank('C2', '2026-11-06', '999', 'Cancel cheque 004513', '6100');
    const body = { statementLineIds: [], glLineIds: [a, b], note: 'Cancelled cheque, never presented' };
    const res = await Promise.all([
      http.post(`/api/v1/cash/bank-accounts/${bankId}/matches`).set(auth(u().maker)).send(body),
      http.post(`/api/v1/cash/bank-accounts/${bankId}/matches`).set(auth(u().treasury)).send(body),
    ]);
    expect(res.map((x) => x.status).sort()).toEqual([201, 409]);
  });

  it('reconciles at the statement date: opening items, uncleared and unrecorded items explain the difference', async () => {
    const before = (await http.get(`/api/v1/cash/bank-accounts/${bankId}/reconciliation-preview?asOf=2026-11-15`).set(auth(u().auditor)).expect(200)).body;
    // the opening GL funds are not yet shown as cleared by the first statement's opening balance
    expect(before.difference).toBe('500000.0000');
    await http.post(`/api/v1/cash/bank-accounts/${bankId}/opening-clearance`).set(auth(u().maker)).send({ all: true }).expect(201);
    const p = (await http.get(`/api/v1/cash/bank-accounts/${bankId}/reconciliation-preview?asOf=2026-11-15`).set(auth(u().auditor)).expect(200)).body;
    expect(p).toMatchObject({
      statementBalance: '565550.0000',
      glBalance: '568550.0000',
      depositsInTransit: '20000.0000',
      unpresentedPayments: '12000.0000',
      unrecordedCredits: '5000.0000',
      unrecordedDebits: '0.0000',
      adjustedBank: '573550.0000',
      adjustedBook: '573550.0000',
      difference: '0.0000',
    });
    expect(p.unclearedGl.map((x: { id: string }) => x.id).sort()).toEqual([jl.J5, jl.J6].sort());
    await http.get(`/api/v1/cash/bank-accounts/${bankId}/reconciliation-preview?asOf=2026-11-14`).set(auth(u().auditor)).expect(422);

    // prepared, then something changes: the checker is told to have it prepared again
    const r1 = await http.post('/api/v1/cash/reconciliations').set(auth(u().maker)).send({ bankAccountId: bankId, asOfDate: '2026-11-15' }).expect(201);
    const m1 = await ctx.prisma.cbMatchItem.findFirstOrThrow({ where: { journalLineId: jl.J1, active: true } });
    await http.post(`/api/v1/cash/matches/${m1.matchId}/unmatch`).set(auth(u().treasury)).send({ reason: 'Check the remittance reference' }).expect(200);
    await http.post(`/api/v1/cash/reconciliations/${r1.body.id}/approve`).set(auth(u().maker)).expect(403);
    expect((await http.post(`/api/v1/cash/reconciliations/${r1.body.id}/approve`).set(auth(u().checker)).expect(409)).body.code).toBe('RECON_STALE');
    const l1 = await lineByDesc(/RTGS SHA/);
    await http.post(`/api/v1/cash/bank-accounts/${bankId}/matches`).set(auth(u().treasury)).send({ statementLineIds: [l1.id], glLineIds: [jl.J1] }).expect(201);

    const r2 = await http.post('/api/v1/cash/reconciliations').set(auth(u().maker)).send({ bankAccountId: bankId, asOfDate: '2026-11-15', note: 'November first half' }).expect(201);
    expect((await ctx.prisma.cbReconciliation.findUniqueOrThrow({ where: { id: r1.body.id } })).status).toBe('REJECTED');
    await http.post(`/api/v1/cash/reconciliations/${r2.body.id}/approve`).set(auth(u().checker)).expect(200);
    const got = (await http.get(`/api/v1/cash/reconciliations/${r2.body.id}`).set(auth(u().auditor)).expect(200)).body;
    expect(got).toMatchObject({ status: 'APPROVED', difference: '0', preparedByName: 'Amina Accountant' });
    expect(got.snapshot.unrecordedStatement).toHaveLength(1);
  });

  it('freezes everything that clears on or before an approved reconciliation', async () => {
    const m = await ctx.prisma.cbMatchItem.findFirstOrThrow({ where: { journalLineId: jl.J1, active: true } });
    expect((await http.post(`/api/v1/cash/matches/${m.matchId}/unmatch`).set(auth(u().treasury)).send({ reason: 'Try' }).expect(409)).body.code).toBe('PERIOD_RECONCILED');
    await http.post('/api/v1/cash/reconciliations').set(auth(u().maker)).send({ bankAccountId: bankId, asOfDate: '2026-11-15' }).expect(409);
    // the unidentified deposit goes to suspense, dated after the reconciled date
    const dep = await lineByDesc(/CASH DEPOSIT/);
    const e = await http.post('/api/v1/cash/bank-entries').set(auth(u().treasury)).send({ bankAccountId: bankId, statementLineIds: [dep.id], offsetAccountId: acc('1999'), description: 'Unidentified branch deposit' }).expect(201);
    expect(e.body.entryDate.slice(0, 10)).toBe('2026-11-16');
    await http.post('/api/v1/cash/bank-entries').set(auth(u().treasury)).send({ bankAccountId: bankId, statementLineIds: [dep.id], offsetAccountId: acc('1999'), description: 'Backdated', entryDate: '2026-11-15' }).expect(409);
    await http.post(`/api/v1/cash/bank-entries/${e.body.id}/approve`).set(auth(u().checker)).expect(200);
    expect(await glBalance('1999')).toBe('-5000.00');
  });

  it('imports an MT940 statement, reports a balance gap and will not approve an unexplained difference', async () => {
    const mt = [
      ':20:EQ2611B',
      ':25:0123456789012',
      ':28C:00312/1',
      ':60F:C261116KES565650,00',
      ':61:2611161116C20000,00NTRFDEP-77001//FT2611161',
      ':86:CASH DEPOSIT CASHIER BANKING',
      ':61:2611171117D12000,00NCHK004520//FT2611172',
      ':86:CHEQUE PAID NAIROBI WATER',
      ':62F:C261130KES573650,00',
      '-',
    ].join('\n');
    const r = await http.post('/api/v1/cash/statements').set(auth(u().maker)).send({ bankAccountId: bankId, format: 'MT940', content: mt, autoMatch: false }).expect(201);
    expect(r.body.statement).toMatchObject({ statementRef: 'EQ2611B/00312/1', continuityDiff: '100' });
    expect(r.body.warnings[0]).toMatch(/differs from the previous statement's closing balance by 100.00/);

    const chq = await ctx.prisma.bankStatementLine.findFirstOrThrow({ where: { bankAccountId: bankId, reference: '004520' } });
    const body = { statementLineIds: [chq.id], glLineIds: [jl.J6] };
    const res = await Promise.all([
      http.post(`/api/v1/cash/bank-accounts/${bankId}/matches`).set(auth(u().maker)).send(body),
      http.post(`/api/v1/cash/bank-accounts/${bankId}/matches`).set(auth(u().treasury)).send(body),
    ]);
    expect(res.map((x) => x.status).sort()).toEqual([201, 409]);
    const am = await http.post(`/api/v1/cash/bank-accounts/${bankId}/auto-match`).set(auth(u().maker)).expect(200);
    expect(am.body).toMatchObject({ confirmed: 1, proposed: 0 });

    const ex = (await http.get(`/api/v1/cash/exceptions?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body.items;
    expect(ex.find((x: { type: string }) => x.type === 'CONTINUITY_GAP')).toMatchObject({ bankAccountId: bankId, amount: '100.0000' });
    expect(ex.find((x: { type: string; bankAccountId: string }) => x.type === 'NO_STATEMENT' && x.bankAccountId === mpesaId)).toBeTruthy();

    const rec = await http.post('/api/v1/cash/reconciliations').set(auth(u().maker)).send({ bankAccountId: bankId, asOfDate: '2026-11-30' }).expect(201);
    expect(rec.body.difference).toBe('100');
    expect((await http.post(`/api/v1/cash/reconciliations/${rec.body.id}/approve`).set(auth(u().checker)).expect(422)).body.code).toBe('UNEXPLAINED_DIFFERENCE');
    await http.post(`/api/v1/cash/reconciliations/${rec.body.id}/reject`).set(auth(u().checker)).send({ reason: 'Ask the bank about the 100 gap' }).expect(200);
  });

  it('moves cash between own accounts with maker-checker and shows the position', async () => {
    const t = await http.post('/api/v1/cash/transfers').set(auth(u().treasury)).send({ companyId: cid(), fromBankAccountId: mpesaId, toBankAccountId: bankId, transferDate: '2026-11-20', amount: '10000.00', reference: 'SWEEP-1120' }).expect(201);
    await http.post('/api/v1/cash/transfers').set(auth(u().treasury)).send({ companyId: cid(), fromBankAccountId: mpesaId, toBankAccountId: bankId, transferDate: '2026-11-20', amount: '1.00', reference: 'SWEEP-1120' }).expect(409);
    await http.post(`/api/v1/cash/transfers/${t.body.id}/approve`).set(auth(u().treasury)).expect(403);
    await http.post(`/api/v1/cash/transfers/${t.body.id}/approve`).set(auth(u().controller)).expect(200);
    await http.post(`/api/v1/cash/transfers/${t.body.id}/approve`).set(auth(u().controller)).expect(409);
    expect(await glBalance('1050')).toBe('-10000.00');

    const pos = (await http.get(`/api/v1/cash/position?companyId=${cid()}&asOf=2026-11-30`).set(auth(u().auditor)).expect(200)).body;
    const eq = pos.accounts.find((a: { id: string }) => a.id === bankId);
    expect(eq).toMatchObject({ glBalance: '583550.0000', statement: { closingBalance: '573650.0000', periodTo: '2026-11-30' }, lastReconciled: { asOfDate: '2026-11-15' } });
    expect(eq.openGl.count).toBe(1); // the transfer in, not yet on a statement
    expect(pos.totals[0]).toMatchObject({ currency: 'KES', glBalance: '573550.0000' });
  });

  it('refunds unapplied cash with maker, checker and treasury, and keeps AR in balance', async () => {
    const ref = `EFT-${randomUUID().slice(0, 8)}`;
    const rem = (await http.post('/api/v1/ar/remittances').set(auth(u().arOfficer)).send({ companyId: cid(), payerId: ctx.ref.payers.AAR, reference: ref, receivedDate: '2026-11-20', currency: 'KES', amount: '1000.00', lines: [] }).expect(201)).body;
    const cand = (await http.get(`/api/v1/cash/refunds/candidates?companyId=${cid()}`).set(auth(u().arOfficer)).expect(200)).body;
    expect(cand.find((c: { id: string }) => c.id === rem.id).available).toBe('1000.0000');
    expect((await http.post('/api/v1/cash/refunds').set(auth(u().arOfficer)).send({ remittanceId: rem.id, amount: '1500.00', reason: 'Overpaid' }).expect(409)).body.code).toBe('OVER_REFUND');
    const f = (await http.post('/api/v1/cash/refunds').set(auth(u().arOfficer)).send({ remittanceId: rem.id, amount: '600.00', reason: 'Overpaid claim' }).expect(201)).body;
    // cash reserved by a pending refund cannot be refunded or allocated twice
    await http.post('/api/v1/cash/refunds').set(auth(u().arOfficer)).send({ remittanceId: rem.id, amount: '500.00', reason: 'Again' }).expect(409);
    await http.post(`/api/v1/cash/refunds/${f.id}/approve`).set(auth(u().arOfficer)).expect(403);
    await http.post(`/api/v1/cash/refunds/${f.id}/approve`).set(auth(u().checker)).expect(200);
    await http.post(`/api/v1/cash/refunds/${f.id}/result`).set(auth(u().arOfficer)).send({ result: 'PAID', bankReference: 'FT-RF-1' }).expect(403);
    await http.post(`/api/v1/cash/refunds/${f.id}/result`).set(auth(u().treasury)).send({ result: 'PAID' }).expect(422);
    const before2400 = await glBalance('2400');
    await http.post(`/api/v1/cash/refunds/${f.id}/result`).set(auth(u().treasury)).send({ result: 'PAID', bankReference: 'FT-RF-1', valueDate: '2026-11-21' }).expect(200);
    expect(d(await glBalance('2400')).minus(before2400).toFixed(2)).toBe('600.00');
    let row = await ctx.prisma.remittance.findUniqueOrThrow({ where: { id: rem.id } });
    expect(row).toMatchObject({ status: 'PARTIALLY_ALLOCATED' });
    expect(row.amountRefunded.toString()).toBe('600');
    const one = (await http.get(`/api/v1/ar/remittances/${rem.id}`).set(auth(u().arOfficer)).expect(200)).body;
    expect(one.unallocated).toBe('400.0000');
    const recon = (await http.get(`/api/v1/ar/reconciliation?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body;
    expect(recon.find((x: { code: string }) => x.code === '2400').difference).toBe('0.0000');

    await http.post(`/api/v1/cash/refunds/${f.id}/result`).set(auth(u().treasury)).send({ result: 'RETURNED', reason: 'Beneficiary account closed', valueDate: '2026-11-23' }).expect(200);
    row = await ctx.prisma.remittance.findUniqueOrThrow({ where: { id: rem.id } });
    expect(row.amountRefunded.toString()).toBe('0');
    expect(row.status).toBe('UNALLOCATED');
    expect(d(await glBalance('2400')).minus(before2400).toFixed(2)).toBe('0.00');
  });

  it('keeps every journal it posted balanced and its audit trail', async () => {
    const js = await ctx.prisma.journal.findMany({ where: { companyId: cid(), sourceEntityType: { in: ['cb_bank_entry', 'cb_transfer', 'ar_refund'] } }, include: { lines: true } });
    expect(js.length).toBeGreaterThanOrEqual(5);
    for (const j of js) {
      const net = j.lines.reduce((x, l) => x.plus(d(l.baseDebit.toString())).minus(d(l.baseCredit.toString())), d(0));
      expect(net.toFixed(4)).toBe('0.0000');
    }
    const actions = (await ctx.prisma.auditLog.findMany({ where: { companyId: cid(), action: { startsWith: 'BANK_' } }, select: { action: true } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['BANK_STATEMENT_IMPORTED', 'BANK_ENTRY_POSTED', 'BANK_RECON_APPROVED', 'BANK_TRANSFER_POSTED']));
  });
});
