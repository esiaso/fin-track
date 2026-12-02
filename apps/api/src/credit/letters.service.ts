import { Injectable, Logger } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import {
  d, DEFAULT_DUNNING_RULES, DEFAULT_LETTER_TEMPLATES, DunningRule, dunningStepFor, LETTER_PLACEHOLDERS, Permission, renderLetter, unknownPlaceholders,
} from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { daysBetween, dec, iso, itemOpen, s4 } from '../ar/ar-common';
import { nextDocNo } from '../payroll/payroll-common';
import { MailerService } from './mailer.service';

const today = () => new Date().toISOString().slice(0, 10);
const money = (x: { toFixed(n: number): string }) => Number(x.toFixed(2)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const STATUS_WORD: Record<string, string> = { ACTIVE: 'active', WATCH: 'on watch', SUSPENDED: 'suspended' };

export interface DunningRuleInput { step: number; code: string; name: string; daysOverdue: number; templateCode: string; active: boolean }

/**
 * Statements and dunning letters (Increment 22): editable letter wording kept as versions, the dunning ladder (rules
 * table), the daily run that produces each step's letter once per item, and dispatch by email (Mailtrap) or print.
 */
@Injectable()
export class LettersService {
  private readonly log = new Logger(LettersService.name);
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly mailer: MailerService) {}

  // ───────────── templates ─────────────

  async ensureTemplates(db: Tx | PrismaService, companyId: string) {
    const have = new Set((await db.letterTemplate.findMany({ where: { companyId }, select: { code: true } })).map((t) => t.code));
    for (const t of DEFAULT_LETTER_TEMPLATES.filter((x) => !have.has(x.code))) {
      try {
        await db.letterTemplate.create({
          data: { companyId, code: t.code, name: t.name, currentVersion: 1, versions: { create: { version: 1, subject: t.subject, body: t.body, reason: 'Starting wording (no approved legal wording yet)', createdBy: SYSTEM_ACTOR_ID } } },
        });
      } catch {
        /* created concurrently */
      }
    }
  }

  async templates(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_READ, companyId);
    await this.ensureTemplates(this.prisma, companyId);
    const rows = await this.prisma.letterTemplate.findMany({ where: { companyId }, include: { versions: { orderBy: { version: 'desc' } } }, orderBy: { code: 'asc' } });
    const names = await this.names(rows.flatMap((t) => t.versions.map((v) => v.createdBy)));
    return {
      placeholders: LETTER_PLACEHOLDERS,
      templates: rows.map((t) => ({
        id: t.id, code: t.code, name: t.name, currentVersion: t.currentVersion,
        current: t.versions.find((v) => v.version === t.currentVersion) ?? null,
        versions: t.versions.map((v) => ({ ...v, createdByName: v.createdBy === SYSTEM_ACTOR_ID ? 'FinTrack (starting wording)' : names.get(v.createdBy) ?? null })),
      })),
    };
  }

  /** Save new wording as the next version. Only holders of credit:admin; a reason is required; unknown placeholders are refused. */
  async saveTemplate(user: AuthUser, templateId: string, x: { subject: string; body: string; reason: string }) {
    const t0 = await this.prisma.letterTemplate.findUnique({ where: { id: templateId } });
    if (!t0) throw NotFound('Letter template', templateId);
    assertScope(user, Permission.CREDIT_ADMIN, t0.companyId);
    const bad = unknownPlaceholders(`${x.subject}\n${x.body}`);
    if (bad.length) throw new DomainError('UNKNOWN_PLACEHOLDER', `Unknown placeholder(s): ${bad.map((b) => `{{${b}}}`).join(', ')}`, 422);
    return this.prisma.tx(async (tx) => {
      const [row] = await tx.$queryRaw<{ current_version: number }[]>`SELECT current_version FROM ar_letter_templates WHERE id = ${templateId}::uuid FOR UPDATE`;
      const cur = await tx.letterTemplateVersion.findUniqueOrThrow({ where: { templateId_version: { templateId, version: row.current_version } } });
      if (cur.subject === x.subject && cur.body === x.body) throw new DomainError('NO_CHANGE', 'The wording is the same as the current version', 422);
      const version = row.current_version + 1;
      const v = await tx.letterTemplateVersion.create({ data: { templateId, version, subject: x.subject, body: x.body, reason: x.reason, createdBy: user.id } });
      await tx.letterTemplate.update({ where: { id: templateId }, data: { currentVersion: version } });
      await this.audit.record(tx, { actorId: user.id, action: 'LETTER_TEMPLATE_CHANGED', entityType: 'ar_letter_template', entityId: templateId, companyId: t0.companyId, data: { code: t0.code, fromVersion: row.current_version, toVersion: version, reason: x.reason } });
      return v;
    });
  }

  // ───────────── dunning rules ─────────────

  async ensureRules(db: Tx | PrismaService, companyId: string) {
    if (await db.dunningRuleRow.count({ where: { companyId } })) return;
    await db.dunningRuleRow.createMany({ data: DEFAULT_DUNNING_RULES.map((r) => ({ companyId, ...r, updatedBy: SYSTEM_ACTOR_ID })), skipDuplicates: true });
  }

  private async rulesFor(db: Tx | PrismaService, companyId: string): Promise<DunningRule[]> {
    await this.ensureRules(db, companyId);
    return (await db.dunningRuleRow.findMany({ where: { companyId }, orderBy: { step: 'asc' } })).map((r) => ({ step: r.step, code: r.code, name: r.name, daysOverdue: r.daysOverdue, templateCode: r.templateCode, active: r.active }));
  }

  async rules(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_READ, companyId);
    return this.rulesFor(this.prisma, companyId);
  }

  /** Replace the ladder. Steps are numbered from 1, days rise with the step, and each names an existing template. */
  async saveRules(user: AuthUser, companyId: string, rules: DunningRuleInput[]) {
    assertScope(user, Permission.CREDIT_ADMIN, companyId);
    const sorted = [...rules].sort((a, b) => a.step - b.step);
    if (!sorted.length) throw new DomainError('VALIDATION', 'Keep at least one step', 422);
    sorted.forEach((r, i) => {
      if (r.step !== i + 1) throw new DomainError('VALIDATION', 'Number the steps 1, 2, 3 … without gaps', 422);
      if (i && r.daysOverdue <= sorted[i - 1].daysOverdue) throw new DomainError('VALIDATION', `Step ${r.step} must come more days past due than step ${r.step - 1}`, 422);
    });
    if (new Set(sorted.map((r) => r.code)).size !== sorted.length) throw new DomainError('VALIDATION', 'Each step needs its own code', 422);
    await this.ensureTemplates(this.prisma, companyId);
    const codes = new Set((await this.prisma.letterTemplate.findMany({ where: { companyId }, select: { code: true } })).map((t) => t.code));
    const missing = sorted.filter((r) => !codes.has(r.templateCode)).map((r) => r.templateCode);
    if (missing.length) throw new DomainError('VALIDATION', `No letter template ${missing.join(', ')}`, 422);
    return this.prisma.tx(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ar_dunning:${companyId}`}))`;
      const before = await this.rulesFor(tx, companyId);
      await tx.dunningRuleRow.deleteMany({ where: { companyId } });
      await tx.dunningRuleRow.createMany({ data: sorted.map((r) => ({ companyId, step: r.step, code: r.code, name: r.name, daysOverdue: r.daysOverdue, templateCode: r.templateCode, active: r.active, updatedBy: user.id })) });
      await this.audit.record(tx, { actorId: user.id, action: 'DUNNING_RULES_CHANGED', entityType: 'company', entityId: companyId, companyId, data: { before, after: sorted } });
      return this.rulesFor(tx, companyId);
    });
  }

  // ───────────── the dunning run ─────────────

  /**
   * Produce the letters due as at `asOf`: each overdue payer item (not in dispute) is placed in the letter for the
   * highest step it has reached, unless that step or a later one already went out for it. One letter per payer, step
   * and currency. Payers with an active payment plan or an open promise to pay are left out. Safe to run repeatedly.
   */
  async runCompany(companyId: string, asOf: string, actorId: string) {
    await this.ensureTemplates(this.prisma, companyId);
    return this.prisma.tx(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ar_dunning:${companyId}`}))`;
      const rules = await this.rulesFor(tx, companyId);
      const byStep = new Map(rules.map((r) => [r.step, r]));
      const company = await tx.company.findUniqueOrThrow({ where: { id: companyId } });
      const paused = new Set([
        ...(await tx.paymentPlan.findMany({ where: { companyId, party: 'PAYER', status: 'ACTIVE' }, select: { payerId: true } })).map((p) => p.payerId!),
        ...(await tx.promiseToPay.findMany({ where: { companyId, party: 'PAYER', status: 'OPEN' }, select: { payerId: true } })).map((p) => p.payerId!),
      ]);
      const items = await tx.arItem.findMany({
        where: { companyId, party: 'PAYER', status: { in: ['POSTED', 'PARTIALLY_SETTLED'] }, controlState: { not: 'DISPUTED' }, dueDate: { lt: new Date(asOf) } },
        include: { invoice: { select: { invoiceNumber: true, invoiceDate: true } } },
      });
      const sent = await tx.$queryRaw<{ item_id: string; step: number }[]>`
        SELECT li.item_id, MAX(li.step)::int AS step FROM ar_letter_items li JOIN ar_letters l ON l.id = li.letter_id
         WHERE l.company_id = ${companyId}::uuid GROUP BY li.item_id`;
      const highest = new Map(sent.map((s) => [s.item_id, s.step]));
      const groups = new Map<string, { payerId: string; currency: string; rule: DunningRule; lines: { item: (typeof items)[number]; days: number; open: ReturnType<typeof itemOpen> }[] }>();
      const at = new Date(asOf);
      for (const it of items) {
        if (!it.payerId || paused.has(it.payerId)) continue;
        const open = itemOpen(it);
        if (open.lte(0)) continue;
        const days = daysBetween(it.dueDate, at);
        const rule = dunningStepFor(days, rules, highest.get(it.id) ?? 0);
        if (!rule) continue;
        const key = `${it.payerId}|${rule.step}|${it.currency}`;
        const g = groups.get(key) ?? { payerId: it.payerId, currency: it.currency, rule, lines: [] };
        g.lines.push({ item: it, days, open });
        groups.set(key, g);
      }
      const accounts = new Map((await tx.creditAccount.findMany({ where: { companyId } })).map((a) => [a.payerId, a]));
      const payers = new Map((await tx.payer.findMany({ where: { companyId } })).map((p) => [p.id, p]));
      const templates = new Map((await tx.letterTemplate.findMany({ where: { companyId }, include: { versions: true } })).map((t) => [t.code, t]));
      const created: { id: string; letterNo: string; payerCode: string; ruleCode: string; items: number; channel: string }[] = [];
      for (const g of [...groups.values()].sort((a, b) => a.rule.step - b.rule.step)) {
        const tpl = templates.get(g.rule.templateCode);
        const version = tpl?.versions.find((v) => v.version === tpl.currentVersion);
        if (!tpl || !version) {
          this.log.warn(`No template ${g.rule.templateCode} for step ${g.rule.code}`);
          continue;
        }
        const payer = payers.get(g.payerId)!;
        const acct = accounts.get(g.payerId);
        const letterNo = await nextDocNo(tx, companyId, 'AR_LETTER', 'LTR');
        const lines = g.lines.sort((a, b) => b.days - a.days);
        const total = lines.reduce((a, l) => a.plus(l.open), d(0));
        const table = [
          'Invoice              Invoice date  Due date      Days past due      Amount due',
          ...lines.map((l) => `${l.item.invoice.invoiceNumber.padEnd(20)} ${iso(l.item.invoice.invoiceDate)}    ${iso(l.item.dueDate)}    ${String(l.days).padStart(13)}  ${money(l.open).padStart(14)}`),
        ].join('\n');
        const vars: Record<string, string> = {
          'company.name': company.name, 'payer.name': payer.name, 'payer.code': payer.code, 'contact.name': acct?.contactName || 'Accounts Payable',
          'letter.number': letterNo, 'letter.date': asOf, 'total.overdue': money(total), currency: g.currency, 'oldest.days': String(lines[0].days), items: table,
          'credit.limit': acct?.creditLimit ? money(dec(acct.creditLimit)) : 'not set', 'credit.status': STATUS_WORD[acct?.status ?? 'ACTIVE'],
        };
        const email = acct?.contactEmail ?? null;
        const letter = await tx.arLetter.create({
          data: {
            companyId, letterNo, payerId: g.payerId, step: g.rule.step, ruleCode: g.rule.code, templateVersionId: version.id, currency: g.currency, totalOverdue: s4(total),
            subject: renderLetter(version.subject, vars), body: renderLetter(version.body, vars), channel: email ? 'EMAIL' : 'PRINT', toEmail: email, createdBy: actorId,
            items: { create: lines.map((l) => ({ itemId: l.item.id, step: g.rule.step, daysPastDue: l.days, openAmount: s4(l.open) })) },
          },
        });
        created.push({ id: letter.id, letterNo, payerCode: payer.code, ruleCode: g.rule.code, items: lines.length, channel: letter.channel });
      }
      if (created.length) await this.audit.record(tx, { actorId, action: 'AR_DUNNING_RUN', entityType: 'company', entityId: companyId, companyId, data: { asOf, letters: created.length, items: created.reduce((a, c) => a + c.items, 0), pausedPayers: paused.size } });
      return { asOf, letters: created, pausedPayers: paused.size, steps: [...byStep.values()].map((r) => r.code) };
    }, { timeout: 60_000 });
  }

  async run(user: AuthUser, companyId: string, asOf?: string) {
    assertScope(user, Permission.AR_MANAGE, companyId);
    return this.runCompany(companyId, asOf ?? today(), user.id);
  }

  /** Worker: produce due letters for every active company (letters wait to be sent or printed by a person). */
  async runAll() {
    for (const c of await this.prisma.company.findMany({ where: { active: true }, select: { id: true } })) {
      try {
        await this.runCompany(c.id, today(), SYSTEM_ACTOR_ID);
      } catch (err) {
        this.log.error(err);
      }
    }
  }

  // ───────────── letters and dispatch ─────────────

  async letters(user: AuthUser, companyId: string, q: { status?: string; payerId?: string }) {
    assertScope(user, Permission.AR_READ, companyId);
    const rows = await this.prisma.arLetter.findMany({
      where: { companyId, status: q.status ? (q.status as never) : undefined, payerId: q.payerId },
      orderBy: { createdAt: 'desc' }, take: 500,
      select: { id: true, letterNo: true, payerId: true, step: true, ruleCode: true, currency: true, totalOverdue: true, subject: true, channel: true, toEmail: true, status: true, attempts: true, lastError: true, sentAt: true, printedAt: true, createdAt: true, _count: { select: { items: true } } },
    });
    const payers = new Map((await this.prisma.payer.findMany({ where: { companyId }, select: { id: true, code: true, name: true } })).map((p) => [p.id, p]));
    return { emailEnabled: this.mailer.enabled, transport: this.mailer.transportName, letters: rows.map((r) => ({ ...r, totalOverdue: s4(dec(r.totalOverdue)), payer: payers.get(r.payerId) ?? null, itemCount: r._count.items })) };
  }

  async letter(user: AuthUser, id: string) {
    const l = await this.prisma.arLetter.findUnique({ where: { id }, include: { items: true } });
    if (!l) throw NotFound('Letter', id);
    assertScope(user, Permission.AR_READ, l.companyId);
    const [payer, version] = await Promise.all([
      this.prisma.payer.findUniqueOrThrow({ where: { id: l.payerId }, select: { code: true, name: true } }),
      this.prisma.letterTemplateVersion.findUniqueOrThrow({ where: { id: l.templateVersionId }, include: { template: { select: { code: true, name: true } } } }),
    ]);
    return { ...l, totalOverdue: s4(dec(l.totalOverdue)), payer, template: { code: version.template.code, name: version.template.name, version: version.version } };
  }

  /** Email the queued (or failed) email letters, or the ones named. Each attempt is logged on the letter. */
  async send(user: AuthUser, companyId: string, ids?: string[]) {
    assertScope(user, Permission.AR_MANAGE, companyId);
    if (!this.mailer.enabled) throw new DomainError('EMAIL_OFF', 'Email is not configured; print the letters instead', 409);
    const rows = await this.prisma.arLetter.findMany({ where: { companyId, channel: 'EMAIL', status: { in: ['QUEUED', 'FAILED'] }, ...(ids?.length ? { id: { in: ids } } : {}) }, orderBy: { letterNo: 'asc' } });
    let sent = 0;
    let failed = 0;
    for (const l of rows) {
      // Claim the letter so two people pressing Send at once do not email it twice.
      const claimed = await this.prisma.arLetter.updateMany({ where: { id: l.id, status: l.status, attempts: l.attempts }, data: { attempts: { increment: 1 } } });
      if (!claimed.count) continue;
      const r = await this.mailer.send({ to: l.toEmail!, subject: l.subject, text: l.body, category: `credit-control-${l.ruleCode.toLowerCase()}` });
      await this.prisma.tx(async (tx) => {
        await tx.arLetter.update({ where: { id: l.id }, data: r.ok ? { status: 'SENT', sentAt: new Date(), providerId: r.providerId ?? null, lastError: null } : { status: 'FAILED', lastError: r.error ?? 'failed' } });
        if (r.ok) await tx.collectionActivity.create({ data: { companyId, party: 'PAYER', payerId: l.payerId, type: l.step === 1 ? 'STATEMENT_SENT' : 'LETTER', note: `${l.letterNo} emailed to ${l.toEmail}: ${l.subject}`, createdBy: user.id } });
        await this.audit.record(tx, { actorId: user.id, action: r.ok ? 'AR_LETTER_SENT' : 'AR_LETTER_FAILED', entityType: 'ar_letter', entityId: l.id, companyId, data: { letterNo: l.letterNo, to: l.toEmail, error: r.error ?? null } });
      });
      if (r.ok) sent++;
      else failed++;
    }
    return { sent, failed };
  }

  /**
   * A PDF of the letters for printing, one letter per page. Letters still queued or failed are marked PRINTED;
   * reprinting a letter already sent or printed changes nothing.
   */
  async print(user: AuthUser, companyId: string, ids?: string[]): Promise<{ pdf: Buffer; count: number }> {
    assertScope(user, Permission.AR_MANAGE, companyId);
    const rows = await this.prisma.arLetter.findMany({
      where: { companyId, ...(ids?.length ? { id: { in: ids } } : { channel: 'PRINT', status: 'QUEUED' }) },
      orderBy: { letterNo: 'asc' },
    });
    if (!rows.length) throw new DomainError('NOTHING_TO_PRINT', 'No letters to print', 422);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId } });
    const accounts = new Map((await this.prisma.creditAccount.findMany({ where: { companyId } })).map((a) => [a.payerId, a]));
    const payers = new Map((await this.prisma.payer.findMany({ where: { companyId } })).map((p) => [p.id, p]));
    const pdf = await renderLetters(rows.map((l) => ({ ...l, companyName: company.name, payerName: payers.get(l.payerId)?.name ?? '', address: accounts.get(l.payerId)?.postalAddress ?? null })));
    await this.prisma.tx(async (tx) => {
      for (const l of rows.filter((x) => x.status === 'QUEUED' || x.status === 'FAILED')) {
        await tx.arLetter.update({ where: { id: l.id }, data: { status: 'PRINTED', printedAt: new Date(), printedBy: user.id } });
        await tx.collectionActivity.create({ data: { companyId, party: 'PAYER', payerId: l.payerId, type: l.step === 1 ? 'STATEMENT_SENT' : 'LETTER', note: `${l.letterNo} printed for posting: ${l.subject}`, createdBy: user.id } });
      }
      await this.audit.record(tx, { actorId: user.id, action: 'AR_LETTERS_PRINTED', entityType: 'company', entityId: companyId, companyId, data: { letters: rows.map((r) => r.letterNo) } });
    });
    return { pdf, count: rows.length };
  }

  private async names(ids: string[]) {
    const rows = await this.prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, displayName: true } });
    return new Map(rows.map((u) => [u.id, u.displayName]));
  }
}

function renderLetters(letters: { letterNo: string; subject: string; body: string; companyName: string; payerName: string; address: string | null; createdAt: Date }[]): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margins: { top: 60, bottom: 60, left: 64, right: 64 }, info: { Title: 'Credit control letters', Creator: 'FinTrack' } });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  letters.forEach((l, i) => {
    if (i) doc.addPage();
    doc.font('Helvetica-Bold').fontSize(14).fillColor('#16345B').text(l.companyName);
    doc.moveDown(0.2).font('Helvetica').fontSize(9).fillColor('#6B7280').text(`Credit Control · ${l.letterNo} · ${iso(l.createdAt)}`);
    doc.moveDown(1.2).fontSize(10.5).fillColor('#1F2937').text(l.payerName);
    if (l.address) doc.text(l.address);
    doc.moveDown(1).font('Helvetica-Bold').text(l.subject);
    doc.moveDown(0.6);
    // Item tables are laid out in fixed columns, so they print in a fixed-width font.
    for (const para of l.body.split('\n')) {
      const tabular = /^\S.{19} \d{4}-\d{2}-\d{2}|^Invoice {10,}/.test(para);
      doc.font(tabular ? 'Courier' : 'Helvetica').fontSize(tabular ? 8.5 : 10.5).text(para || ' ');
    }
  });
  doc.end();
  return done;
}
