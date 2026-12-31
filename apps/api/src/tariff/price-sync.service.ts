import { Injectable, Logger } from '@nestjs/common';
import { InboxEvent } from '@prisma/client';
import { Permission, PRICES_UPDATED_EVENT, PricesUpdatedPayload, priceKey } from '@fintrack/shared';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { EventHandler, HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { CatalogueService } from './catalogue.service';
import { TariffChangesService } from './changes.service';
import { cliniTrackTarget } from './clinitrack-connection';

const iso = (x: Date) => x.toISOString().slice(0, 10);
const kenyaDay = (t: number) => new Date(t + 3 * 3600_000).toISOString().slice(0, 10);

/**
 * clinitrack.prices.updated -> the chargemaster entry and FinTrack's copy of its prices. CliniTrack owns the price
 * list. Each message carries all the prices of the items in it, so a price it no longer lists has ended. Price versions
 * are never rewritten: a new version is added where CliniTrack's price differs from the one FinTrack would use.
 */
@Injectable()
export class PricesUpdatedHandler implements EventHandler {
  readonly eventType = PRICES_UPDATED_EVENT;
  private readonly log = new Logger('Tariff');
  constructor(private readonly catalogue: CatalogueService, private readonly audit: AuditService) {}

  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const r = PricesUpdatedPayload.safeParse(ev.payload);
    if (!r.success) throw new NonRetryableError(`Invalid payload: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    const f = await tx.facility.findUnique({ where: { externalId: ev.facilityExtId }, include: { company: true } });
    if (!f) throw new NonRetryableError(`Unknown facility ${ev.facilityExtId}`);
    if (f.company.code !== r.data.company_code) throw new NonRetryableError(`Facility ${f.code} does not belong to company ${r.data.company_code}`);
    const companyId = f.companyId;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`trf-prices|${companyId}`}, 0))`;
    const asOf = new Date(r.data.as_of);
    const day = kenyaDay(asOf.getTime());
    const payers = new Map((await tx.payer.findMany({ where: { companyId }, select: { id: true, code: true } })).map((p) => [p.code, p.id]));
    const known = new Map((await tx.trfService.findMany({ where: { companyId, code: { in: r.data.items.map((i) => i.service_code) } } })).map((s) => [s.code, s]));
    const views = await this.catalogue.priceViews(tx, companyId, [...known.values()].map((s) => s.id));
    const unknownPayers = new Set<string>();
    const changed: { service: string; payer: string | null; scheme: string | null; from: string; price: string | null }[] = [];
    const traces: HandlerResult['traces'] = [];

    for (const item of r.data.items) {
      const before = known.get(item.service_code);
      // Messages can be processed out of order: a later one for this item has already been applied.
      if (before?.pricesAsOf && before.pricesAsOf >= asOf) continue;
      const s = await this.catalogue.upsertService(tx, companyId, {
        code: item.service_code, name: item.name, active: item.active, departmentCode: item.department_code ?? null,
        // CliniTrack has no package type: a service FinTrack was told is a package stays one.
        category: before?.category === 'PACKAGE' ? 'PACKAGE' : item.category,
      }, 'CLINITRACK', SYSTEM_ACTOR_ID);
      await tx.trfService.update({ where: { id: s.id }, data: { pricesAsOf: asOf } });
      traces.push({ targetType: 'TRF_SERVICE', targetId: s.id });

      const wanted = new Map<string, { payerId: string | null; payer: string | null; scheme: string | null; rows: { from: string; price: string | null }[] }>();
      for (const p of item.prices) {
        const payerId = p.payer_code ? payers.get(p.payer_code) : null;
        if (payerId === undefined) {
          unknownPayers.add(p.payer_code!);
          continue;
        }
        const k = priceKey(payerId, p.scheme_code);
        const w = wanted.get(k) ?? { payerId, payer: p.payer_code, scheme: p.scheme_code, rows: [] };
        w.rows.push({ from: p.effective_from, price: p.unit_price });
        wanted.set(k, w);
      }
      const have = (views.get(s.id) ?? []).filter((v) => v.currency === r.data.currency);
      const codeOf = new Map([...payers].map(([code, id]) => [id, code]));
      for (const v of have) {
        const k = priceKey(v.payerId, v.schemeCode);
        if (!wanted.has(k)) wanted.set(k, { payerId: v.payerId, payer: v.payerId ? codeOf.get(v.payerId) ?? null : null, scheme: v.schemeCode, rows: [] });
      }
      for (const [k, w] of wanted) {
        const versions = have.filter((v) => priceKey(v.payerId, v.schemeCode) === k).map((v) => ({ from: v.effectiveFrom, price: v.ended ? null : v.unitPrice }));
        const at = (rows: { from: string; price: string | null }[], date: string) => rows.filter((x) => x.from <= date).reduce<{ from: string; price: string | null } | null>((a, x) => (!a || x.from > a.from ? x : a), null);
        const same = (a: string | null, b: string | null) => (a === null || b === null ? a === b : Number(a) === Number(b));
        // The first copy starts when CliniTrack's price did; later differences start the day CliniTrack made them.
        const first = versions.length ? day : w.rows.map((x) => x.from).filter((x) => x <= day).sort().pop() ?? day;
        const dates = [...new Set([first, ...[...w.rows, ...versions].map((x) => x.from).filter((x) => x > day)])].sort();
        for (const date of dates) {
          const want = at(w.rows, date)?.price ?? null;
          if (same(want, at(versions, date)?.price ?? null)) continue;
          await tx.trfPrice.create({ data: { companyId, serviceId: s.id, payerId: w.payerId, schemeCode: w.scheme, currency: r.data.currency, unitPrice: want ?? '0', ended: want === null, effectiveFrom: new Date(date), source: 'CLINITRACK', createdAt: new Date() } });
          // It replaces a version with the same start date.
          versions.splice(0, versions.length, ...versions.filter((x) => x.from !== date), { from: date, price: want });
          changed.push({ service: s.code, payer: w.payer, scheme: w.scheme, from: date, price: want });
        }
      }
    }
    if (unknownPayers.size) this.log.warn(`Prices for payers FinTrack does not have were left out: ${[...unknownPayers].join(', ')}. Add them, then resend prices from CliniTrack`);
    if (changed.length || unknownPayers.size) {
      await this.audit.record(tx, { actorId: SYSTEM_ACTOR_ID, action: 'TARIFF_PRICES_FROM_CLINITRACK', entityType: 'inbox_event', entityId: ev.id, companyId, data: { prices: changed.length, changes: changed.slice(0, 200), unknownPayers: [...unknownPayers] } });
    }
    return { traces };
  }
}

/**
 * Sends the price changes the Tariff Committee approved to CliniTrack, which owns the price list. A change counts in
 * FinTrack once CliniTrack accepts it. The message id is the request's own, so a resend is applied once.
 */
@Injectable()
export class TariffSyncService {
  private readonly log = new Logger('Tariff');
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly changes: TariffChangesService) {}

  /** Sends every waiting change, oldest first. A company whose CliniTrack does not answer waits for the next run. */
  async sweep() {
    const target = cliniTrackTarget();
    const out = { accepted: 0, refused: 0, waiting: 0 };
    if (!target) return out;
    const pending = await this.prisma.trfChangeRequest.findMany({ where: { status: 'APPROVED', clinitrackStatus: 'PENDING' }, select: { id: true, companyId: true, requestNo: true }, orderBy: { decidedAt: 'asc' } });
    const down = new Set<string>();
    for (const p of pending) {
      if (down.has(p.companyId)) {
        out.waiting++;
        continue;
      }
      try {
        const answer = await this.send(p.id, target);
        if (answer.accepted) {
          await this.changes.confirmed(p.id);
          out.accepted++;
        } else {
          await this.changes.refused(p.id, answer.reason);
          out.refused++;
        }
      } catch (e) {
        const reason = (e as Error).message.slice(0, 500);
        this.log.warn(`${p.requestNo} not delivered to CliniTrack: ${reason}`);
        await this.changes.waiting(p.id, reason);
        down.add(p.companyId);
        out.waiting++;
      }
    }
    return out;
  }

  private async send(id: string, target: { url: string; token: string }): Promise<{ accepted: true } | { accepted: false; reason: string }> {
    const r = await this.prisma.trfChangeRequest.findUniqueOrThrow({ where: { id }, include: { lines: true, approvals: { where: { decision: 'APPROVE' } } } });
    // The facility CliniTrack last sent prices for: CliniTrack's price list is one for all its facilities.
    const facilities = await this.prisma.facility.findMany({ where: { companyId: r.companyId }, select: { externalId: true } });
    const last = await this.prisma.inboxEvent.findFirst({ where: { sourceSystem: 'CLINITRACK', eventType: PRICES_UPDATED_EVENT, facilityExtId: { in: facilities.map((f) => f.externalId) } }, orderBy: { receivedAt: 'desc' }, select: { facilityExtId: true } });
    if (!last) throw new Error('CliniTrack has not sent its price list yet');
    const services = new Map((await this.prisma.trfService.findMany({ where: { id: { in: r.lines.map((l) => l.serviceId) } }, select: { id: true, code: true, name: true } })).map((s) => [s.id, s]));
    const payers = new Map((await this.prisma.payer.findMany({ where: { companyId: r.companyId }, select: { id: true, code: true } })).map((p) => [p.id, p.code]));
    const names = new Map((await this.prisma.user.findMany({ where: { id: { in: r.approvals.map((a) => a.userId) } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    const res = await fetch(target.url, {
      method: 'POST',
      headers: { 'content-type': 'application/fhir+json', authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(Number(process.env.CLINITRACK_TIMEOUT_MS ?? 10_000)),
      body: JSON.stringify({
        messageId: `tariff-change-${r.id}`,
        type: 'prices.changed',
        version: 1,
        sentAt: new Date().toISOString(),
        source: 'fintrack',
        correlation: { facilityCode: last.facilityExtId },
        resource: {
          resourceType: 'Bundle',
          type: 'collection',
          identifier: { value: r.requestNo },
          extension: [
            { url: 'effectiveFrom', valueString: iso(r.appliedFrom ?? r.effectiveFrom) },
            { url: 'approvedBy', valueString: r.approvals.map((a) => names.get(a.userId)).filter(Boolean).join(', ') },
          ],
          entry: r.lines.map((l) => {
            const s = services.get(l.serviceId)!;
            return {
              resource: {
                resourceType: 'ChargeItemDefinition',
                url: `urn:clinitrack:service-item:${s.code}`,
                status: 'active',
                code: { coding: [{ code: s.code, display: s.name }] },
                propertyGroup: [{
                  extension: [...(l.payerId ? [{ url: 'payer', valueString: payers.get(l.payerId) ?? l.payerId }] : []), ...(l.schemeCode ? [{ url: 'scheme', valueString: l.schemeCode }] : [])],
                  priceComponent: [{ type: 'base', amount: { value: l.proposedPrice.toNumber(), currency: r.currency } }],
                }],
              },
            };
          }),
        },
      }),
    });
    if (res.ok) return { accepted: true };
    const text = await res.text().catch(() => '');
    // 422: CliniTrack understood the change and will not make it. Anything else is worth another try.
    if (res.status !== 422) throw new Error(`CliniTrack answered ${res.status}: ${text.slice(0, 300)}`);
    let reason = text.slice(0, 1000);
    try {
      const m = (JSON.parse(text) as { message?: unknown }).message;
      if (typeof m === 'string') reason = m.slice(0, 1000);
    } catch {
      /* not JSON: keep the text */
    }
    return { accepted: false, reason: reason || 'No reason given' };
  }

  /** Try a refused change again, after what stopped it was put right in CliniTrack. */
  async retry(user: AuthUser, id: string) {
    const r = await this.prisma.trfChangeRequest.findUnique({ where: { id } });
    if (!r) throw NotFound('Change request', id);
    assertScope(user, Permission.TARIFF_MANAGE, r.companyId);
    return this.prisma.tx(async (tx) => {
      const n = await tx.trfChangeRequest.updateMany({ where: { id, status: 'APPROVED', clinitrackStatus: 'REFUSED' }, data: { clinitrackStatus: 'PENDING', clinitrackNote: null } });
      if (!n.count) throw new DomainError('INVALID_STATUS', `${r.requestNo} was not refused by CliniTrack`, 409);
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_CHANGE_RESENT', entityType: 'trf_change_request', entityId: id, companyId: r.companyId, data: { requestNo: r.requestNo } });
      return { id, clinitrackStatus: 'PENDING' };
    });
  }
}
