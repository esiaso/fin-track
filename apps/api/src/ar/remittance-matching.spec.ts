import { bucketFor, OpenItem, planAllocations } from './remittance-matching';

const item = (id: string, inv: string, lineNo: number, open: string, claims: string[] = ['CLM-1'], extra: Partial<OpenItem> = {}): OpenItem => ({
  id, invoiceNumber: inv, sourceLineId: `${inv}-L${lineNo}`, lineNo, claimNumbers: claims, open, ...extra,
});

describe('planAllocations (remittance -> invoice-line matching)', () => {
  const items = [item('a', 'INV-1', 1, '1000'), item('b', 'INV-1', 2, '500'), item('c', 'INV-2', 1, '300', ['CLM-2'])];

  it('matches a line-specific advice line only to that invoice line', () => {
    const r = planAllocations([{ lineNo: 1, invoiceNumber: 'INV-1', sourceLineId: 'INV-1-L2', amount: '500' }], items, '500');
    expect(r.allocations).toEqual([{ lineNo: 1, itemId: 'b', amount: '500.0000' }]);
    expect(r.residues).toEqual([]);
  });

  it('spreads an invoice-level payment FIFO across lines and one remittance settles many invoices', () => {
    const r = planAllocations(
      [
        { lineNo: 1, invoiceNumber: 'inv-1 ', amount: '1200' },
        { lineNo: 2, invoiceNumber: 'INV-2', claimNumber: 'clm-2', amount: '300' },
      ],
      items,
      '1500',
    );
    expect(r.allocations).toEqual([
      { lineNo: 1, itemId: 'a', amount: '1000.0000' },
      { lineNo: 1, itemId: 'b', amount: '200.0000' },
      { lineNo: 2, itemId: 'c', amount: '300.0000' },
    ]);
  });

  it('plans line-specific advice before invoice-level advice so FIFO cannot steal earmarked amounts', () => {
    const r = planAllocations(
      [
        { lineNo: 1, invoiceNumber: 'INV-1', amount: '1000' },
        { lineNo: 2, invoiceNumber: 'INV-1', sourceLineId: 'INV-1-L1', amount: '1000' },
      ],
      items,
      '2000',
    );
    expect(r.allocations).toEqual([
      { lineNo: 2, itemId: 'a', amount: '1000.0000' },
      { lineNo: 1, itemId: 'b', amount: '500.0000' },
    ]);
    expect(r.residues).toEqual([expect.objectContaining({ lineNo: 1, amount: '500.0000', reason: 'OVERPAYMENT' })]);
  });

  it('never over-allocates an item and reports the excess as an overpayment residue', () => {
    const r = planAllocations([{ lineNo: 1, invoiceNumber: 'INV-2', amount: '450.50' }], items, '1000');
    expect(r.allocations).toEqual([{ lineNo: 1, itemId: 'c', amount: '300.0000' }]);
    expect(r.residues[0]).toMatchObject({ amount: '150.5000', reason: 'OVERPAYMENT' });
  });

  it('never allocates more cash than the remittance holds', () => {
    const r = planAllocations([{ lineNo: 1, invoiceNumber: 'INV-1', amount: '1500' }], items, '700');
    expect(r.allocations).toEqual([{ lineNo: 1, itemId: 'a', amount: '700.0000' }]);
    expect(r.residues[0]).toMatchObject({ amount: '800.0000', reason: 'INSUFFICIENT_FUNDS' });
  });

  it('two advice lines on the same item share its open amount (no double settlement)', () => {
    const r = planAllocations(
      [
        { lineNo: 1, invoiceNumber: 'INV-2', sourceLineId: 'INV-2-L1', amount: '200' },
        { lineNo: 2, invoiceNumber: 'INV-2', sourceLineId: 'INV-2-L1', amount: '200' },
      ],
      items,
      '400',
    );
    expect(r.allocations.map((a) => a.amount)).toEqual(['200.0000', '100.0000']);
    expect(r.residues[0]).toMatchObject({ lineNo: 2, amount: '100.0000', reason: 'OVERPAYMENT' });
  });

  it('flags unknown invoices, wrong claims and skips items on hold', () => {
    const r = planAllocations(
      [
        { lineNo: 1, invoiceNumber: 'NOPE', amount: '10' },
        { lineNo: 2, invoiceNumber: 'INV-1', claimNumber: 'CLM-2', amount: '10' },
        { lineNo: 3, invoiceNumber: 'INV-3', amount: '10' },
      ],
      [...items, item('h', 'INV-3', 1, '10', [], { onHold: true })],
      '30',
    );
    expect(r.allocations).toEqual([]);
    expect(r.residues.map((x) => x.reason)).toEqual(['NO_MATCH', 'CLAIM_MISMATCH', 'NO_MATCH']);
  });

  it('pays a claim-level advice line up to the approved amount per line before FIFO', () => {
    const adjudicated = [
      item('x', 'INV-9', 1, '3000', ['CLM-9'], { approvedUnpaid: { 'CLM-9': '2500' } }),
      item('y', 'INV-9', 2, '1000', ['CLM-9'], { approvedUnpaid: { 'CLM-9': '1000' } }),
    ];
    const exact = planAllocations([{ lineNo: 1, invoiceNumber: 'INV-9', claimNumber: 'CLM-9', amount: '3500' }], adjudicated, '3500');
    expect(exact.allocations).toEqual([
      { lineNo: 1, itemId: 'x', amount: '2500.0000' },
      { lineNo: 1, itemId: 'y', amount: '1000.0000' },
    ]);
    // Paying more than approved falls back to FIFO for the excess (payer changed its mind, still within open).
    const more = planAllocations([{ lineNo: 1, invoiceNumber: 'INV-9', claimNumber: 'CLM-9', amount: '3700' }], adjudicated, '3700');
    expect(more.allocations).toEqual([
      { lineNo: 1, itemId: 'x', amount: '2700.0000' },
      { lineNo: 1, itemId: 'y', amount: '1000.0000' },
    ]);
  });

  it('buckets days past due', () => {
    expect([-5, 0, 1, 30, 31, 61, 91, 180, 181].map(bucketFor)).toEqual(['current', 'current', 'd1_30', 'd1_30', 'd31_60', 'd61_90', 'd91_180', 'd91_180', 'd180_plus']);
  });
});
