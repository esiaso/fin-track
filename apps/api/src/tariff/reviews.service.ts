import { Injectable } from '@nestjs/common';
import { Permission, REVIEW_FREQUENCIES, reviewDates, ReviewFrequency, reviewState } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { Conflict, DomainError, isUniqueViolation, NotFound } from '../common/errors';
import { CatalogueService, today } from './catalogue.service';

const iso = (x: Date) => x.toISOString().slice(0, 10);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Reviews are laid out to the end of next year; the sweep extends them as time passes. */
export const horizon = (now = today()) => `${Number(now.slice(0, 4)) + 1}-12-31`;

/** Departmental tariff review schedules (Increment 25): when each department's prices are reviewed, and whether it happened. */
@Injectable()
export class TariffReviewsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly catalogue: CatalogueService) {}

  async list(user: AuthUser, companyId: string, year?: string) {
    assertScope(user, Permission.TARIFF_READ, companyId);
    const now = today();
    const y = year && /^\d{4}$/.test(year) ? year : now.slice(0, 4);
    const schedules = await this.prisma.trfReviewSchedule.findMany({
      where: { companyId },
      include: { reviews: { where: { dueDate: { gte: new Date(`${y}-01-01`), lte: new Date(`${y}-12-31`) } }, orderBy: { dueDate: 'asc' } } },
      orderBy: { departmentCode: 'asc' },
    });
    const names = await this.catalogue.names(schedules.flatMap((s) => [s.ownerUserId, ...s.reviews.map((r) => r.completedBy)]));
    const requests = await this.prisma.trfChangeRequest.findMany({ where: { companyId, reviewId: { in: schedules.flatMap((s) => s.reviews.map((r) => r.id)) } }, select: { id: true, requestNo: true, status: true, reviewId: true } });
    const rows = schedules.map((s) => ({
      id: s.id, departmentCode: s.departmentCode, name: s.name, frequency: s.frequency, firstDue: iso(s.firstDue), active: s.active,
      owner: s.ownerUserId ? { id: s.ownerUserId, name: names.get(s.ownerUserId) ?? s.ownerUserId } : null,
      reviews: s.reviews.map((r) => {
        const state = reviewState({ dueDate: iso(r.dueDate), completedOn: r.completedOn ? iso(r.completedOn) : null }, now);
        return {
          id: r.id, dueDate: iso(r.dueDate), completedOn: r.completedOn ? iso(r.completedOn) : null, completedBy: r.completedBy ? names.get(r.completedBy) ?? r.completedBy : null,
          outcome: r.outcome, notes: r.notes, state, requests: requests.filter((q) => q.reviewId === r.id).map((q) => ({ id: q.id, requestNo: q.requestNo, status: q.status })),
        };
      }),
    }));
    const all = rows.flatMap((r) => r.reviews);
    const dueSoFar = all.filter((r) => r.dueDate <= now);
    return {
      year: y,
      canManage: hasScopedPermission(user, Permission.TARIFF_MANAGE, companyId),
      summary: {
        scheduled: all.length,
        dueSoFar: dueSoFar.length,
        done: all.filter((r) => r.completedOn).length,
        onTime: all.filter((r) => r.state === 'DONE_ON_TIME').length,
        overdue: all.filter((r) => r.state === 'OVERDUE').length,
        dueSoon: all.filter((r) => r.state === 'DUE').length,
      },
      schedules: rows,
    };
  }

  async createSchedule(user: AuthUser, x: { companyId: string; departmentCode: string; name: string; frequency: string; firstDue: string; ownerUserId?: string | null }) {
    assertScope(user, Permission.TARIFF_MANAGE, x.companyId);
    this.validate(x);
    const dept = await this.prisma.department.findFirst({ where: { code: x.departmentCode, facility: { companyId: x.companyId } } });
    if (!dept) throw new DomainError('VALIDATION', `Department ${x.departmentCode} is not set up in any facility of this company`, 422);
    try {
      return await this.prisma.tx(async (tx) => {
        const s = await tx.trfReviewSchedule.create({ data: { companyId: x.companyId, departmentCode: x.departmentCode, name: x.name.trim() || dept.name, frequency: x.frequency, firstDue: new Date(x.firstDue), ownerUserId: x.ownerUserId ?? null, createdBy: user.id } });
        const made = await this.fill(tx, s.id);
        await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_REVIEW_SCHEDULED', entityType: 'trf_review_schedule', entityId: s.id, companyId: x.companyId, data: { departmentCode: x.departmentCode, frequency: x.frequency, firstDue: x.firstDue, reviews: made } });
        return { id: s.id, reviews: made };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw Conflict('DUPLICATE_SCHEDULE', `${x.departmentCode} already has a review schedule; change that one instead`);
      throw e;
    }
  }

  /** Changes the frequency, first due date, owner or active flag. Open reviews from today are laid out again; completed ones stay. */
  async updateSchedule(user: AuthUser, id: string, x: { name?: string; frequency?: string; firstDue?: string; ownerUserId?: string | null; active?: boolean }) {
    const s = await this.prisma.trfReviewSchedule.findUnique({ where: { id } });
    if (!s) throw NotFound('Review schedule', id);
    assertScope(user, Permission.TARIFF_MANAGE, s.companyId);
    const next = { name: x.name?.trim() || s.name, frequency: x.frequency ?? s.frequency, firstDue: x.firstDue ?? iso(s.firstDue), ownerUserId: x.ownerUserId === undefined ? s.ownerUserId : x.ownerUserId, active: x.active ?? s.active };
    this.validate({ ...next, departmentCode: s.departmentCode });
    return this.prisma.tx(async (tx) => {
      await tx.trfReviewSchedule.update({ where: { id }, data: { ...next, firstDue: new Date(next.firstDue) } });
      const linked = new Set((await tx.trfChangeRequest.findMany({ where: { reviewId: { not: null }, companyId: s.companyId }, select: { reviewId: true } })).map((r) => r.reviewId!));
      const open = await tx.trfReview.findMany({ where: { scheduleId: id, completedOn: null, dueDate: { gte: new Date(today()) } } });
      await tx.trfReview.deleteMany({ where: { id: { in: open.filter((r) => !linked.has(r.id)).map((r) => r.id) } } });
      const made = next.active ? await this.fill(tx, id, today(), today()) : 0;
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_REVIEW_SCHEDULE_CHANGED', entityType: 'trf_review_schedule', entityId: id, companyId: s.companyId, data: { before: { frequency: s.frequency, firstDue: iso(s.firstDue), ownerUserId: s.ownerUserId, active: s.active }, after: next } });
      return { id, reviews: made };
    });
  }

  async complete(user: AuthUser, reviewId: string, x: { completedOn?: string; outcome: string; notes?: string }) {
    const r = await this.prisma.trfReview.findUnique({ where: { id: reviewId }, include: { schedule: true } });
    if (!r) throw NotFound('Review', reviewId);
    assertScope(user, Permission.TARIFF_MANAGE, r.companyId);
    if (r.completedOn) throw new DomainError('INVALID_STATUS', 'This review is already completed', 409);
    const on = x.completedOn ?? today();
    if (!DATE.test(on) || on > today()) throw new DomainError('VALIDATION', 'The completion date is today or earlier', 422);
    if (!['NO_CHANGE', 'CHANGE_REQUESTED'].includes(x.outcome)) throw new DomainError('VALIDATION', 'Outcome is NO_CHANGE or CHANGE_REQUESTED', 422);
    if (x.outcome === 'CHANGE_REQUESTED' && !(await this.prisma.trfChangeRequest.count({ where: { reviewId } }))) {
      throw new DomainError('VALIDATION', 'Raise the price change request from this review first, then complete it', 422);
    }
    return this.prisma.tx(async (tx) => {
      await tx.trfReview.update({ where: { id: reviewId }, data: { completedOn: new Date(on), completedBy: user.id, outcome: x.outcome, notes: x.notes?.trim() || null } });
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_REVIEW_COMPLETED', entityType: 'trf_review', entityId: reviewId, companyId: r.companyId, data: { departmentCode: r.schedule.departmentCode, dueDate: iso(r.dueDate), completedOn: on, outcome: x.outcome } });
      return { id: reviewId, state: reviewState({ dueDate: iso(r.dueDate), completedOn: on }, today()) };
    });
  }

  /** Extends every active schedule to the horizon. Safe to run repeatedly. */
  async sweep(now = today()) {
    const schedules = await this.prisma.trfReviewSchedule.findMany({ where: { active: true }, select: { id: true } });
    let made = 0;
    for (const s of schedules) made += await this.prisma.tx((tx) => this.fill(tx, s.id, now, now));
    return { schedules: schedules.length, made };
  }

  /** Adds the missing due dates up to the horizon; with `from`, only dates on or after it (so a changed schedule does not invent past reviews). */
  private async fill(tx: Tx, scheduleId: string, now = today(), from?: string) {
    const s = await tx.trfReviewSchedule.findUniqueOrThrow({ where: { id: scheduleId }, include: { reviews: { select: { dueDate: true } } } });
    const have = new Set(s.reviews.map((r) => iso(r.dueDate)));
    const dates = reviewDates(s.frequency as ReviewFrequency, iso(s.firstDue), horizon(now)).filter((x) => !have.has(x) && (!from || x >= from));
    for (const dueDate of dates) await tx.trfReview.create({ data: { scheduleId, companyId: s.companyId, dueDate: new Date(dueDate) } });
    return dates.length;
  }

  private validate(x: { departmentCode: string; name: string; frequency: string; firstDue: string }) {
    if (!REVIEW_FREQUENCIES.includes(x.frequency as ReviewFrequency)) throw new DomainError('VALIDATION', `Frequency is one of ${REVIEW_FREQUENCIES.join(', ')}`, 422);
    if (!DATE.test(x.firstDue)) throw new DomainError('VALIDATION', 'The first due date must be YYYY-MM-DD', 422);
    if (!x.departmentCode?.trim()) throw new DomainError('VALIDATION', 'A department is needed', 422);
  }
}
