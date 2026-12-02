import { Injectable, Logger } from '@nestjs/common';
import { d, forecastAccuracy, Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { CashForecastService } from '../cash/cash-forecast.service';
import { bookCashOn, dec, iso, s4 } from '../cash/cash-common';

const addDays = (s: string, n: number) => new Date(Date.parse(s + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
/** Monday of the week containing `date` (ISO weeks). */
export const weekStart = (date: string) => {
  const t = new Date(date + 'T00:00:00Z');
  return addDays(date, -((t.getUTCDay() + 6) % 7));
};
const today = () => iso(new Date());

export interface AccuracyRow { asOf: string; weekEnd: string; forecast: string; actual: string | null; difference: string | null; accuracy: string | null }

/**
 * Forecast snapshots (KPI 4.1): the 13-week forecast frozen at the start of each week. A week's accuracy compares the
 * snapshot's forecast closing cash for its first week with the actual book cash at the end of that week.
 */
@Injectable()
export class SnapshotsService {
  private readonly log = new Logger(SnapshotsService.name);
  constructor(private readonly prisma: PrismaService, private readonly forecast: CashForecastService, private readonly audit: AuditService) {}

  /** Freeze the forecast as of a date; a snapshot already taken for that date is kept as it is. */
  async freeze(companyId: string, asOf: string, actorId: string, kind: 'SCHEDULED' | 'MANUAL' | 'BACKDATED') {
    const existing = await this.prisma.forecastSnapshot.findUnique({ where: { companyId_asOf: { companyId, asOf: new Date(asOf) } } });
    if (existing) return { snapshot: existing, created: false };
    const f = await this.forecast.build(companyId, asOf, 13);
    return this.prisma.tx(async (tx) => {
      const res = await tx.forecastSnapshot.createMany({
        data: [{ companyId, asOf: new Date(asOf), currency: f.currency, opening: f.opening, week1Closing: f.weeks[0].closing, closing: f.closing, weeks: f.weeks as never, kind, createdBy: actorId }],
        skipDuplicates: true,
      });
      const snapshot = await tx.forecastSnapshot.findUniqueOrThrow({ where: { companyId_asOf: { companyId, asOf: new Date(asOf) } } });
      if (res.count) await this.audit.record(tx, { actorId, action: 'FORECAST_SNAPSHOT_FROZEN', entityType: 'tr_forecast_snapshot', entityId: snapshot.id, companyId, data: { asOf, kind, week1Closing: f.weeks[0].closing } });
      return { snapshot, created: res.count > 0 };
    });
  }

  /**
   * Freeze now, or for an earlier week (a Monday) that has none: a back-dated snapshot is built from today's records
   * with balances as of that day, and is marked as such. It lets accuracy start at go-live.
   */
  async freezeNow(user: AuthUser, companyId: string, asOf?: string) {
    assertScope(user, Permission.CASH_MANAGE, companyId);
    const thisWeek = weekStart(today());
    const date = asOf ?? thisWeek;
    if (date > thisWeek) throw new DomainError('VALIDATION', 'A forecast cannot be frozen for a future week', 422);
    if (weekStart(date) !== date) throw new DomainError('VALIDATION', 'Snapshots are taken on Mondays, the start of the week', 422);
    const out = await this.freeze(companyId, date, user.id, date < thisWeek ? 'BACKDATED' : 'MANUAL');
    if (!out.created) throw new DomainError('ALREADY_FROZEN', `The forecast for the week of ${date} is already frozen`, 409);
    return out.snapshot;
  }

  /** Worker: freeze this week's forecast for every active company that has not got one. */
  async freezeAll() {
    const asOf = weekStart(today());
    for (const c of await this.prisma.company.findMany({ where: { active: true }, select: { id: true } })) {
      try {
        await this.freeze(c.id, asOf, SYSTEM_ACTOR_ID, 'SCHEDULED');
      } catch (err) {
        this.log.error(err);
      }
    }
  }

  /** Every snapshot whose first week has ended, with its accuracy; plus monthly accuracy by the month each week ends in. */
  async accuracyRows(companyId: string, from?: string, to?: string): Promise<{ currency: string; weeks: AccuracyRow[]; months: { month: string; weeks: number; absError: string; actual: string; accuracy: string | null }[] }> {
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    const snaps = await this.prisma.forecastSnapshot.findMany({
      where: { companyId, asOf: { gte: from ? new Date(addDays(from, -6)) : undefined, lte: to ? new Date(to) : undefined } },
      orderBy: { asOf: 'asc' },
      select: { asOf: true, week1Closing: true },
    });
    const now = today();
    const weeks: AccuracyRow[] = [];
    for (const s of snaps) {
      const asOf = iso(s.asOf);
      const weekEnd = addDays(asOf, 6);
      if ((from && weekEnd < from) || (to && weekEnd > to)) continue;
      const forecast = dec(s.week1Closing);
      if (weekEnd >= now) { weeks.push({ asOf, weekEnd, forecast: s4(forecast), actual: null, difference: null, accuracy: null }); continue; }
      const actual = await bookCashOn(this.prisma, companyId, company.baseCurrency, weekEnd);
      weeks.push({ asOf, weekEnd, forecast: s4(forecast), actual: s4(actual), difference: s4(actual.minus(forecast)), accuracy: forecastAccuracy([{ forecast, actual }]).accuracy });
    }
    const byMonth = new Map<string, AccuracyRow[]>();
    for (const w of weeks.filter((x) => x.actual !== null)) byMonth.set(w.weekEnd.slice(0, 7), [...(byMonth.get(w.weekEnd.slice(0, 7)) ?? []), w]);
    const months = [...byMonth.entries()].map(([month, ws]) => {
      const a = forecastAccuracy(ws.map((w) => ({ forecast: d(w.forecast), actual: d(w.actual!) })));
      return { month, weeks: ws.length, absError: a.absError, actual: a.actual, accuracy: a.accuracy };
    });
    return { currency: company.baseCurrency, weeks, months };
  }

  async accuracy(user: AuthUser, companyId: string, from?: string, to?: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    return this.accuracyRows(companyId, from, to);
  }

  async snapshots(user: AuthUser, companyId: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const rows = await this.prisma.forecastSnapshot.findMany({ where: { companyId }, orderBy: { asOf: 'desc' }, take: 60 });
    return rows.map((r) => ({ id: r.id, asOf: iso(r.asOf), currency: r.currency, opening: s4(dec(r.opening)), week1Closing: s4(dec(r.week1Closing)), closing: s4(dec(r.closing)), kind: r.kind, createdAt: r.createdAt, weeks: r.weeks }));
  }
}
