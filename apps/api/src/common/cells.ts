import ExcelJS from 'exceljs';
import { parseCsv } from '@fintrack/shared';
import { DomainError } from './errors';

/** CSV (UTF-8, or Windows-1252 as older Excel saves it) or the first sheet of an .xlsx workbook, as text cells. */
export async function readCells(fileName: string, buf: Buffer): Promise<{ cells: string[][]; format: 'CSV' | 'XLSX' }> {
  if (buf.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) throw new DomainError('INVALID_FILE', 'Old Excel (.xls) files cannot be read; save it as .xlsx or CSV', 422);
  if (buf.subarray(0, 2).toString('latin1') === 'PK') {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(buf as unknown as ArrayBuffer);
    } catch {
      throw new DomainError('INVALID_FILE', `${fileName} is not a readable Excel workbook`, 422);
    }
    const ws = wb.worksheets.find((w) => w.state === 'visible' && w.actualRowCount > 0);
    if (!ws) throw new DomainError('INVALID_FILE', 'The workbook has no data', 422);
    const cells: string[][] = [];
    ws.eachRow({ includeEmpty: true }, (row, n) => {
      const out: string[] = [];
      for (let c = 1; c <= ws.columnCount; c++) out.push(cellText(row.getCell(c).value));
      cells[n - 1] = out;
    });
    return { cells: Array.from(cells, (r) => r ?? []), format: 'XLSX' };
  }
  let text = buf.toString('utf8');
  if (text.includes('�')) text = buf.toString('latin1');
  if (/[\u0000-\u0008]/.test(text.slice(0, 2000))) throw new DomainError('INVALID_FILE', `${fileName} is neither CSV nor Excel (.xlsx)`, 422);
  return { cells: parseCsv(text), format: 'CSV' };
}

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 10000) / 10000);
  if (typeof v === 'string' || typeof v === 'boolean') return String(v);
  if ('richText' in v) return v.richText.map((t) => t.text).join('');
  if ('text' in v && typeof v.text === 'string') return v.text;
  if ('result' in v) return cellText(v.result as ExcelJS.CellValue);
  if ('error' in v) return '';
  return '';
}
