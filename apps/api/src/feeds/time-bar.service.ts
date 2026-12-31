import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { d, Permission, timeBar } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { RulesService } from '../treasury/rules.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { DomainError } from '../common/errors';
import { todayEat } from './billing-feed.service';

const iso = (x: Date) => x.toISOString().slice(0, 10);

/**
 * Claims time bar (Increment 26): each payer accepts claims only within a number of days of the invoice date. Payer
 * invoices with an open payer share that is not on any claim are listed as the deadline nears (the warning days are in
 * the rules table) and once it has passed.
 */
@Injectable()
export class TimeBarService {
  constructor(private readonly prisma: PrismaService, private readonly rules: RulesService) {}

  async worklist(user: AuthUser, companyId: string, q: { asOf?: string; facilityId?: string; all?: boolean } = {}) {
    assertScope(user, Permission.AR_READ, companyId, q.facilityId);
    const asOf = q.asOf ?? todayEat();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new DomainError('VALIDATION', 'asOf must be YYYY-MM-DD', 422);
    const warn = Number((await this.rules.value(this.prisma, companyId, 'CLAIM_TIME_BAR_WARN_DAYS', null, asOf)).toString());
    const fac = q.facilityId ? Prisma.sql`AND inv.facility_id = ${q.facilityId}::uuid` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<{ invoice_id: string; invoice_number: string; invoice_date: Date; facility: string; payer_id: string; payer_code: string; payer_name: string; window_days: number; currency: string; items: number; unclaimed: Prisma.Decimal }[]>`
      SELECT inv.id AS invoice_id, inv.invoice_number, inv.invoice_date, f.code AS facility, p.id AS payer_id, p.code AS payer_code, p.name AS payer_name, p.submission_window_days AS window_days, inv.currency,
             COUNT(i.id)::int AS items,
             SUM(i.amount - i.amount_settled - i.amount_credited - i.amount_written_off - i.amount_transferred) AS unclaimed
        FROM ar_items i
        JOIN ar_invoices inv ON inv.id = i.invoice_id
        JOIN ar_payers p ON p.id = i.payer_id
        JOIN facilities f ON f.id = inv.facility_id
       WHERE i.company_id = ${companyId}::uuid AND i.party = 'PAYER' AND i.status <> 'REVERSED' AND inv.status <> 'REVERSED' AND i.transferred_from_id IS NULL
         AND p.submission_window_days IS NOT NULL AND inv.invoice_date <= ${asOf}::date
         AND i.amount - i.amount_settled - i.amount_credited - i.amount_written_off - i.amount_transferred > 0
         AND NOT EXISTS (SELECT 1 FROM ar_claim_lines cl WHERE cl.item_id = i.id)
         ${fac}
       GROUP BY inv.id, f.code, p.id`;
    const all = rows.map((r) => {
      const t = timeBar(iso(r.invoice_date), r.window_days, warn, asOf);
      return {
        invoiceId: r.invoice_id, invoiceNumber: r.invoice_number, invoiceDate: iso(r.invoice_date), facility: r.facility, payer: { id: r.payer_id, code: r.payer_code, name: r.payer_name },
        windowDays: r.window_days, currency: r.currency, lines: r.items, unclaimed: d(r.unclaimed.toString()).toFixed(2), ...t,
      };
    }).sort((a, b) => a.daysLeft - b.daysLeft || a.invoiceNumber.localeCompare(b.invoiceNumber));
    const listed = q.all ? all : all.filter((r) => r.state !== 'OK');
    const sum = (xs: typeof all) => xs.reduce((a, r) => a.plus(r.unclaimed), d(0)).toFixed(2);
    const near = all.filter((r) => r.state === 'NEAR');
    const past = all.filter((r) => r.state === 'PAST');
    const payers = await this.prisma.payer.findMany({ where: { companyId, active: true }, select: { id: true, code: true, name: true, type: true, creditTermsDays: true, submissionWindowDays: true }, orderBy: { code: 'asc' } });
    return {
      asOf, warnDays: warn,
      /** Payer master data (ar:approve) holds the submission windows. */
      canSetWindows: hasScopedPermission(user, Permission.AR_APPROVE, companyId),
      payers,
      summary: { unclaimedInvoices: all.length, near: near.length, nearValue: sum(near), past: past.length, pastValue: sum(past), payersWithoutWindow: payers.filter((p) => p.submissionWindowDays == null).length },
      invoices: listed,
    };
  }
}
