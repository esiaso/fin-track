import { existsSync } from 'fs';
import { join } from 'path';
import PDFDocument from 'pdfkit';
import ExcelJS from 'exceljs';

export type ColumnKind = 'text' | 'amount' | 'pct' | 'int' | 'date';
export interface PackColumn { key: string; label: string; kind?: ColumnKind; width?: number }
export interface PackTable { title?: string; columns: PackColumn[]; rows: Record<string, unknown>[]; totals?: Record<string, unknown> }
export interface PackSection { code: string; title: string; subtitle?: string; tables: PackTable[]; notes?: string[]; unavailable?: string }
export interface Pack {
  name: string;
  companyName: string;
  currency: string;
  asOf: string;
  from: string;
  to: string;
  facilityName?: string | null;
  generatedAt: string;
  generatedBy: string;
  sections: PackSection[];
}

const BRAND = { magenta: '#BE185D', navy: '#16345B', ink: '#1F2937', muted: '#6B7280', line: '#E5E7EB', zebra: '#F9FAFB' };
const LOGO = [join(__dirname, '../../assets/fintrack-icon.png'), join(process.cwd(), 'assets/fintrack-icon.png')].find((p) => existsSync(p));

const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
export function formatCell(v: unknown, kind: ColumnKind = 'text'): string {
  if (v === null || v === undefined || v === '') return kind === 'text' || kind === 'date' ? '' : '–';
  if (kind === 'amount') return Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (kind === 'pct') return `${Number(v).toFixed(1)}%`;
  if (kind === 'int') return Number(v).toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (kind === 'date') return String(v).slice(0, 10);
  return String(v);
}

// ───────────── PDF ─────────────

export function renderPdf(pack: Pack): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margins: { top: 40, bottom: 44, left: 36, right: 36 }, bufferPages: true, info: { Title: pack.name, Author: 'FinTrack', Subject: `${pack.companyName} management pack`, Creator: 'FinTrack' } });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  const W = doc.page.width - 72;
  const left = 36;

  // Cover
  doc.rect(0, 0, doc.page.width, 8).fill(BRAND.magenta);
  if (LOGO) doc.image(LOGO, left, 60, { height: 48 });
  doc.fillColor(BRAND.navy).font('Helvetica-Bold').fontSize(26).text(pack.name, left, 130, { width: W });
  doc.moveDown(0.3).font('Helvetica').fontSize(14).fillColor(BRAND.ink).text(pack.companyName + (pack.facilityName ? ` · ${pack.facilityName}` : ''));
  doc.moveDown(0.3).fontSize(11).fillColor(BRAND.muted).text(`As of ${pack.asOf} · period ${pack.from} to ${pack.to} · amounts in ${pack.currency}`);
  doc.text(`Generated ${pack.generatedAt.replace('T', ' ').slice(0, 16)} UTC for ${pack.generatedBy}`);
  doc.moveDown(1.5).font('Helvetica-Bold').fontSize(12).fillColor(BRAND.navy).text('Contents');
  doc.moveDown(0.4).font('Helvetica').fontSize(10.5);
  pack.sections.forEach((s, i) => {
    doc.fillColor(s.unavailable ? BRAND.muted : BRAND.ink).text(`${i + 1}.  ${s.title}${s.unavailable ? `  (not included: ${s.unavailable})` : ''}`);
  });

  for (const s of pack.sections) {
    doc.addPage();
    sectionHeader(doc, s, left, W);
    if (s.unavailable) {
      doc.font('Helvetica').fontSize(10).fillColor(BRAND.muted).text(`Not included: ${s.unavailable}`, left, doc.y + 6, { width: W });
      continue;
    }
    for (const t of s.tables) drawTable(doc, t, left, W, s);
    if (s.notes?.length) {
      ensure(doc, 30, s, left, W);
      doc.moveDown(0.6).font('Helvetica-Oblique').fontSize(8).fillColor(BRAND.muted);
      for (const n of s.notes) doc.text(n, left, doc.y, { width: W });
    }
  }

  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - 28;
    doc.moveTo(left, y - 6).lineTo(left + W, y - 6).lineWidth(0.5).strokeColor(BRAND.line).stroke();
    doc.font('Helvetica').fontSize(7.5).fillColor(BRAND.muted);
    doc.text(`FinTrack · ${pack.companyName} · ${pack.name} · as of ${pack.asOf}`, left, y, { width: W / 2, lineBreak: false });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, left + W / 2, y, { width: W / 2, align: 'right', lineBreak: false });
    doc.page.margins.bottom = bottom;
  }
  doc.end();
  return done;
}

function sectionHeader(doc: PDFKit.PDFDocument, s: PackSection, left: number, W: number, cont = false) {
  doc.rect(0, 0, doc.page.width, 6).fill(BRAND.magenta);
  doc.font('Helvetica-Bold').fontSize(15).fillColor(BRAND.navy).text(s.title + (cont ? ' (continued)' : ''), left, 40, { width: W });
  if (s.subtitle && !cont) doc.font('Helvetica').fontSize(9).fillColor(BRAND.muted).text(s.subtitle, left, doc.y + 2, { width: W });
  doc.moveDown(0.6);
}

function ensure(doc: PDFKit.PDFDocument, h: number, s: PackSection, left: number, W: number) {
  if (doc.y + h > doc.page.height - doc.page.margins.bottom) {
    doc.addPage();
    sectionHeader(doc, s, left, W, true);
    return true;
  }
  return false;
}

function drawTable(doc: PDFKit.PDFDocument, t: PackTable, left: number, W: number, s: PackSection) {
  const weights = t.columns.map((c) => c.width ?? (c.kind === undefined || c.kind === 'text' ? 2.2 : c.kind === 'date' ? 1.1 : 1.2));
  const tw = weights.reduce((a, b) => a + b, 0);
  const widths = weights.map((w) => (w / tw) * W);
  const rowH = 14;
  const header = () => {
    let x = left;
    const y = doc.y;
    doc.rect(left, y, W, rowH + 2).fill(BRAND.navy);
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#FFFFFF');
    t.columns.forEach((c, i) => {
      doc.text(c.label, x + 3, y + 4, { width: widths[i] - 6, align: c.kind && c.kind !== 'text' && c.kind !== 'date' ? 'right' : 'left', lineBreak: false, ellipsis: true, height: rowH });
      x += widths[i];
    });
    doc.y = y + rowH + 2;
  };
  const row = (r: Record<string, unknown>, i: number, bold = false) => {
    if (ensure(doc, rowH + 2, s, left, W)) header();
    const y = doc.y;
    if (bold) doc.rect(left, y, W, rowH).fill('#FCE7F3');
    else if (i % 2 === 1) doc.rect(left, y, W, rowH).fill(BRAND.zebra);
    let x = left;
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.5).fillColor(BRAND.ink);
    t.columns.forEach((c, k) => {
      const v = r[c.key];
      const neg = (c.kind === 'amount' || c.kind === 'pct') && (num(v) ?? 0) < 0;
      doc.fillColor(neg ? '#B91C1C' : BRAND.ink).text(formatCell(v, c.kind), x + 3, y + 3.5, { width: widths[k] - 6, align: c.kind && c.kind !== 'text' && c.kind !== 'date' ? 'right' : 'left', lineBreak: false, ellipsis: true, height: rowH });
      x += widths[k];
    });
    doc.y = y + rowH;
  };

  ensure(doc, rowH * 3 + (t.title ? 18 : 0), s, left, W);
  if (t.title) doc.font('Helvetica-Bold').fontSize(10).fillColor(BRAND.navy).text(t.title, left, doc.y + 4, { width: W }).moveDown(0.2);
  header();
  if (!t.rows.length) {
    doc.font('Helvetica-Oblique').fontSize(8).fillColor(BRAND.muted).text('Nothing to report.', left + 3, doc.y + 4, { width: W });
    doc.moveDown(0.8);
    return;
  }
  t.rows.forEach((r, i) => row(r, i));
  if (t.totals) row(t.totals, 0, true);
  doc.moveTo(left, doc.y).lineTo(left + W, doc.y).lineWidth(0.5).strokeColor(BRAND.line).stroke();
  doc.y += 12;
}

// ───────────── Excel ─────────────

const sheetName = (s: string, used: Set<string>) => {
  const base = s.replace(/[[\]:*?/\\]/g, ' ').slice(0, 28).trim();
  let name = base;
  for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base.slice(0, 26)} ${i}`;
  used.add(name.toLowerCase());
  return name;
};

export async function renderXlsx(pack: Pack): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'FinTrack';
  wb.created = new Date(pack.generatedAt);
  wb.title = pack.name;
  const used = new Set<string>();
  const cover = wb.addWorksheet(sheetName('Contents', used), { properties: { tabColor: { argb: 'FFBE185D' } } });
  cover.getColumn(1).width = 34;
  cover.getColumn(2).width = 80;
  cover.addRow([pack.name]).font = { bold: true, size: 16, color: { argb: 'FF16345B' } };
  cover.addRow([pack.companyName + (pack.facilityName ? ` · ${pack.facilityName}` : '')]).font = { size: 12 };
  cover.addRow(['As of', pack.asOf]);
  cover.addRow(['Period', `${pack.from} to ${pack.to}`]);
  cover.addRow(['Currency', pack.currency]);
  cover.addRow(['Generated', `${pack.generatedAt.replace('T', ' ').slice(0, 16)} UTC for ${pack.generatedBy}`]);
  cover.addRow([]);
  cover.addRow(['Section', 'Status']).font = { bold: true };

  for (const s of pack.sections) {
    cover.addRow([s.title, s.unavailable ? `Not included: ${s.unavailable}` : 'Included']);
    if (s.unavailable) continue;
    const ws = wb.addWorksheet(sheetName(s.title, used));
    const maxCols = Math.max(1, ...s.tables.map((t) => t.columns.length));
    ws.addRow([s.title]).font = { bold: true, size: 14, color: { argb: 'FF16345B' } };
    if (s.subtitle) ws.addRow([s.subtitle]).font = { italic: true, color: { argb: 'FF6B7280' } };
    ws.addRow([`${pack.companyName} · as of ${pack.asOf} · ${pack.currency}`]).font = { color: { argb: 'FF6B7280' } };
    const widths = new Array(maxCols).fill(12);
    for (const t of s.tables) {
      ws.addRow([]);
      if (t.title) ws.addRow([t.title]).font = { bold: true, size: 11, color: { argb: 'FF16345B' } };
      const h = ws.addRow(t.columns.map((c) => c.label));
      h.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF16345B' } };
        cell.alignment = { vertical: 'middle', wrapText: true };
      });
      const put = (r: Record<string, unknown>, bold = false) => {
        const row = ws.addRow(t.columns.map((c) => {
          const v = r[c.key];
          if (v === null || v === undefined || v === '') return null;
          if (c.kind === 'amount' || c.kind === 'pct' || c.kind === 'int') return Number(v);
          return c.kind === 'date' ? String(v).slice(0, 10) : String(v);
        }));
        t.columns.forEach((c, i) => {
          const cell = row.getCell(i + 1);
          if (c.kind === 'amount') cell.numFmt = '#,##0.00;[Red]-#,##0.00';
          if (c.kind === 'pct') cell.numFmt = '0.0"%"';
          if (c.kind === 'int') cell.numFmt = '#,##0';
          if (bold) { cell.font = { bold: true }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFCE7F3' } }; }
          widths[i] = Math.min(48, Math.max(widths[i], formatCell(r[c.key], c.kind).length + 2, c.label.length + 2));
        });
      };
      if (!t.rows.length) ws.addRow(['Nothing to report.']).font = { italic: true, color: { argb: 'FF6B7280' } };
      for (const r of t.rows) put(r);
      if (t.totals) put(t.totals, true);
    }
    for (const n of s.notes ?? []) ws.addRow([n]).font = { italic: true, size: 9, color: { argb: 'FF6B7280' } };
    widths.forEach((w, i) => (ws.getColumn(i + 1).width = w));
  }
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf as ArrayBuffer);
}
