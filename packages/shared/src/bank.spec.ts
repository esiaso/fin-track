import { completeStatement, parseBankAmount, parseBankDate, parseCsv, parseCsvStatement, parseMt940, proposeMatches, reconciliationFigures, refTokens, MatchSide } from './bank';
import { d } from './money';

describe('primitives', () => {
  it('reads bank dates day-first and rejects impossible ones', () => {
    expect(parseBankDate('2026-11-03')).toBe('2026-11-03');
    expect(parseBankDate('03/11/2026')).toBe('2026-11-03');
    expect(parseBankDate('3-Nov-2026')).toBe('2026-11-03');
    expect(parseBankDate('03 November 2026 14:22')).toBe('2026-11-03');
    expect(parseBankDate('2026-11-03 09:15:44')).toBe('2026-11-03');
    expect(parseBankDate('31/02/2026')).toBeNull();
  });
  it('reads amounts in the forms banks print', () => {
    expect(parseBankAmount('1,234.50')!.toFixed(2)).toBe('1234.50');
    expect(parseBankAmount('(100.00)')!.toFixed(2)).toBe('-100.00');
    expect(parseBankAmount('250.00 DR')!.toFixed(2)).toBe('-250.00');
    expect(parseBankAmount('KES 1,000')!.toFixed(2)).toBe('1000.00');
    expect(parseBankAmount('')).toBeNull();
    expect(parseBankAmount('abc')).toBeNull();
  });
  it('parses quoted CSV with embedded commas and quotes', () => {
    expect(parseCsv('a,b\n"x, y","say ""hi"""\r\n')).toEqual([['a', 'b'], ['x, y', 'say "hi"']]);
  });
  it('builds reference tokens that ignore dashes and dates', () => {
    expect([...refTokens('PR-000123 paid 20261103 to KMS77120')].sort()).toEqual(['KMS77120', 'PR000123']);
  });
});

describe('statement files', () => {
  it('reads a bank CSV with a banner, debit/credit columns and a running balance', () => {
    const csv = [
      'Equity Bank,Statement of account',
      'Date,Value Date,Narrative,Reference,Debit,Credit,Balance',
      '01/11/2026,01/11/2026,RTGS SHA REMITTANCE,SHA-REM-881,,"150,000.00","650,000.00"',
      '02/11/2026,02/11/2026,PAYMENT RUN PR-000123,PR-000123,"84,000.00",,"566,000.00"',
      '02/11/2026,02/11/2026,LEDGER FEE,,350.00,,"565,650.00"',
      ',,Closing balance,,,,"565,650.00"',
    ].join('\n');
    const p = parseCsvStatement(csv);
    expect(p.lines).toHaveLength(3);
    expect(p.lines[1].amount.toFixed(2)).toBe('-84000.00');
    const { statement, errors } = completeStatement(p);
    expect(errors).toEqual([]);
    expect(statement.openingBalance!.toFixed(2)).toBe('500000.00');
    expect(statement.closingBalance!.toFixed(2)).toBe('565650.00');
    expect([statement.periodFrom, statement.periodTo]).toEqual(['2026-11-01', '2026-11-02']);
  });
  it('flags a statement that does not add up', () => {
    const p = parseCsvStatement('Date,Description,Amount\n2026-11-01,A,100\n2026-11-02,B,-40\n');
    expect(completeStatement(p, { openingBalance: '0', closingBalance: '70' }).errors[0]).toMatch(/does not equal closing/);
    expect(completeStatement(p, { openingBalance: '0', closingBalance: '60' }).errors).toEqual([]);
    expect(completeStatement(p).errors.join()).toMatch(/Opening balance is missing/);
  });
  it('flags a running balance that skips', () => {
    const p = parseCsvStatement('Date,Description,Amount,Balance\n2026-11-01,A,100,100\n2026-11-02,B,-40,50\n');
    expect(completeStatement(p, { openingBalance: '0' }).errors.join()).toMatch(/Line 2: running balance/);
  });
  it('reads an M-PESA organisation statement: completed rows only, oldest first', () => {
    const csv = [
      'Receipt No.,Completion Time,Initiation Time,Details,Transaction Status,Paid In,Withdrawn,Balance',
      'SKL3,2026-11-03 10:00:00,2026-11-03 10:00:00,Business Payment to 2547xxxx DOC-0042,Completed,,-12000.00,23000.00',
      'SKL9,2026-11-03 09:00:00,2026-11-03 09:00:00,Pay Bill from 2547xxxx Acc. PT-REF-1,Failed,500.00,,35000.00',
      'SKL2,2026-11-02 08:00:00,2026-11-02 08:00:00,Pay Bill from 2547xxxx Acc. PT-REF-1,Completed,5000.00,,35000.00',
    ].join('\n');
    const p = parseCsvStatement(csv, 'MPESA_CSV');
    expect(p.lines.map((l) => l.reference)).toEqual(['SKL2', 'SKL3']);
    expect(p.lines[1].amount.toFixed(2)).toBe('-12000.00');
    expect(p.lines[0].bankTxnId).toBe('SKL2');
    const { statement, errors } = completeStatement(p);
    expect(errors).toEqual([]);
    expect(statement.openingBalance!.toFixed(2)).toBe('30000.00');
  });
  it('reads an MT940 statement with :86: information', () => {
    const mt = [
      ':20:STMT2611',
      ':25:0123456789012',
      ':28C:00311/1',
      ':60F:C261031KES500000,00',
      ':61:2611011101C150000,00NTRFSHA-REM-881//FT2611001',
      ':86:SHA REMITTANCE NOVEMBER',
      ':61:2611021102D84000,00NTRFPR-000123//FT2611002',
      ':86:SUPPLIER PAYMENT RUN',
      ':61:2611021102D350,00NCHGNONREF',
      ':86:LEDGER FEE',
      ':62F:C261102KES565650,00',
      '-',
    ].join('\r\n');
    const p = parseMt940(mt);
    expect(p.statementRef).toBe('STMT2611/00311/1');
    expect(p.accountNo).toBe('0123456789012');
    expect(p.currency).toBe('KES');
    expect(p.lines.map((l) => l.amount.toFixed(2))).toEqual(['150000.00', '-84000.00', '-350.00']);
    expect(p.lines[0]).toMatchObject({ reference: 'SHA-REM-881', bankTxnId: 'FT2611001', date: '2026-11-01' });
    expect(p.lines[2].reference).toBeNull();
    expect(p.lines[2].description).toBe('LEDGER FEE');
    const { errors } = completeStatement(p);
    expect(errors).toEqual([]);
  });
});

describe('proposeMatches', () => {
  const s = (id: string, date: string, amount: string, text: string): MatchSide => ({ id, date, amount: d(amount), text });
  const rules = [
    { id: 'r1', kind: 'REFERENCE' as const, dateWindowDays: 5, autoConfirm: true },
    { id: 'r2', kind: 'GROUP' as const, dateWindowDays: 5, autoConfirm: true },
    { id: 'r3', kind: 'AMOUNT_DATE' as const, dateWindowDays: 3, autoConfirm: false },
  ];

  it('matches on reference, groups a bulk run debit, and only proposes amount/date pairs', () => {
    const stmt = [
      s('S1', '2026-11-01', '150000', 'RTGS SHA-REM-881'),
      s('S2', '2026-11-02', '-84000', 'PAYMENT RUN PR-000123'),
      s('S3', '2026-11-04', '-7500', 'CHQ 004512'),
      s('S4', '2026-11-04', '-350', 'LEDGER FEE'),
    ];
    const gl = [
      s('G1', '2026-11-01', '150000', 'JN-000101 Remittance SHA-REM-881 from SHA'),
      s('G2', '2026-11-02', '-50000', 'Supplier payment PR-000123 / KMS77120'),
      s('G3', '2026-11-02', '-34000', 'Supplier payment PR-000123 / NAIROBI-9'),
      s('G4', '2026-11-03', '-7500', 'Petty cash top-up'),
    ];
    const p = proposeMatches(stmt, gl, rules);
    expect(p).toEqual([
      { kind: 'REFERENCE', ruleId: 'r1', confirmed: true, statementIds: ['S1'], glIds: ['G1'], key: 'SHAREM881' },
      { kind: 'GROUP', ruleId: 'r2', confirmed: true, statementIds: ['S2'], glIds: ['G2', 'G3'], key: 'PR000123' },
      { kind: 'AMOUNT_DATE', ruleId: 'r3', confirmed: false, statementIds: ['S3'], glIds: ['G4'] },
    ]);
  });

  it('groups several statement lines (individual payouts) onto one posted run', () => {
    const stmt = [s('S1', '2026-11-05', '-30000', 'B2C PRUN-0007 EMP1'), s('S2', '2026-11-05', '-20000', 'B2C PRUN-0007 EMP2')];
    const gl = [s('G1', '2026-11-05', '-50000', 'PRUN-0007 RESULT-77')];
    expect(proposeMatches(stmt, gl, rules)[0]).toMatchObject({ kind: 'GROUP', statementIds: ['S1', 'S2'], glIds: ['G1'] });
  });

  it('leaves ambiguous candidates alone and never matches unequal amounts', () => {
    const stmt = [s('S1', '2026-11-04', '-1000', 'X'), s('S2', '2026-11-04', '-1000', 'Y'), s('S3', '2026-11-04', '-999.99', 'REF-55555')];
    const gl = [s('G1', '2026-11-04', '-1000', 'A'), s('G2', '2026-11-04', '-1000.00', 'REF-55555')];
    // S1/S2 both fit G1 and G2 by amount; S3 shares a token with G2 but the amount differs by one cent
    expect(proposeMatches(stmt, gl, rules)).toEqual([]);
  });

  it('respects the date window', () => {
    const p = proposeMatches([s('S1', '2026-11-20', '500', 'INV-77777')], [s('G1', '2026-11-01', '500', 'INV-77777')], rules);
    expect(p).toEqual([]);
  });
});

describe('reconciliationFigures', () => {
  it('explains statement versus ledger with uncleared and unrecorded items', () => {
    const f = reconciliationFigures({
      statementBalance: d('565650'),
      glBalance: d('558500'),
      unclearedGl: [d('-7500'), d('500')],
      unrecordedStatement: [d('-350')],
    });
    expect(f.depositsInTransit.toFixed(2)).toBe('500.00');
    expect(f.unpresentedPayments.toFixed(2)).toBe('7500.00');
    expect(f.adjustedBank.toFixed(2)).toBe('558650.00');
    expect(f.adjustedBook.toFixed(2)).toBe('558150.00');
    expect(f.difference.toFixed(2)).toBe('500.00');
  });
});
