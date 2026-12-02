import { Injectable } from '@nestjs/common';
import { d, Decimal, Permission } from '@fintrack/shared';
import { assertScope } from '../auth/scope';
import { NotFound } from '../common/errors';
import { approvedRateOn } from '../ledger/fx-rates.service';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { Conflict } from '../common/errors';
import { RulesService } from './rules.service';

export type ReleaseDocType = 'AP_PAYMENT_RUN' | 'PAYROLL_PAY_RUN';

export interface ReleaseCheck {
  /** True when this signature completes the release. */
  release: boolean;
  needed: 1 | 2;
  threshold: string;
  amountBase: string;
  signatures: { userId: string; name: string | null; at: Date }[];
}

/**
 * Bank signatory matrix (C3): a payment run above the company's threshold (RELEASE_DUAL_ABOVE, base currency) is
 * released only when a second, different signatory signs; at or below it one signature is enough. Each signature is
 * kept for good. The caller has already locked the run and checked the signer may release and did not prepare it.
 */
@Injectable()
export class ReleaseService {
  constructor(private readonly prisma: PrismaService, private readonly rules: RulesService, private readonly audit: AuditService) {}

  async sign(tx: Tx, user: AuthUser, x: { companyId: string; docType: ReleaseDocType; docId: string; docNo: string; amountBase: Decimal }): Promise<ReleaseCheck> {
    const threshold = await this.rules.value(tx, x.companyId, 'RELEASE_DUAL_ABOVE');
    const needed: 1 | 2 = x.amountBase.gt(threshold) ? 2 : 1;
    const prior = await tx.releaseAuthorisation.findMany({ where: { docType: x.docType, docId: x.docId }, orderBy: { authorisedAt: 'asc' } });
    if (prior.some((p) => p.authorisedBy === user.id)) throw Conflict('ALREADY_SIGNED', `You have already signed ${x.docNo}; a second signatory must release it`);
    await tx.releaseAuthorisation.create({ data: { companyId: x.companyId, docType: x.docType, docId: x.docId, authorisedBy: user.id, amountBase: x.amountBase.toFixed(4), threshold: threshold.toFixed(4) } });
    const release = prior.length + 1 >= needed;
    if (!release) {
      await this.audit.record(tx, { actorId: user.id, action: 'PAYMENT_RELEASE_FIRST_SIGNATURE', entityType: x.docType.toLowerCase(), entityId: x.docId, companyId: x.companyId, data: { docNo: x.docNo, amountBase: x.amountBase.toFixed(4), threshold: threshold.toFixed(4) } });
    }
    return { release, needed, threshold: threshold.toFixed(4), amountBase: x.amountBase.toFixed(4), signatures: await this.signatures(tx, x.docType, x.docId) };
  }

  async signatures(db: Tx | PrismaService, docType: ReleaseDocType, docId: string) {
    const rows = await db.releaseAuthorisation.findMany({ where: { docType, docId }, orderBy: { authorisedAt: 'asc' } });
    const names = new Map((await db.user.findMany({ where: { id: { in: rows.map((r) => r.authorisedBy) } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    return rows.map((r) => ({ userId: r.authorisedBy, name: names.get(r.authorisedBy) ?? null, at: r.authorisedAt }));
  }

  /** For screens: what a run needs before it can be released, and who has signed. */
  async status(db: Tx | PrismaService, companyId: string, docType: ReleaseDocType, docId: string, amountBase: Decimal) {
    const threshold = await this.rules.value(db, companyId, 'RELEASE_DUAL_ABOVE');
    const signatures = await this.signatures(db, docType, docId);
    const needed = amountBase.gt(threshold) ? 2 : 1;
    return { needed, threshold: threshold.toFixed(4), amountBase: amountBase.toFixed(4), signatures, awaitingSecond: signatures.length > 0 && signatures.length < needed };
  }

  /** Release status of one payment run, for the payables and payroll screens. */
  async docStatus(user: AuthUser, docType: ReleaseDocType, docId: string) {
    const run = docType === 'AP_PAYMENT_RUN'
      ? await this.prisma.paymentRun.findUnique({ where: { id: docId }, include: { items: { select: { amount: true } } } }).then((r) => r && { companyId: r.companyId, currency: r.currency, date: r.paymentDate, items: r.items, perm: Permission.AP_READ })
      : await this.prisma.payRun.findUnique({ where: { id: docId }, include: { items: { select: { amount: true } } } }).then((r) => r && { companyId: r.companyId, currency: r.currency, date: r.payDate, items: r.items, perm: Permission.PAYROLL_READ });
    if (!run) throw NotFound('Payment run', docId);
    assertScope(user, run.perm, run.companyId);
    const total = run.items.reduce((s, i) => s.plus(d(i.amount.toString())), d(0));
    const rate = (await approvedRateOn(this.prisma, run.companyId, run.currency, run.date.toISOString().slice(0, 10))).rate;
    return this.status(this.prisma, run.companyId, docType, docId, total.mul(rate).toDecimalPlaces(4));
  }
}
