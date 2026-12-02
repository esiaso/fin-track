import { parsePayerFile, payerFileTemplate, payerStatus, PayerFileError, spreadDecision, toCsv } from './payer-files';
import { parseCsv } from './bank';

describe('payer files', () => {
  it('reads FinTrack\'s own remittance template', () => {
    const f = parsePayerFile('REMITTANCE', payerFileTemplate('REMITTANCE'));
    expect(f.headerRow).toBe(1);
    expect(f.rows).toHaveLength(2);
    expect(f.rows.every((r) => r.errors.length === 0)).toBe(true);
    expect(f.rows[1].values).toMatchObject({ paymentReference: 'EFT-2026-11-0042', paymentDate: '2026-11-28', currency: 'KES', invoiceNumber: 'INV-NBO-000124', approvedAmount: '6000.0000', rejectedAmount: '2500.0000', paidAmount: '6000.0000', lineId: null });
  });

  it('reads FinTrack\'s own claim status template', () => {
    const f = parsePayerFile('CLAIM_STATUS', payerFileTemplate('CLAIM_STATUS'));
    expect(f.rows.map((r) => r.values.status)).toEqual(['APPROVED', 'REJECTED']);
    expect(f.rows.every((r) => r.errors.length === 0)).toBe(true);
  });

  it('finds payer headings below a banner, ignores other columns and the totals line', () => {
    const csv = [
      'SOCIAL HEALTH AUTHORITY,,,,,,',
      'Payment advice for facility 12345,,,,,,',
      'EFT No,Value Date,Patient Name,Member No,Claim ID,Provider Invoice No,Amount Claimed,Amount Disallowed,Net Paid,Rejection Reason',
      'SHA-EFT-1,30/11/2026,Jane Doe,M123,SHA-C-1,INV-1,"10,000.00",500,"9,500.00",Over tariff',
      'SHA-EFT-1,30/11/2026,John Doe,M124,SHA-C-2,INV-2,4000,0,4000,',
      ',,,,,Total,"14,000.00",500,"13,500.00",',
    ].join('\n');
    const f = parsePayerFile('REMITTANCE', parseCsv(csv));
    expect(f.headerRow).toBe(3);
    expect(f.ignored).toEqual(['Patient Name', 'Member No']);
    expect(f.mapped).toMatchObject({ paymentReference: 'EFT No', claimNumber: 'Claim ID', invoiceNumber: 'Provider Invoice No', rejectedAmount: 'Amount Disallowed', paidAmount: 'Net Paid', reason: 'Rejection Reason' });
    expect(f.rows).toHaveLength(2);
    expect(f.rows[0]).toMatchObject({ rowNo: 4, errors: [] });
    expect(f.rows[0].values).toMatchObject({ paymentDate: '2026-11-30', claimedAmount: '10000.0000', rejectedAmount: '500.0000', paidAmount: '9500.0000' });
    expect(JSON.stringify(f.rows)).not.toContain('Jane');
  });

  it('flags bad rows without stopping the file', () => {
    const f = parsePayerFile('REMITTANCE', [
      ['Payment reference', 'Payment date', 'Invoice number', 'Amount approved', 'Amount paid'],
      ['R1', '31/02/2026', 'INV-1', '', '100'],
      ['R1', '2026-11-30', '', '', 'abc'],
      ['R1', '2026-11-30', 'INV-3', '50', '(10)'],
      ['R1', '2026-11-30', 'INV-4', '50', '60'],
      ['R1', '2026-11-30', 'INV-5', '', '0'],
    ]);
    expect(f.rows.map((r) => r.errors)).toEqual([
      ['Payment date "31/02/2026" is not a date'],
      ['Invoice number is blank', 'Amount paid "abc" is not an amount'],
      ['Amount paid (10) is negative'],
      ['Amount paid 60.00 is more than amount approved 50.00'],
      ['Amount paid is 0 with nothing rejected'],
    ]);
  });

  it('refuses a file without the required headings', () => {
    expect(() => parsePayerFile('CLAIM_STATUS', [['Claim', 'Amount']])).toThrow(PayerFileError);
    expect(() => parsePayerFile('CLAIM_STATUS', [['Claim number', 'Status', 'Date']])).toThrow('no data rows');
  });

  it('understands payer status wording', () => {
    expect(payerStatus('Accepted')).toBe('APPROVED');
    expect(payerStatus('PARTIALLY-APPROVED')).toBe('PARTIALLY_APPROVED');
    expect(payerStatus(' Declined ')).toBe('REJECTED');
    expect(payerStatus('Pended')).toBe('QUERIED');
    expect(payerStatus('Under review')).toBe('ACKNOWLEDGED');
    expect(payerStatus('maybe')).toBeNull();
    const f = parsePayerFile('CLAIM_STATUS', [['Claim no', 'Claim status', 'Decision date', 'Approved amount'], ['C1', 'Partially approved', '2026-11-01', ''], ['C2', 'Queried', '2026-11-01', '5']]);
    expect(f.rows[0].errors).toEqual(['Partially approved needs the amount approved or the amount rejected']);
    expect(f.rows[1].errors).toEqual(['Amounts are only read with an approval or rejection, not with queried']);
  });

  it('spreads a claim decision over its lines, approved first', () => {
    expect(spreadDecision([{ id: 'a', claimed: '100' }, { id: 'b', claimed: '50' }, { id: 'c', claimed: '30' }], '120', '40')).toEqual([
      { id: 'a', approved: '100.0000', rejected: '0.0000' },
      { id: 'b', approved: '20.0000', rejected: '30.0000' },
      { id: 'c', approved: '0.0000', rejected: '10.0000' },
    ]);
  });

  it('writes CSV that reads back the same', () => {
    const rows = [['a', 'b,c'], ['he said "hi"', '']];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });
});
