import { Injectable, Logger } from '@nestjs/common';
import { CmpDueItem, CmpObligation, ObligationFrequency, ObligationKind } from '@prisma/client';
import { dueState, licenceState, obligationOccurrences, onTimeRate, Permission, ROLE_PERMISSIONS } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { Conflict, DomainError, NotFound } from '../common/errors';
import { MailerService } from '../credit/mailer.service';

const iso = (x: Date) => x.toISOString().slice(0, 10);
const today = () => iso(new Date());
const addDays = (s: string, n: number) => iso(new Date(Date.parse(s + 'T00:00:00Z') + n * 86_400_000));
/** Items are kept a year ahead, to the end of that fiscal year (so all four instalments of next year show). */
const horizon = (from: string) => `${addDays(from, 365).slice(0, 4)}-12-31`;

export interface ObligationInput {
  companyId: string;
  code: string;
  name: string;
  kind: ObligationKind;
  authority: string;
  frequency: ObligationFrequency;
  dueDay: number;
  dueMonthsAfter?: number;
  annualAmount?: string | null;
  ownerRole?: string | null;
  ownerUserId?: string | null;
  note?: string | null;
  /** Generate due items from this date (default today), so a company can start its calendar at go-live. */
  firstDueFrom?: string;
}

/**
 * A starting calendar for a Kenyan hospital (A-GOV-06): payroll returns on the 9th, withholding tax and VAT on the
 * 20th, instalment tax 4 × 25%, the income tax return six months after the year end, and the monthly management
 * accounts. Finance confirms or changes each one; nothing here is legal advice.
 */
export const STANDARD_OBLIGATIONS: Omit<ObligationInput, 'companyId'>[] = [
  { code: 'PAYE', name: 'PAYE return and payment', kind: 'STATUTORY_RETURN', authority: 'KRA', frequency: 'MONTHLY', dueDay: 9, dueMonthsAfter: 1, ownerRole: 'PAYROLL_MANAGER' },
  { code: 'SHIF', name: 'SHIF contributions', kind: 'STATUTORY_RETURN', authority: 'SHA', frequency: 'MONTHLY', dueDay: 9, dueMonthsAfter: 1, ownerRole: 'PAYROLL_MANAGER' },
  { code: 'NSSF', name: 'NSSF contributions', kind: 'STATUTORY_RETURN', authority: 'NSSF', frequency: 'MONTHLY', dueDay: 9, dueMonthsAfter: 1, ownerRole: 'PAYROLL_MANAGER' },
  { code: 'AHL', name: 'Affordable Housing Levy', kind: 'STATUTORY_RETURN', authority: 'KRA', frequency: 'MONTHLY', dueDay: 9, dueMonthsAfter: 1, ownerRole: 'PAYROLL_MANAGER' },
  { code: 'WHT', name: 'Withholding tax return and payment', kind: 'STATUTORY_RETURN', authority: 'KRA', frequency: 'MONTHLY', dueDay: 20, dueMonthsAfter: 1, ownerRole: 'CHIEF_ACCOUNTANT' },
  { code: 'VAT', name: 'VAT return', kind: 'STATUTORY_RETURN', authority: 'KRA', frequency: 'MONTHLY', dueDay: 20, dueMonthsAfter: 1, ownerRole: 'CHIEF_ACCOUNTANT' },
  { code: 'INSTALMENT-TAX', name: 'Instalment tax', kind: 'TAX_PAYMENT', authority: 'KRA', frequency: 'INSTALMENT_TAX', dueDay: 20, dueMonthsAfter: 0, ownerRole: 'CHIEF_ACCOUNTANT' },
  { code: 'CIT-RETURN', name: 'Corporation income tax return', kind: 'STATUTORY_RETURN', authority: 'KRA', frequency: 'ANNUAL', dueDay: 30, dueMonthsAfter: 6, ownerRole: 'CHIEF_ACCOUNTANT' },
  { code: 'MGMT-ACCOUNTS', name: 'Monthly management accounts', kind: 'MANAGEMENT_REPORT', authority: 'Board', frequency: 'MONTHLY', dueDay: 10, dueMonthsAfter: 1, ownerRole: 'FINANCIAL_REPORTING_LEAD' },
];

/**
 * Compliance calendar (increment 24, decision 9): statutory returns, tax payments and management reports with their
 * due dates, owners and the evidence of submission (KPI 5.3), plus the renewals register for licences and
 * accreditations with reminder emails before they expire.
 */
@Injectable()
export class ComplianceService {
  private readonly log = new Logger(ComplianceService.name);
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly mailer: MailerService) {}

  // ───────────── obligations ─────────────

  async obligations(user: AuthUser, companyId: string) {
    assertScope(user, Permission.COMPLIANCE_READ, companyId);
    const rows = await this.prisma.cmpObligation.findMany({ where: { companyId }, orderBy: [{ active: 'desc' }, { code: 'asc' }] });
    const owners = await this.names(rows.map((r) => r.ownerUserId));
    return {
      canAdmin: hasScopedPermission(user, Permission.COMPLIANCE_ADMIN, companyId),
      obligations: rows.map((r) => ({ ...r, annualAmount: r.annualAmount?.toString() ?? null, ownerName: r.ownerUserId ? owners.get(r.ownerUserId) ?? null : null })),
      standard: STANDARD_OBLIGATIONS.filter((s) => !rows.some((r) => r.code === s.code)),
    };
  }

  async createObligation(user: AuthUser, x: ObligationInput) {
    assertScope(user, Permission.COMPLIANCE_ADMIN, x.companyId);
    this.check(x);
    const from = x.firstDueFrom ?? today();
    const o = await this.prisma.tx(async (tx) => {
      if (await tx.cmpObligation.findUnique({ where: { companyId_code: { companyId: x.companyId, code: x.code } } })) throw Conflict('DUPLICATE', `${x.code} is already on the calendar`);
      const o = await tx.cmpObligation.create({
        data: { companyId: x.companyId, code: x.code, name: x.name, kind: x.kind, authority: x.authority, frequency: x.frequency, dueDay: x.dueDay, dueMonthsAfter: x.frequency === 'INSTALMENT_TAX' ? 0 : x.dueMonthsAfter ?? 1, annualAmount: x.annualAmount ?? null, ownerRole: x.ownerRole ?? null, ownerUserId: x.ownerUserId ?? null, note: x.note ?? null, createdBy: user.id },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'COMPLIANCE_OBLIGATION_ADDED', entityType: 'cmp_obligation', entityId: o.id, companyId: x.companyId, data: { code: o.code, frequency: o.frequency, dueDay: o.dueDay, firstDueFrom: from } });
      return o;
    });
    await this.generate(o, from, horizon(today()));
    return o;
  }

  /** Add the standard calendar's obligations the company does not have yet. */
  async addStandard(user: AuthUser, companyId: string, firstDueFrom?: string) {
    assertScope(user, Permission.COMPLIANCE_ADMIN, companyId);
    const have = new Set((await this.prisma.cmpObligation.findMany({ where: { companyId }, select: { code: true } })).map((o) => o.code));
    const added: string[] = [];
    for (const s of STANDARD_OBLIGATIONS.filter((s) => !have.has(s.code))) {
      await this.createObligation(user, { ...s, companyId, firstDueFrom });
      added.push(s.code);
    }
    return { added };
  }

  async updateObligation(user: AuthUser, id: string, input: { name?: string; authority?: string; dueDay?: number; dueMonthsAfter?: number; annualAmount?: string | null; ownerRole?: string | null; ownerUserId?: string | null; active?: boolean; note?: string | null }) {
    const x = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as typeof input;
    const o = await this.prisma.cmpObligation.findUnique({ where: { id } });
    if (!o) throw NotFound('Obligation', id);
    assertScope(user, Permission.COMPLIANCE_ADMIN, o.companyId);
    this.check({ ...o, ...x, annualAmount: x.annualAmount === undefined ? o.annualAmount?.toString() ?? null : x.annualAmount } as ObligationInput);
    return this.prisma.tx(async (tx) => {
      const out = await tx.cmpObligation.update({ where: { id }, data: x });
      // Open (unsubmitted, still upcoming) items follow a change of schedule or amount; submitted ones never change.
      const open = await tx.cmpDueItem.findMany({ where: { obligationId: id, submittedOn: null, notApplicable: false, dueDate: { gte: new Date(today()) } } });
      if (x.dueDay !== undefined || x.dueMonthsAfter !== undefined || x.annualAmount !== undefined) {
        for (const it of open) {
          const occ = obligationOccurrences({ frequency: out.frequency, dueDay: out.dueDay, dueMonthsAfter: out.dueMonthsAfter, annualAmount: out.annualAmount?.toString() ?? null }, '1900-01-01', '2999-12-31').find((oc) => oc.periodLabel === it.periodLabel);
          if (occ) await tx.cmpDueItem.update({ where: { id: it.id }, data: { dueDate: new Date(occ.dueDate), amount: occ.amount } });
        }
      }
      await this.audit.record(tx, { actorId: user.id, action: 'COMPLIANCE_OBLIGATION_CHANGED', entityType: 'cmp_obligation', entityId: id, companyId: o.companyId, data: { before: { dueDay: o.dueDay, dueMonthsAfter: o.dueMonthsAfter, annualAmount: o.annualAmount?.toString() ?? null, ownerRole: o.ownerRole, ownerUserId: o.ownerUserId, active: o.active }, after: x } });
      return out;
    });
  }

  private check(x: Pick<ObligationInput, 'frequency' | 'dueDay' | 'dueMonthsAfter' | 'annualAmount' | 'ownerRole'>) {
    if (!Number.isInteger(x.dueDay) || x.dueDay < 1 || x.dueDay > 31) throw new DomainError('VALIDATION', 'The due day is a day of the month (1 to 31)', 422);
    if (x.dueMonthsAfter !== undefined && (!Number.isInteger(x.dueMonthsAfter) || x.dueMonthsAfter < 0 || x.dueMonthsAfter > 12)) throw new DomainError('VALIDATION', 'Months after the period is 0 to 12', 422);
    if (x.annualAmount && !/^\d+(\.\d{1,2})?$/.test(x.annualAmount)) throw new DomainError('VALIDATION', 'The estimated annual tax must be an amount', 422);
    if (x.ownerRole && !(x.ownerRole in ROLE_PERMISSIONS)) throw new DomainError('VALIDATION', `Unknown role ${x.ownerRole}`, 422);
  }

  /** Create the obligation's due items between two dates (idempotent). */
  private async generate(o: CmpObligation, from: string, to: string) {
    const occ = obligationOccurrences({ frequency: o.frequency, dueDay: o.dueDay, dueMonthsAfter: o.dueMonthsAfter, annualAmount: o.annualAmount?.toString() ?? null }, from, to);
    if (!occ.length) return 0;
    const res = await this.prisma.cmpDueItem.createMany({
      data: occ.map((x) => ({ companyId: o.companyId, obligationId: o.id, periodLabel: x.periodLabel, periodStart: new Date(x.periodStart), periodEnd: new Date(x.periodEnd), dueDate: new Date(x.dueDate), instalment: x.instalment, amount: x.amount })),
      skipDuplicates: true,
    });
    return res.count;
  }

  // ───────────── due items ─────────────

  async calendar(user: AuthUser, q: { companyId: string; from: string; to: string }) {
    assertScope(user, Permission.COMPLIANCE_READ, q.companyId);
    const items = await this.prisma.cmpDueItem.findMany({ where: { companyId: q.companyId, dueDate: { gte: new Date(q.from), lte: new Date(q.to) } }, include: { obligation: true }, orderBy: [{ dueDate: 'asc' }, { obligation: { code: 'asc' } }] });
    const docs = await this.prisma.docFile.groupBy({ by: ['entityId'], where: { entityType: 'COMPLIANCE_ITEM', entityId: { in: items.map((i) => i.id) }, removedAt: null }, _count: { _all: true } });
    const docCount = new Map(docs.map((x) => [x.entityId, x._count._all]));
    const names = await this.names(items.flatMap((i) => [i.submittedBy, i.obligation.ownerUserId]));
    const now = today();
    const rows = items.map((i) => this.view(i, now, names, docCount.get(i.id) ?? 0));
    const rate = onTimeRate(items.map((i) => ({ dueDate: iso(i.dueDate), submittedOn: i.submittedOn ? iso(i.submittedOn) : null, notApplicable: i.notApplicable })), now);
    return {
      from: q.from, to: q.to,
      canManage: hasScopedPermission(user, Permission.COMPLIANCE_MANAGE, q.companyId),
      canAdmin: hasScopedPermission(user, Permission.COMPLIANCE_ADMIN, q.companyId),
      summary: { ...rate, overdue: rows.filter((r) => r.state === 'OVERDUE').length, dueSoon: rows.filter((r) => r.state === 'DUE_SOON').length },
      items: rows,
    };
  }

  private view(i: CmpDueItem & { obligation: CmpObligation }, now: string, names: Map<string, string>, documents: number) {
    return {
      id: i.id, obligationId: i.obligationId, code: i.obligation.code, name: i.obligation.name, kind: i.obligation.kind, authority: i.obligation.authority,
      periodLabel: i.periodLabel, periodStart: iso(i.periodStart), periodEnd: iso(i.periodEnd), dueDate: iso(i.dueDate), instalment: i.instalment, amount: i.amount?.toString() ?? null,
      owner: i.obligation.ownerUserId ? names.get(i.obligation.ownerUserId) ?? null : null, ownerRole: i.obligation.ownerRole,
      submittedOn: i.submittedOn ? iso(i.submittedOn) : null, submittedBy: i.submittedBy ? names.get(i.submittedBy) ?? null : null, reference: i.reference, note: i.note, notApplicable: i.notApplicable,
      state: dueState({ dueDate: iso(i.dueDate), submittedOn: i.submittedOn ? iso(i.submittedOn) : null, notApplicable: i.notApplicable }, now),
      documents,
    };
  }

  /** Record the submission: the date it was filed or paid, the acknowledgement reference, and at least one attached proof. */
  async submit(user: AuthUser, id: string, x: { submittedOn: string; reference: string; note?: string | null }) {
    const i = await this.prisma.cmpDueItem.findUnique({ where: { id }, include: { obligation: true } });
    if (!i) throw NotFound('Due item', id);
    assertScope(user, Permission.COMPLIANCE_MANAGE, i.companyId);
    if (i.submittedOn) throw new DomainError('ALREADY_SUBMITTED', `${i.obligation.name} ${i.periodLabel} was already recorded as submitted on ${iso(i.submittedOn)}`, 409);
    if (i.notApplicable) throw new DomainError('INVALID_STATUS', 'This item is marked not applicable', 409);
    if (x.submittedOn > today()) throw new DomainError('VALIDATION', 'The submission date cannot be in the future', 422);
    if (x.submittedOn < iso(i.periodStart)) throw new DomainError('VALIDATION', 'The submission date is before the period it covers', 422);
    if (!x.reference?.trim()) throw new DomainError('VALIDATION', 'Give the acknowledgement or payment reference', 422);
    const docs = await this.prisma.docFile.count({ where: { entityType: 'COMPLIANCE_ITEM', entityId: id, removedAt: null } });
    if (!docs) throw new DomainError('EVIDENCE_REQUIRED', 'Attach the acknowledgement, receipt or report first', 422);
    return this.prisma.tx(async (tx) => {
      const out = await tx.cmpDueItem.update({ where: { id }, data: { submittedOn: new Date(x.submittedOn), reference: x.reference.trim(), note: x.note?.trim() || null, submittedBy: user.id, submittedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'COMPLIANCE_SUBMITTED', entityType: 'cmp_due_item', entityId: id, companyId: i.companyId, data: { code: i.obligation.code, period: i.periodLabel, dueDate: iso(i.dueDate), submittedOn: x.submittedOn, reference: x.reference.trim(), late: x.submittedOn > iso(i.dueDate) } });
      return out;
    });
  }

  /** An occurrence that does not apply (no VAT-able supplies that month, a nil period): left out of KPI 5.3. */
  async notApplicable(user: AuthUser, id: string, reason: string) {
    if (!reason?.trim()) throw new DomainError('REASON_REQUIRED', 'Say why it does not apply');
    const i = await this.prisma.cmpDueItem.findUnique({ where: { id }, include: { obligation: true } });
    if (!i) throw NotFound('Due item', id);
    assertScope(user, Permission.COMPLIANCE_ADMIN, i.companyId);
    if (i.submittedOn) throw new DomainError('ALREADY_SUBMITTED', 'A submitted item cannot be marked not applicable', 409);
    return this.prisma.tx(async (tx) => {
      const out = await tx.cmpDueItem.update({ where: { id }, data: { notApplicable: true, note: reason.trim() } });
      await this.audit.record(tx, { actorId: user.id, action: 'COMPLIANCE_NOT_APPLICABLE', entityType: 'cmp_due_item', entityId: id, companyId: i.companyId, data: { code: i.obligation.code, period: i.periodLabel, reason: reason.trim() } });
      return out;
    });
  }

  /** KPI 5.3 for a company over a date range (by due date). */
  async onTime(companyId: string, from: string, to: string) {
    const items = await this.prisma.cmpDueItem.findMany({ where: { companyId, dueDate: { gte: new Date(from), lte: new Date(to) } }, select: { dueDate: true, submittedOn: true, notApplicable: true } });
    return onTimeRate(items.map((i) => ({ dueDate: iso(i.dueDate), submittedOn: i.submittedOn ? iso(i.submittedOn) : null, notApplicable: i.notApplicable })), today());
  }

  // ───────────── licences ─────────────

  async licences(user: AuthUser, companyId: string) {
    assertScope(user, Permission.COMPLIANCE_READ, companyId);
    const rows = await this.prisma.cmpLicence.findMany({ where: { companyId }, include: { renewals: { orderBy: { renewedAt: 'desc' } } }, orderBy: [{ active: 'desc' }, { expiryDate: 'asc' }] });
    const facilities = new Map((await this.prisma.facility.findMany({ where: { companyId }, select: { id: true, code: true, name: true } })).map((f) => [f.id, f]));
    const docs = await this.prisma.docFile.groupBy({ by: ['entityId'], where: { entityType: 'LICENCE', entityId: { in: rows.map((r) => r.id) }, removedAt: null }, _count: { _all: true } });
    const docCount = new Map(docs.map((x) => [x.entityId, x._count._all]));
    const names = await this.names(rows.flatMap((r) => [r.ownerUserId, ...r.renewals.map((x) => x.renewedBy)]));
    const now = today();
    return {
      canManage: hasScopedPermission(user, Permission.COMPLIANCE_MANAGE, companyId),
      licences: rows.map((r) => ({
        id: r.id, name: r.name, authority: r.authority, licenceNo: r.licenceNo, facility: r.facilityId ? facilities.get(r.facilityId) ?? null : null, expiryDate: iso(r.expiryDate), reminderDays: r.reminderDays, active: r.active,
        owner: r.ownerUserId ? { id: r.ownerUserId, name: names.get(r.ownerUserId) ?? null } : null, documents: docCount.get(r.id) ?? 0,
        ...licenceState(iso(r.expiryDate), r.reminderDays, now),
        renewals: r.renewals.map((x) => ({ previousExpiry: iso(x.previousExpiry), newExpiry: iso(x.newExpiry), reference: x.reference, renewedBy: names.get(x.renewedBy) ?? null, renewedAt: x.renewedAt })),
      })),
      people: await this.people(companyId),
    };
  }

  async createLicence(user: AuthUser, x: { companyId: string; facilityId?: string | null; name: string; authority: string; licenceNo?: string | null; expiryDate: string; reminderDays?: number; ownerUserId?: string | null }) {
    assertScope(user, Permission.COMPLIANCE_MANAGE, x.companyId);
    if (x.facilityId) {
      const f = await this.prisma.facility.findUnique({ where: { id: x.facilityId } });
      if (!f || f.companyId !== x.companyId) throw NotFound('Facility', x.facilityId);
    }
    return this.prisma.tx(async (tx) => {
      const l = await tx.cmpLicence.create({ data: { companyId: x.companyId, facilityId: x.facilityId ?? null, name: x.name.trim(), authority: x.authority.trim(), licenceNo: x.licenceNo?.trim() || null, expiryDate: new Date(x.expiryDate), reminderDays: x.reminderDays ?? 60, ownerUserId: x.ownerUserId ?? null, createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'LICENCE_ADDED', entityType: 'cmp_licence', entityId: l.id, companyId: x.companyId, data: { name: l.name, authority: l.authority, expiry: x.expiryDate } });
      return l;
    });
  }

  async updateLicence(user: AuthUser, id: string, x: { reminderDays?: number; ownerUserId?: string | null; licenceNo?: string | null; active?: boolean }) {
    const l = await this.prisma.cmpLicence.findUnique({ where: { id } });
    if (!l) throw NotFound('Licence', id);
    assertScope(user, Permission.COMPLIANCE_MANAGE, l.companyId);
    return this.prisma.tx(async (tx) => {
      const out = await tx.cmpLicence.update({ where: { id }, data: x });
      await this.audit.record(tx, { actorId: user.id, action: 'LICENCE_CHANGED', entityType: 'cmp_licence', entityId: id, companyId: l.companyId, data: { before: { reminderDays: l.reminderDays, ownerUserId: l.ownerUserId, licenceNo: l.licenceNo, active: l.active }, after: x } });
      return out;
    });
  }

  /** Record a renewal: the new expiry date (later than the current one) and its reference; the old date is kept. */
  async renew(user: AuthUser, id: string, x: { newExpiry: string; reference?: string | null; licenceNo?: string | null }) {
    const l = await this.prisma.cmpLicence.findUnique({ where: { id } });
    if (!l) throw NotFound('Licence', id);
    assertScope(user, Permission.COMPLIANCE_MANAGE, l.companyId);
    if (x.newExpiry <= iso(l.expiryDate)) throw new DomainError('VALIDATION', `The new expiry must be after ${iso(l.expiryDate)}`, 422);
    const docs = await this.prisma.docFile.count({ where: { entityType: 'LICENCE', entityId: id, removedAt: null, uploadedAt: { gte: new Date(Date.now() - 30 * 86_400_000) } } });
    if (!docs) throw new DomainError('EVIDENCE_REQUIRED', 'Attach the renewed licence or certificate first', 422);
    return this.prisma.tx(async (tx) => {
      await tx.cmpLicenceRenewal.create({ data: { licenceId: id, previousExpiry: l.expiryDate, newExpiry: new Date(x.newExpiry), reference: x.reference?.trim() || null, renewedBy: user.id } });
      const out = await tx.cmpLicence.update({ where: { id }, data: { expiryDate: new Date(x.newExpiry), licenceNo: x.licenceNo?.trim() || l.licenceNo } });
      await this.audit.record(tx, { actorId: user.id, action: 'LICENCE_RENEWED', entityType: 'cmp_licence', entityId: id, companyId: l.companyId, data: { name: l.name, from: iso(l.expiryDate), to: x.newExpiry, reference: x.reference ?? null } });
      return out;
    });
  }

  // ───────────── worker ─────────────

  /** Daily: extend every calendar a year ahead and email licence reminders (once per licence, expiry date and stage). */
  async sweep(now = today()) {
    let items = 0;
    for (const o of await this.prisma.cmpObligation.findMany({ where: { active: true } })) {
      const last = await this.prisma.cmpDueItem.findFirst({ where: { obligationId: o.id }, orderBy: { dueDate: 'desc' }, select: { dueDate: true } });
      items += await this.generate(o, last ? addDays(iso(last.dueDate), 1) : now, horizon(now));
    }
    let reminders = 0;
    for (const l of await this.prisma.cmpLicence.findMany({ where: { active: true } })) {
      const s = licenceState(iso(l.expiryDate), l.reminderDays, now);
      if (s.state === 'VALID') continue;
      const key = `${iso(l.expiryDate)}:${s.state}`;
      if (await this.prisma.cmpReminder.findUnique({ where: { kind_entityId_remindKey: { kind: 'LICENCE', entityId: l.id, remindKey: key } } })) continue;
      const to = await this.recipients(l.companyId, l.ownerUserId);
      const subject = s.state === 'EXPIRED' ? `Expired: ${l.name} (${l.authority}) expired on ${iso(l.expiryDate)}` : `Renewal due: ${l.name} (${l.authority}) expires on ${iso(l.expiryDate)}`;
      const text = `${l.name}${l.licenceNo ? ` (${l.licenceNo})` : ''}, issued by ${l.authority}, ${s.state === 'EXPIRED' ? 'expired' : 'expires'} on ${iso(l.expiryDate)}${s.state === 'EXPIRED' ? '' : ` (${s.daysLeft} days)`}.\n\nRecord the renewal and attach the new certificate in FinTrack under Compliance > Licences.`;
      const results = this.mailer.enabled ? await Promise.all(to.map((t) => this.mailer.send({ to: t, subject, text, category: 'FinTrack compliance' }))) : [];
      const status = !this.mailer.enabled ? 'NO_EMAIL' : !to.length ? 'NO_RECIPIENT' : results.every((r) => r.ok) ? 'SENT' : 'FAILED';
      try {
        await this.prisma.cmpReminder.create({ data: { companyId: l.companyId, kind: 'LICENCE', entityId: l.id, remindKey: key, recipients: to, status, error: results.find((r) => !r.ok)?.error ?? null } });
        reminders++;
      } catch (e) {
        this.log.warn(`Reminder for ${l.id} already recorded: ${(e as Error).message}`);
      }
    }
    return { items, reminders };
  }

  /** The licence owner, else every active user holding compliance:admin for the company. */
  private async recipients(companyId: string, ownerUserId: string | null) {
    if (ownerUserId) {
      const u = await this.prisma.user.findUnique({ where: { id: ownerUserId }, select: { email: true, active: true } });
      if (u?.active) return [u.email];
    }
    const roles = Object.entries(ROLE_PERMISSIONS).filter(([, ps]) => ps.includes(Permission.COMPLIANCE_ADMIN)).map(([r]) => r);
    const users = await this.prisma.user.findMany({ where: { active: true, roles: { some: { role: { in: roles }, OR: [{ companyId }, { companyId: null }] } } }, select: { email: true } });
    return users.map((u) => u.email);
  }

  private async people(companyId: string) {
    const users = await this.prisma.user.findMany({ where: { active: true, roles: { some: {} } }, select: { id: true, displayName: true, roles: { select: { role: true, companyId: true, facilityId: true } } }, orderBy: { displayName: 'asc' } });
    return users.filter((u) => hasScopedPermission({ id: u.id, roles: u.roles } as unknown as AuthUser, Permission.COMPLIANCE_READ, companyId)).map((u) => ({ id: u.id, name: u.displayName }));
  }

  private async names(ids: (string | null)[]) {
    const list = [...new Set(ids.filter((x): x is string => !!x))];
    return new Map((await this.prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
  }
}

