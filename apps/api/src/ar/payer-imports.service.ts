import { Injectable } from '@nestjs/common';
import { Claim, ClaimLine, ClaimStatus, PayerImport, PayerImportCheck, PayerImportKind, PayerImportLine, PayerImportOutcome, Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { createHash } from 'crypto';
import {
  d, Decimal, parseCsv, parsePayerFile, PayerFileError, payerFileTemplate, payerFileTemplateNotes, PayerFileKind, PAYER_FILE_COLUMNS, Permission, spreadDecision, toCsv,
} from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DomainError, isUniqueViolation, NotFound } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { nextDocNo } from '../payroll/payroll-common';
import { dec, iso, resolveAccounts, s4, sumDec } from './ar-common';
import { canTransition, claimStatusFor, ClaimsService, LineDecision } from './claims.service';
import { ReceiptsService } from './receipts.service';

export const PAYER_FILE_MAX_BYTES = 5 * 1024 * 1024;
const PERM: Record<PayerImportKind, Permission> = { REMITTANCE: Permission.AR_MANAGE, CLAIM_STATUS: Permission.CLAIMS_MANAGE };
const KIND_LABEL: Record<PayerImportKind, string> = { REMITTANCE: 'remittance', CLAIM_STATUS: 'claim status' };
const OPEN_CLAIM: ClaimStatus[] = ['SUBMITTED', 'ACKNOWLEDGED', 'QUERIED', 'RESUBMITTED'];

type Row = Omit<Prisma.PayerImportLineCreateManyInput, 'importId'>;
type Plan = { rowNo: number; check: PayerImportCheck; message: string | null; invoiceId?: string | null; claimId?: string | null; expectedApplied?: string | null };
type ClaimWithLines = Claim & { lines: (ClaimLine & { item: { line: { sourceLineId: string; lineNo: number } } })[] };
type DecisionPlan = { claim: ClaimWithLines; decided: Map<string, LineDecision>; date: string; payerReference: string | null; rowNos: number[] };

const money = (v: Prisma.Decimal | string | null | undefined) => (v === null || v === undefined ? null : dec(v as Prisma.Decimal));
const f2 = (v: Decimal) => {
  const [i, f] = v.toFixed(2).split('.');
  return `${i.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${f}`;
};
const sameDecision = (claim: ClaimWithLines, decided: Map<string, LineDecision>) =>
  claim.adjudicatedAt && claim.lines.every((l) => { const x = decided.get(l.id); return !x || (dec(l.approvedAmount).eq(x.approved) && dec(l.rejectedAmount).eq(x.rejected)); });

/**
 * Remittance advices and claim status statements uploaded from SHA and insurers' files (CSV or Excel).
 *
 * Upload (maker) reads the file, keeps only the columns FinTrack uses, and previews every row: what it matches,
 * what applying will do, and why a row is an error (blocks the file) or a warning (the row is skipped or its money
 * stays unapplied). Apply (a different person) re-checks against the books as they are then and does it all in one
 * transaction: claim decisions first, then one remittance per payment reference, auto-matched like a typed one.
 */
@Injectable()
export class PayerImportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly receipts: ReceiptsService,
    private readonly claims: ClaimsService,
    private readonly audit: AuditService,
  ) {}

  // ───────────── templates ─────────────

  async template(kind: PayerFileKind, format: 'CSV' | 'XLSX') {
    const name = kind === 'REMITTANCE' ? 'fintrack-remittance-template' : 'fintrack-claim-status-template';
    if (format === 'CSV') return { content: Buffer.from('﻿' + toCsv(payerFileTemplate(kind)), 'utf8'), contentType: 'text/csv; charset=utf-8', fileName: `${name}.csv` };
    const wb = new ExcelJS.Workbook();
    wb.creator = 'FinTrack';
    const ws = wb.addWorksheet(kind === 'REMITTANCE' ? 'Remittance' : 'Claim status');
    const cols = PAYER_FILE_COLUMNS[kind];
    const [head, ...examples] = payerFileTemplate(kind);
    ws.addRow(head).font = { bold: true };
    for (const e of examples) {
      // Amounts as numbers and dates as dates, the way a payer's own export would hold them.
      ws.addRow(e.map((v, i) => (!v ? null : cols[i].type === 'amount' ? Number(v) : cols[i].type === 'date' ? new Date(`${v}T00:00:00Z`) : v)));
    }
    cols.forEach((c, i) => {
      const col = ws.getColumn(i + 1);
      col.width = Math.max(14, head[i].length + 4);
      if (c.type === 'amount') col.numFmt = '#,##0.00';
      if (c.type === 'date') col.numFmt = 'yyyy-mm-dd';
    });
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    const notes = wb.addWorksheet('Notes');
    notes.addRow([`FinTrack ${KIND_LABEL[kind]} upload. Fill the first sheet, one row per ${kind === 'REMITTANCE' ? 'invoice paid' : 'claim (or claim line)'}. Replace the example rows. Payers' own files are accepted too: columns are found by their headings.`]);
    notes.addRow([]);
    payerFileTemplateNotes(kind).forEach((r, i) => { const row = notes.addRow(r); if (i === 0) row.font = { bold: true }; });
    notes.getColumn(1).width = 22; notes.getColumn(2).width = 10; notes.getColumn(3).width = 80; notes.getColumn(4).width = 80;
    return { content: Buffer.from(await wb.xlsx.writeBuffer()), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', fileName: `${name}.xlsx` };
  }

  // ───────────── upload and preview ─────────────

  async upload(user: AuthUser, input: { companyId: string; payerId: string; kind: PayerImportKind; fileName: string; content: string; bankMappingKey?: string }) {
    assertScope(user, PERM[input.kind], input.companyId);
    const buf = Buffer.from(input.content, 'base64');
    if (!buf.length) throw new DomainError('INVALID_FILE', 'The file is empty', 422);
    if (buf.length > PAYER_FILE_MAX_BYTES) throw new DomainError('INVALID_FILE', 'The file is larger than 5 MB; split it into smaller files', 422);
    const { cells, format } = await readCells(input.fileName, buf);
    let parsed;
    try {
      parsed = parsePayerFile(input.kind, cells);
    } catch (e) {
      if (e instanceof PayerFileError) throw new DomainError('INVALID_FILE', e.message, 422);
      throw e;
    }
    const sha = createHash('sha256').update(buf).digest('hex');
    const rows: Row[] = parsed.rows.map((r) => {
      const v = r.values;
      return {
        rowNo: r.rowNo, paymentReference: v.paymentReference ?? null, paymentDate: v.paymentDate ? new Date(v.paymentDate) : null, currency: v.currency ?? null, invoiceNumber: v.invoiceNumber ?? null,
        claimNumber: v.claimNumber ?? null, lineId: v.lineId ?? null, payerStatus: (v.status as ClaimStatus | null) ?? null, statusDate: v.statusDate ? new Date(v.statusDate) : null,
        claimedAmount: v.claimedAmount ?? null, approvedAmount: v.approvedAmount ?? null, rejectedAmount: v.rejectedAmount ?? null, paidAmount: v.paidAmount ?? null,
        reasonCode: v.reasonCode ?? null, reason: v.reason ?? null, payerReference: v.payerReference ?? null,
        check: r.errors.length ? 'ERROR' : 'OK', message: r.errors.join('; ') || null,
      };
    });
    return this.prisma.tx(async (tx) => {
      // Two people uploading the same file at once: the unique index on live files lets only one through.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payer-file:${input.companyId}:${sha}`}))`;
      const payer = await tx.payer.findUnique({ where: { id: input.payerId } });
      if (!payer || payer.companyId !== input.companyId) throw NotFound('Payer', input.payerId);
      const live = await tx.payerImport.findFirst({ where: { companyId: input.companyId, kind: input.kind, fileSha256: sha, status: { in: ['DRAFT', 'APPLIED'] } } });
      if (live) throw new DomainError('DUPLICATE_FILE', `This file was already uploaded as ${live.importNo} (${live.status.toLowerCase()})`, 409, { id: live.id });
      const lines = rows.map((r) => ({ ...r, paymentDate: r.paymentDate as Date | null, statusDate: r.statusDate as Date | null })) as unknown as PayerImportLine[];
      const plans = input.kind === 'REMITTANCE'
        ? (await this.planRemittance(tx, input.companyId, payer.id, lines, input.bankMappingKey ?? null)).plans
        : (await this.planClaimStatus(tx, input.companyId, payer.id, lines)).plans;
      const byRow = new Map(plans.map((p) => [p.rowNo, p]));
      const final = rows.map((r) => {
        const p = byRow.get(r.rowNo);
        return p ? { ...r, check: p.check, message: p.message, invoiceId: p.invoiceId ?? null, claimId: p.claimId ?? null, expectedApplied: p.expectedApplied ?? null } : r;
      });
      const importNo = await nextDocNo(tx, input.companyId, 'PAYER_IMPORT', 'UPL');
      const imp = await tx.payerImport.create({
        data: {
          companyId: input.companyId, importNo, kind: input.kind, payerId: payer.id, fileName: input.fileName.slice(0, 200), format, fileSha256: sha,
          bankMappingKey: input.kind === 'REMITTANCE' ? input.bankMappingKey ?? null : null, headerRow: parsed.headerRow, mapping: parsed.mapped, ignored: parsed.ignored,
          rowCount: final.length, errorCount: final.filter((r) => r.check === 'ERROR').length, warningCount: final.filter((r) => r.check === 'WARNING').length,
          totalPaid: s4(sumDec(final, (r) => d(r.paidAmount ?? 0))), createdBy: user.id,
          lines: { createMany: { data: final } },
        },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PAYER_FILE_UPLOADED', entityType: 'payer_import', entityId: imp.id, companyId: input.companyId, data: { importNo, kind: input.kind, fileName: imp.fileName, sha256: sha, rows: imp.rowCount, errors: imp.errorCount, ignoredColumns: parsed.ignored } });
      return this.load(tx, imp.id);
    }, { timeout: 60000 }).catch((e) => {
      if (isUniqueViolation(e) || String((e as Error)?.message).includes('ar_payer_imports_live_file_key')) throw new DomainError('DUPLICATE_FILE', 'This file was already uploaded', 409);
      throw e;
    });
  }

  /**
   * What applying a remittance file would do, row by row, against the books as they are now. Payments are grouped
   * by reference (one remittance each); rows paid 0 only carry a decision. Decisions are recorded on claims that
   * the payer has not decided yet.
   */
  private async planRemittance(tx: Tx, companyId: string, payerId: string, rows: PayerImportLine[], bankMappingKey: string | null) {
    const company = await tx.company.findUniqueOrThrow({ where: { id: companyId } });
    const plans = new Map<number, Plan>();
    const warn = (rowNo: number, msg: string, extra: Partial<Plan> = {}) => {
      const p = plans.get(rowNo) ?? { rowNo, check: 'OK' as PayerImportCheck, message: null };
      plans.set(rowNo, { ...p, ...extra, check: p.check === 'ERROR' ? 'ERROR' : msg ? 'WARNING' : p.check, message: [p.message, msg].filter(Boolean).join('; ') || null });
    };
    const fail = (rowNo: number, msg: string) => {
      const p = plans.get(rowNo) ?? { rowNo, check: 'OK' as PayerImportCheck, message: null };
      plans.set(rowNo, { ...p, check: 'ERROR', message: [p.message, msg].filter(Boolean).join('; ') });
    };
    const note = (rowNo: number, msg: string, extra: Partial<Plan> = {}) => {
      const p = plans.get(rowNo) ?? { rowNo, check: 'OK' as PayerImportCheck, message: null };
      plans.set(rowNo, { ...p, ...extra, message: [p.message, msg].filter(Boolean).join('; ') || null });
    };
    for (const r of rows) if (r.check === 'ERROR') plans.set(r.rowNo, { rowNo: r.rowNo, check: 'ERROR', message: r.message });
    const ok = rows.filter((r) => r.check !== 'ERROR');

    // The same invoice (and claim/line) twice in one payment is almost always a file mistake.
    const seen = new Map<string, number>();
    for (const r of ok) {
      const k = [r.paymentReference, r.invoiceNumber, r.claimNumber, r.lineId].map((x) => (x ?? '').toUpperCase()).join('|');
      if (seen.has(k)) fail(r.rowNo, `Same payment, invoice and claim as row ${seen.get(k)}`);
      else seen.set(k, r.rowNo);
    }

    // Payment groups: one reference, one date, one currency.
    const groups = new Map<string, PayerImportLine[]>();
    for (const r of ok) groups.set(r.paymentReference!, [...(groups.get(r.paymentReference!) ?? []), r]);
    const payments: { reference: string; date: string; currency: string; rows: PayerImportLine[]; bankMappingKey: string; skip: boolean }[] = [];
    for (const [ref, g] of groups) {
      const dates = new Set(g.map((r) => iso(r.paymentDate!)));
      const ccys = new Set(g.map((r) => (r.currency ?? company.baseCurrency).toUpperCase()));
      if (dates.size > 1 || ccys.size > 1) { g.forEach((r) => fail(r.rowNo, `Payment ${ref} has more than one ${dates.size > 1 ? 'date' : 'currency'} in the file`)); continue; }
      const currency = [...ccys][0];
      const key = bankMappingKey ?? (currency !== company.baseCurrency ? `BANK:${currency}` : 'BANK:DEFAULT');
      const total = sumDec(g, (r) => dec(r.paidAmount!));
      const dup = await tx.remittance.findUnique({ where: { companyId_party_reference: { companyId, party: 'PAYER', reference: ref } } });
      if (dup) { g.forEach((r) => warn(r.rowNo, `Payment ${ref} is already recorded; skipped`)); payments.push({ reference: ref, date: [...dates][0], currency, rows: g, bankMappingKey: key, skip: true }); continue; }
      if (total.gt(0)) {
        try { await resolveAccounts(tx, companyId, [key, 'AR_UNAPPLIED']); } catch { g.forEach((r) => fail(r.rowNo, `No bank account is mapped for ${key}`)); continue; }
      }
      payments.push({ reference: ref, date: [...dates][0], currency, rows: g, bankMappingKey: key, skip: false });
    }

    // Invoices and claims named in the file.
    const numbers = [...new Set(ok.map((r) => r.invoiceNumber!).filter(Boolean))];
    const invoices = await tx.arInvoice.findMany({ where: { companyId, invoiceNumber: { in: numbers, mode: 'insensitive' }, status: { not: 'REVERSED' } }, orderBy: { sourceVersion: 'desc' } });
    const invByNo = new Map<string, (typeof invoices)[number]>();
    for (const i of invoices) if (!invByNo.has(i.invoiceNumber.toUpperCase())) invByNo.set(i.invoiceNumber.toUpperCase(), i);
    const claimsByNo = await this.loadClaims(tx, companyId, ok.map((r) => r.claimNumber));
    for (const r of ok) {
      const inv = invByNo.get(r.invoiceNumber!.toUpperCase());
      if (!inv) warn(r.rowNo, `Invoice ${r.invoiceNumber} not found; the money will stay unapplied`);
      else if (inv.payerId !== payerId) warn(r.rowNo, `Invoice ${r.invoiceNumber} is billed to another payer; the money will stay unapplied`, { invoiceId: inv.id });
      else note(r.rowNo, '', { invoiceId: inv.id });
      if (r.claimNumber) {
        const c = claimsByNo.get(r.claimNumber.toUpperCase());
        if (!c) warn(r.rowNo, `Claim ${r.claimNumber} not found; matched by invoice only`);
        else if (c.payerId !== payerId || (inv && c.invoiceId !== inv.id)) warn(r.rowNo, `Claim ${r.claimNumber} is for another ${c.payerId !== payerId ? 'payer' : 'invoice'}`);
        else note(r.rowNo, '', { claimId: c.id });
      }
    }

    // Decisions carried by the advice (approved / rejected), per claim.
    const decisions: DecisionPlan[] = [];
    const withDecision = ok.filter((r) => plans.get(r.rowNo)?.claimId && (r.approvedAmount !== null || r.rejectedAmount !== null) && plans.get(r.rowNo)?.check !== 'ERROR');
    const byClaim = new Map<string, PayerImportLine[]>();
    for (const r of withDecision) byClaim.set(r.claimNumber!.toUpperCase(), [...(byClaim.get(r.claimNumber!.toUpperCase()) ?? []), r]);
    for (const [no, g] of byClaim) {
      const claim = claimsByNo.get(no)!;
      const amounts = g.map((r) => {
        const approved = money(r.approvedAmount) ?? money(r.paidAmount)!;
        const claimed = money(r.claimedAmount);
        const rejected = money(r.rejectedAmount) ?? (claimed ? Decimal.max(0, claimed.minus(approved)) : d(0));
        return { r, approved, rejected };
      });
      const res = this.decisionFor(claim, amounts.map((a) => ({ lineId: a.r.lineId, approved: a.approved, rejected: a.rejected, reason: a.r.reasonCode ?? a.r.reason?.slice(0, 60) ?? null })));
      const rowNos = g.map((r) => r.rowNo);
      if ('error' in res) { rowNos.forEach((n) => warn(n, `Decision on claim ${claim.claimNumber} not recorded: ${res.error}`)); continue; }
      if (!OPEN_CLAIM.includes(claim.status)) {
        if (!sameDecision(claim, res.decided)) rowNos.forEach((n) => warn(n, `Claim ${claim.claimNumber} is already ${claim.status.toLowerCase().replace('_', ' ')}; the file's decision is not recorded`));
        continue;
      }
      const to = claimStatusFor(claim.lines.map((l) => { const x = res.decided.get(l.id); return x ? { status: lineStatus(x, dec(l.claimedAmount)), approvedAmount: x.approved.toFixed(4) } : l; }));
      if (!canTransition(claim.status, to)) { rowNos.forEach((n) => warn(n, `Claim ${claim.claimNumber} cannot go from ${claim.status} to ${to}`)); continue; }
      rowNos.forEach((n) => note(n, `Records claim ${claim.claimNumber} as ${to.toLowerCase().replace('_', ' ')}`));
      decisions.push({ claim, decided: res.decided, date: iso(g[0].paymentDate!), payerReference: g[0].paymentReference, rowNos });
    }

    // Matching preview (does not lock or change anything).
    for (const p of payments.filter((x) => !x.skip)) {
      const paid = p.rows.filter((r) => dec(r.paidAmount!).gt(0) && plans.get(r.rowNo)?.check !== 'ERROR');
      if (!paid.length) continue;
      const advice = paid.map((r, i) => ({ lineNo: i + 1, invoiceNumber: r.invoiceNumber!, sourceLineId: r.lineId, claimNumber: r.claimNumber, amount: s4(dec(r.paidAmount!)) }));
      const plan = await this.receipts.planMatch(tx, companyId, payerId, advice, s4(sumDec(paid, (r) => dec(r.paidAmount!))), false);
      paid.forEach((r, i) => {
        const applied = sumDec(plan.allocations.filter((a) => a.lineNo === i + 1), (a) => d(a.amount));
        // An invoice already reported as unknown needs no second note saying its money is unapplied.
        const residues = plan.residues.filter((x) => x.lineNo === i + 1 && !(x.reason === 'NO_MATCH' && plans.get(r.rowNo)?.message?.includes('will stay unapplied')));
        if (residues.length) warn(r.rowNo, residues.map((x) => `${f2(d(x.amount))} unapplied: ${x.message}`).join('; '), { expectedApplied: s4(applied) });
        else note(r.rowNo, '', { expectedApplied: s4(applied) });
      });
    }
    return { plans: [...plans.values()], payments, decisions };
  }

  /** What applying a claim status file would do. One row per claim, or one row per claim line (with Line ID). */
  private async planClaimStatus(tx: Tx, companyId: string, payerId: string, rows: PayerImportLine[]) {
    const plans = new Map<number, Plan>();
    const set = (rowNo: number, check: PayerImportCheck, message: string | null, extra: Partial<Plan> = {}) => plans.set(rowNo, { rowNo, check, message, ...extra });
    for (const r of rows) if (r.check === 'ERROR') set(r.rowNo, 'ERROR', r.message);
    const ok = rows.filter((r) => r.check !== 'ERROR');
    const claimsByNo = await this.loadClaims(tx, companyId, ok.map((r) => r.claimNumber));
    const decisions: DecisionPlan[] = [];
    const changes: { claim: Claim; to: ClaimStatus; date: string; note: string | null; payerReference: string | null; rowNo: number }[] = [];

    const byClaim = new Map<string, PayerImportLine[]>();
    for (const r of ok) byClaim.set(r.claimNumber!.toUpperCase(), [...(byClaim.get(r.claimNumber!.toUpperCase()) ?? []), r]);
    for (const [no, g] of byClaim) {
      const all = (check: PayerImportCheck, msg: string, extra: Partial<Plan> = {}) => g.forEach((r) => set(r.rowNo, check, msg, extra));
      if (g.length > 1 && g.some((r) => !r.lineId)) { all('ERROR', `Claim ${g[0].claimNumber} appears ${g.length} times; give the Line ID on each row or one row for the claim`); continue; }
      if (new Set(g.map((r) => r.lineId)).size < g.length) { all('ERROR', `Claim ${g[0].claimNumber} has the same line twice`); continue; }
      if (new Set(g.map((r) => r.payerStatus && ['APPROVED', 'PARTIALLY_APPROVED', 'REJECTED'].includes(r.payerStatus) ? 'DECISION' : r.payerStatus)).size > 1) { all('ERROR', `Claim ${g[0].claimNumber} has a decision and a status change in the same file`); continue; }
      const claim = claimsByNo.get(no);
      if (!claim) { all('WARNING', `Claim ${g[0].claimNumber} not found; skipped`); continue; }
      const extra = { claimId: claim.id, invoiceId: claim.invoiceId };
      if (claim.payerId !== payerId) { all('WARNING', `Claim ${claim.claimNumber} is for another payer; skipped`, extra); continue; }
      const inv = g.find((r) => r.invoiceNumber)?.invoiceNumber;
      if (inv) {
        const claimInv = await tx.arInvoice.findUnique({ where: { id: claim.invoiceId }, select: { invoiceNumber: true } });
        if (claimInv && claimInv.invoiceNumber.toUpperCase() !== inv.toUpperCase()) { all('WARNING', `Claim ${claim.claimNumber} is for invoice ${claimInv.invoiceNumber}, not ${inv}; skipped`, extra); continue; }
      }
      const status = g[0].payerStatus!;
      const date = iso(g[0].statusDate!);
      if (!['APPROVED', 'PARTIALLY_APPROVED', 'REJECTED'].includes(status)) {
        if (claim.status === status) { all('WARNING', `Claim ${claim.claimNumber} is already ${status.toLowerCase()}; no change`, extra); continue; }
        if (!canTransition(claim.status, status)) { all('WARNING', `Claim ${claim.claimNumber} is ${claim.status.toLowerCase().replace('_', ' ')} and cannot become ${status.toLowerCase()}; skipped`, extra); continue; }
        all('OK', `Marks claim ${claim.claimNumber} ${status.toLowerCase()}`, extra);
        changes.push({ claim, to: status, date, note: g[0].reason ? [g[0].reasonCode, g[0].reason].filter(Boolean).join(' ') : g[0].reasonCode, payerReference: g[0].payerReference, rowNo: g[0].rowNo });
        continue;
      }
      const res = this.decisionFor(claim, g.map((r) => {
        const claimed = r.lineId ? claim.lines.find((l) => l.item.line.sourceLineId === r.lineId)?.claimedAmount : claim.claimedAmount;
        const c = claimed ? dec(claimed) : d(0);
        let approved = money(r.approvedAmount);
        let rejected = money(r.rejectedAmount);
        if (!approved && !rejected) { approved = status === 'REJECTED' ? d(0) : c; rejected = status === 'REJECTED' ? c : d(0); }
        approved ??= Decimal.max(0, c.minus(rejected!));
        rejected ??= Decimal.max(0, c.minus(approved));
        return { lineId: r.lineId, approved, rejected, reason: r.reasonCode ?? r.reason?.slice(0, 60) ?? null };
      }));
      if ('error' in res) { all('WARNING', `${res.error}; skipped`, extra); continue; }
      if (sameDecision(claim, res.decided)) { all('WARNING', `Claim ${claim.claimNumber} already has this decision; no change`, extra); continue; }
      const to = claimStatusFor(claim.lines.map((l) => { const x = res.decided.get(l.id); return x ? { status: lineStatus(x, dec(l.claimedAmount)), approvedAmount: x.approved.toFixed(4) } : l; }));
      if (!canTransition(claim.status, to)) { all('WARNING', `Claim ${claim.claimNumber} is ${claim.status.toLowerCase().replace('_', ' ')} and cannot become ${to.toLowerCase().replace('_', ' ')}; skipped`, extra); continue; }
      const ap = sumDec([...res.decided.values()], (x) => x.approved);
      const rj = sumDec([...res.decided.values()], (x) => x.rejected);
      all('OK', `Records claim ${claim.claimNumber} as ${to.toLowerCase().replace('_', ' ')}: approved ${f2(ap)}, rejected ${f2(rj)}`, extra);
      decisions.push({ claim, decided: res.decided, date, payerReference: g[0].payerReference, rowNos: g.map((r) => r.rowNo) });
    }
    return { plans: [...plans.values()], decisions, changes };
  }

  /** Turn file amounts into per-line decisions: by Line ID, or a claim-level amount spread over the lines. */
  private decisionFor(claim: ClaimWithLines, items: { lineId: string | null; approved: Decimal; rejected: Decimal; reason: string | null }[]): { decided: Map<string, LineDecision> } | { error: string } {
    const decided = new Map<string, LineDecision>();
    const lines = [...claim.lines].sort((a, b) => a.item.line.lineNo - b.item.line.lineNo);
    const claimLevel = items.filter((i) => !i.lineId);
    if (claimLevel.length) {
      const approved = sumDec(claimLevel, (i) => i.approved);
      const rejected = sumDec(claimLevel, (i) => i.rejected);
      if (approved.plus(rejected).gt(dec(claim.claimedAmount))) return { error: `Approved plus rejected (${f2(approved.plus(rejected))}) is more than claim ${claim.claimNumber} claimed (${f2(dec(claim.claimedAmount))})` };
      for (const s of spreadDecision(lines.map((l) => ({ id: l.id, claimed: s4(dec(l.claimedAmount)) })), s4(approved), s4(rejected))) {
        if (d(s.approved).plus(d(s.rejected)).gt(0)) decided.set(s.id, { approved: d(s.approved), rejected: d(s.rejected), reason: claimLevel.find((i) => i.reason)?.reason ?? null });
      }
    }
    for (const i of items.filter((x) => x.lineId)) {
      const l = lines.find((x) => x.item.line.sourceLineId === i.lineId);
      if (!l) return { error: `Claim ${claim.claimNumber} has no line ${i.lineId}` };
      if (i.approved.plus(i.rejected).gt(dec(l.claimedAmount))) return { error: `Line ${i.lineId}: approved plus rejected is more than claimed ${f2(dec(l.claimedAmount))}` };
      decided.set(l.id, { approved: i.approved, rejected: i.rejected, reason: i.reason });
    }
    if (!decided.size) return { error: `Nothing to record on claim ${claim.claimNumber}` };
    return { decided };
  }

  private async loadClaims(tx: Tx, companyId: string, numbers: (string | null)[]) {
    const nos = [...new Set(numbers.filter((x): x is string => !!x))];
    const claims: ClaimWithLines[] = nos.length
      ? await tx.claim.findMany({ where: { companyId, claimNumber: { in: nos, mode: 'insensitive' } }, include: { lines: { include: { item: { select: { line: { select: { sourceLineId: true, lineNo: true } } } } } } } })
      : [];
    return new Map(claims.map((c) => [c.claimNumber.toUpperCase(), c]));
  }

  // ───────────── apply, reject, cancel ─────────────

  async apply(user: AuthUser, id: string) {
    const head = await this.prisma.payerImport.findUnique({ where: { id } });
    if (!head) throw NotFound('Upload', id);
    assertScope(user, PERM[head.kind], head.companyId);
    return this.prisma.tx(async (tx) => {
      const imp = await this.lockDraft(tx, id);
      if (imp.createdBy === user.id) throw new DomainError('SOD_VIOLATION', `You uploaded ${imp.importNo}; another person must apply it`, 403);
      if (imp.errorCount > 0) throw new DomainError('FILE_HAS_ERRORS', `${imp.importNo} has ${imp.errorCount} row(s) in error; fix the file and upload it again`, 409);
      const rows = await tx.payerImportLine.findMany({ where: { importId: id }, orderBy: { rowNo: 'asc' } });
      // Serialise applies for one payer so two files cannot decide the same claim or settle the same items at once.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payer-import:${imp.payerId}`}))`;
      const outcome = new Map<number, { outcome: PayerImportOutcome; note: string | null; remittanceId?: string; applied?: string }>();
      const result = imp.kind === 'REMITTANCE' ? await this.applyRemittance(tx, user, imp, rows, outcome) : await this.applyClaimStatus(tx, user, imp, rows, outcome);
      for (const r of rows) {
        const o = outcome.get(r.rowNo) ?? { outcome: 'SKIPPED' as PayerImportOutcome, note: r.message };
        await tx.payerImportLine.update({ where: { id: r.id }, data: { outcome: o.outcome, outcomeNote: o.note?.slice(0, 1000) ?? null, remittanceId: o.remittanceId ?? null, appliedAmount: o.applied ?? null } });
      }
      await tx.payerImport.update({ where: { id }, data: { status: 'APPLIED', decidedBy: user.id, decidedAt: new Date(), result } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PAYER_FILE_APPLIED', entityType: 'payer_import', entityId: id, companyId: imp.companyId, data: { importNo: imp.importNo, ...result } });
      return this.load(tx, id);
    }, { timeout: 120000 });
  }

  private async applyRemittance(tx: Tx, user: AuthUser, imp: PayerImport, rows: PayerImportLine[], outcome: Map<number, { outcome: PayerImportOutcome; note: string | null; remittanceId?: string; applied?: string }>) {
    const { plans, payments, decisions } = await this.planRemittance(tx, imp.companyId, imp.payerId, rows, imp.bankMappingKey);
    const bad = plans.filter((p) => p.check === 'ERROR');
    if (bad.length) throw new DomainError('FILE_HAS_ERRORS', `Row ${bad[0].rowNo}: ${bad[0].message}`, 409);
    const planOf = new Map(plans.map((p) => [p.rowNo, p]));
    const decidedRows = new Set<number>();
    for (const x of decisions) {
      await this.claims.decide(tx, x.claim, x.decided, { date: x.date, payerReference: x.payerReference, actorId: user.id, source: imp.importNo });
      x.rowNos.forEach((n) => decidedRows.add(n));
    }
    const remittances: { id: string; reference: string; amount: string; currency: string }[] = [];
    let applied = d(0);
    let unapplied = d(0);
    for (const p of payments) {
      if (p.skip) { p.rows.forEach((r) => outcome.set(r.rowNo, { outcome: 'SKIPPED', note: planOf.get(r.rowNo)?.message ?? 'Already recorded' })); continue; }
      const paid = p.rows.filter((r) => dec(r.paidAmount!).gt(0));
      for (const r of p.rows.filter((x) => !dec(x.paidAmount!).gt(0))) {
        outcome.set(r.rowNo, decidedRows.has(r.rowNo) ? { outcome: 'APPLIED', note: planOf.get(r.rowNo)?.message ?? null } : { outcome: 'SKIPPED', note: planOf.get(r.rowNo)?.message ?? 'Nothing paid and no decision to record' });
      }
      if (!paid.length) continue;
      const amount = sumDec(paid, (r) => dec(r.paidAmount!));
      const rem = await this.receipts.createRemittanceInTx(tx, user.id, {
        companyId: imp.companyId, payerId: imp.payerId, reference: p.reference, receivedDate: p.date, currency: p.currency, amount: s4(amount), bankMappingKey: p.bankMappingKey, autoMatch: true,
        lines: paid.map((r) => ({ invoiceNumber: r.invoiceNumber!, sourceLineId: r.lineId ?? undefined, claimNumber: r.claimNumber ?? undefined, amount: s4(dec(r.paidAmount!)) })),
      });
      const remLines = await tx.remittanceLine.findMany({ where: { remittanceId: rem.id }, orderBy: { lineNo: 'asc' } });
      paid.forEach((r, i) => {
        const l = remLines[i];
        const got = dec(l.matchedAmount);
        applied = applied.plus(got);
        unapplied = unapplied.plus(dec(l.amount).minus(got));
        const kind: PayerImportOutcome = got.gte(dec(l.amount)) ? 'APPLIED' : got.gt(0) ? 'PARTLY_APPLIED' : 'UNAPPLIED';
        const decidedNote = decidedRows.has(r.rowNo) ? planOf.get(r.rowNo)?.message?.split('; ').find((m) => m.startsWith('Records claim')) : undefined;
        outcome.set(r.rowNo, { outcome: kind, note: [decidedNote, l.matchNote].filter(Boolean).join('; ') || null, remittanceId: rem.id, applied: s4(got) });
      });
      remittances.push({ id: rem.id, reference: rem.reference, amount: s4(dec(rem.amount)), currency: rem.currency });
    }
    return { remittances, claimsDecided: decisions.length, applied: s4(applied), unapplied: s4(unapplied) } as Prisma.InputJsonObject;
  }

  private async applyClaimStatus(tx: Tx, user: AuthUser, imp: PayerImport, rows: PayerImportLine[], outcome: Map<number, { outcome: PayerImportOutcome; note: string | null }>) {
    const { plans, decisions, changes } = await this.planClaimStatus(tx, imp.companyId, imp.payerId, rows);
    const bad = plans.filter((p) => p.check === 'ERROR');
    if (bad.length) throw new DomainError('FILE_HAS_ERRORS', `Row ${bad[0].rowNo}: ${bad[0].message}`, 409);
    const planOf = new Map(plans.map((p) => [p.rowNo, p]));
    for (const p of plans) outcome.set(p.rowNo, { outcome: 'SKIPPED', note: p.message });
    for (const x of decisions) {
      await this.claims.decide(tx, x.claim, x.decided, { date: x.date, payerReference: x.payerReference, actorId: user.id, source: imp.importNo });
      x.rowNos.forEach((n) => outcome.set(n, { outcome: 'APPLIED', note: planOf.get(n)?.message ?? null }));
    }
    for (const c of changes) {
      await this.claims.changeStatus(tx, c.claim, c.to, { date: c.date, note: c.note, payerReference: c.payerReference, actorId: user.id, source: imp.importNo });
      outcome.set(c.rowNo, { outcome: 'APPLIED', note: planOf.get(c.rowNo)?.message ?? null });
    }
    return { claimsDecided: decisions.length, statusChanges: changes.length, skipped: [...outcome.values()].filter((o) => o.outcome === 'SKIPPED').length } as Prisma.InputJsonObject;
  }

  async reject(user: AuthUser, id: string, reason: string) {
    const head = await this.prisma.payerImport.findUnique({ where: { id } });
    if (!head) throw NotFound('Upload', id);
    assertScope(user, PERM[head.kind], head.companyId);
    return this.prisma.tx(async (tx) => {
      const imp = await this.lockDraft(tx, id);
      if (imp.createdBy === user.id) throw new DomainError('SOD_VIOLATION', `You uploaded ${imp.importNo}; cancel it instead`, 403);
      await tx.payerImport.update({ where: { id }, data: { status: 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PAYER_FILE_REJECTED', entityType: 'payer_import', entityId: id, companyId: imp.companyId, data: { importNo: imp.importNo, reason } });
      return this.load(tx, id);
    });
  }

  /** The uploader withdraws their own draft (e.g. wrong file). */
  async cancel(user: AuthUser, id: string) {
    const head = await this.prisma.payerImport.findUnique({ where: { id } });
    if (!head) throw NotFound('Upload', id);
    assertScope(user, PERM[head.kind], head.companyId);
    return this.prisma.tx(async (tx) => {
      const imp = await this.lockDraft(tx, id);
      if (imp.createdBy !== user.id) throw new DomainError('FORBIDDEN', `Only the person who uploaded ${imp.importNo} can cancel it; reject it instead`, 403);
      await tx.payerImport.update({ where: { id }, data: { status: 'CANCELLED', decidedBy: user.id, decidedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PAYER_FILE_CANCELLED', entityType: 'payer_import', entityId: id, companyId: imp.companyId, data: { importNo: imp.importNo } });
      return this.load(tx, id);
    });
  }

  private async lockDraft(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT id FROM ar_payer_imports WHERE id = ${id}::uuid FOR UPDATE`;
    const imp = await tx.payerImport.findUniqueOrThrow({ where: { id } });
    if (imp.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `${imp.importNo} is ${imp.status.toLowerCase()}`, 409);
    return imp;
  }

  // ───────────── queries ─────────────

  private async load(tx: Tx | PrismaService, id: string) {
    const imp = await tx.payerImport.findUniqueOrThrow({ where: { id }, include: { payer: { select: { code: true, name: true } }, lines: { orderBy: { rowNo: 'asc' } } } });
    const names = await this.userNames(tx, [imp.createdBy, imp.decidedBy]);
    const claimIds = [...new Set(imp.lines.map((l) => l.claimId).filter((x): x is string => !!x))];
    const invoiceIds = [...new Set(imp.lines.map((l) => l.invoiceId).filter((x): x is string => !!x))];
    const remIds = [...new Set(imp.lines.map((l) => l.remittanceId).filter((x): x is string => !!x))];
    const [claims, invoices, rems] = await Promise.all([
      tx.claim.findMany({ where: { id: { in: claimIds } }, select: { id: true, status: true } }),
      tx.arInvoice.findMany({ where: { id: { in: invoiceIds } }, select: { id: true, invoiceNumber: true } }),
      tx.remittance.findMany({ where: { id: { in: remIds } }, select: { id: true, reference: true } }),
    ]);
    const claimStatus = new Map(claims.map((c) => [c.id, c.status]));
    return {
      ...imp, createdByName: names.get(imp.createdBy) ?? null, decidedByName: imp.decidedBy ? names.get(imp.decidedBy) ?? null : null,
      remittances: rems,
      invoiceCount: invoices.length,
      lines: imp.lines.map((l) => ({ ...l, claimStatus: l.claimId ? claimStatus.get(l.claimId) ?? null : null })),
    };
  }

  private async userNames(tx: Tx | PrismaService, ids: (string | null)[]) {
    const users = await tx.user.findMany({ where: { id: { in: ids.filter((x): x is string => !!x) } }, select: { id: true, displayName: true } });
    return new Map(users.map((u) => [u.id, u.displayName]));
  }

  async get(user: AuthUser, id: string) {
    const imp = await this.prisma.payerImport.findUnique({ where: { id } });
    if (!imp) throw NotFound('Upload', id);
    assertScope(user, Permission.AR_READ, imp.companyId);
    return this.load(this.prisma, id);
  }

  async list(user: AuthUser, q: { companyId: string; kind?: PayerImportKind; status?: string; take?: number }) {
    assertScope(user, Permission.AR_READ, q.companyId);
    const rows = await this.prisma.payerImport.findMany({
      where: { companyId: q.companyId, kind: q.kind, status: q.status as PayerImport['status'] | undefined },
      include: { payer: { select: { code: true, name: true } } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(q.take ?? 100, 500),
    });
    const names = await this.userNames(this.prisma, rows.flatMap((r) => [r.createdBy, r.decidedBy]));
    return rows.map((r) => ({ ...r, createdByName: names.get(r.createdBy) ?? null, decidedByName: r.decidedBy ? names.get(r.decidedBy) ?? null : null }));
  }
}

function lineStatus(x: LineDecision, claimed: Decimal): string {
  return x.approved.gte(claimed) ? 'APPROVED' : x.approved.isZero() ? 'REJECTED' : 'PARTIALLY_APPROVED';
}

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
