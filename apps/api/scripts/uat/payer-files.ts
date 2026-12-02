/**
 * Sample payer files for the UAT cases AR-08 and AR-09, laid out the way SHA's own exports are (a banner above the
 * headings, patient columns FinTrack ignores, a totals line). Patient names and member numbers are made up.
 * Published to docs/uat/files/ by uat:docs; the browser tests upload the same files.
 */
import ExcelJS from 'exceljs';

export const SHA_REMITTANCE_CSV = [
  'SOCIAL HEALTH AUTHORITY',
  'PROVIDER PAYMENT ADVICE - Demo Hospital Nairobi',
  'EFT No,Value Date,Patient Name,SHA Member No,Claim ID,Provider Invoice No,Amount Claimed,Amount Disallowed,Net Paid,Rejection Reason',
  'SHA-EFT-261128-07,28/11/2026,Test Patient A,SHA-M-00000001,SHA-CLM-1012,NBO-INV-24102,"10,600.00",600.00,"10,000.00",Pharmacy above SHA tariff',
  'SHA-EFT-261128-07,28/11/2026,Test Patient B,SHA-M-00000002,SHA-CLM-0877,NBO-INV-23988,"1,200.00",0.00,"1,200.00",',
  ',,,,,TOTAL,"11,800.00",600.00,"11,200.00",',
].join('\r\n') + '\r\n';

export async function shaClaimStatusXlsx(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.created = wb.modified = new Date('2026-11-30T00:00:00Z');
  const ws = wb.addWorksheet('Claims status');
  ws.addRow(['Social Health Authority - Claims status report, Demo Hospital Nairobi']);
  ws.addRow([]);
  ws.addRow(['Claim No', 'Provider Invoice No', 'Claim Status', 'Decision Date', 'Approved Amount', 'Disallowed Amount', 'Rejection Code', 'Remarks', 'Batch No', 'Patient Name']).font = { bold: true };
  const day = new Date('2026-11-29T00:00:00Z');
  ws.addRow(['SHA-CLM-0944', 'NBO-INV-24017', 'Approved', day, 14900, null, null, 'Lab results received', 'SHA-BATCH-1130', 'Test Patient C']);
  ws.addRow(['SHA-CLM-0901', 'NBO-INV-24001', 'Approved', day, 14550, 0, null, 'Tariff cap reviewed', 'SHA-BATCH-1130', 'Test Patient D']);
  ws.addRow(['SHA-CLM-0999', 'NBO-INV-24999', 'Rejected', day, null, 3200, 'R07', 'Not a member on date of service', 'SHA-BATCH-1130', 'Test Patient E']);
  ws.getColumn(4).numFmt = 'dd/mm/yyyy';
  ws.getColumn(5).numFmt = '#,##0.00';
  ws.getColumn(6).numFmt = '#,##0.00';
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function payerFiles() {
  return [
    { name: 'sha-remittance-2026-11-28.csv', content: Buffer.from(SHA_REMITTANCE_CSV, 'utf8') },
    { name: 'sha-claim-status-2026-11-30.xlsx', content: await shaClaimStatusXlsx() },
  ];
}
