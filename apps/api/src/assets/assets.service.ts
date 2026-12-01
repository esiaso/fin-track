import { Injectable } from '@nestjs/common';
import { AssetCategory, FixedAsset, Prisma } from '@prisma/client';
import { d, Decimal, depreciationSchedule, endOfMonth, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { JournalsService, LineInput } from '../ledger/journals.service';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { dec, iso, resolveAccounts, s4 } from '../ap/ap-common';
import { nextDocNo } from '../payroll/payroll-common';
import { ASSET_DISPOSAL_GAIN_LOSS, ASSET_OPENING, ASSET_SOURCE, glBalances, IN_USE, lockAssets, ON_REGISTER, prevDay } from './assets-common';

export interface CategoryInput {
  companyId: string;
  code: string;
  name: string;
  costAccountId: string;
  accumAccountId: string;
  expenseAccountId: string;
  method?: 'STRAIGHT_LINE' | 'REDUCING_BALANCE';
  usefulLifeMonths: number;
  annualRate?: string;
}

export interface CapitaliseInput {
  companyId: string;
  categoryId: string;
  source: 'AP_INVOICE' | 'RECLASS' | 'OPENING';
  description: string;
  facilityId?: string;
  tagNo?: string;
  serialNo?: string;
  apInvoiceId?: string;
  apInvoiceLineNo?: number;
  sourceAccountId?: string;
  /** Base currency. For a supplier invoice line it defaults to what is left to capitalise on the line. */
  cost?: string;
  inServiceDate: string;
  postingDate?: string;
  residualValue?: string;
  usefulLifeMonths?: number;
  openingAccumulated?: string;
  /** Opening assets only: cost and accumulated depreciation are already in the ledger (opening trial balance), so no journal. */
  openingInLedger?: boolean;
  note?: string;
}

export interface Candidate {
  apInvoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  supplierName: string;
  facilityId: string;
  lineNo: number;
  description: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  amount: string;
  capitalised: string;
  remaining: string;
}

const money = (v: string | undefined, field: string) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (!/^\d{1,16}(\.\d{1,4})?$/.test(v)) throw new DomainError('VALIDATION', `${field} must be a positive amount with up to 4 decimals`);
  return d(v);
};

/**
 * Fixed asset register (A-FA-01, A-FA-03..05). Assets are capitalised from posted supplier invoice lines that hit an
 * asset account, reclassified from work in progress, or brought in as opening balances. One person capitalises,
 * another approves; approval posts DR the category's cost account / CR where the cost sits now (no journal when it is
 * already on the cost account). Disposals post the gain or loss; transfers move cost and accumulated depreciation
 * between facilities. Depreciation runs are in DepreciationService.
 */
@Injectable()
export class AssetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
  ) {}

  // ───────────── categories ─────────────

  async categories(user: AuthUser, companyId: string) {
    assertScope(user, Permission.ASSET_READ, companyId);
    const cats = await this.prisma.assetCategory.findMany({ where: { companyId }, orderBy: { code: 'asc' } });
    const accts = await this.accountsById(cats.flatMap((c) => [c.costAccountId, c.accumAccountId, c.expenseAccountId]));
    const counts = new Map((await this.prisma.fixedAsset.groupBy({ by: ['categoryId'], where: { companyId, status: { in: [...ON_REGISTER] } }, _count: true })).map((g) => [g.categoryId, g._count]));
    return cats.map((c) => ({ ...c, costAccount: accts.get(c.costAccountId) ?? null, accumAccount: accts.get(c.accumAccountId) ?? null, expenseAccount: accts.get(c.expenseAccountId) ?? null, assets: counts.get(c.id) ?? 0 }));
  }

  async createCategory(user: AuthUser, input: CategoryInput) {
    assertScope(user, Permission.ASSET_APPROVE, input.companyId);
    const method = input.method ?? 'STRAIGHT_LINE';
    const rate = this.rateFor(method, input.annualRate);
    return this.prisma.tx(async (tx) => {
      const ids = [input.costAccountId, input.accumAccountId, input.expenseAccountId];
      if (new Set(ids).size !== 3) throw new DomainError('VALIDATION', 'Cost, accumulated depreciation and depreciation expense must be three different accounts');
      const accts = new Map((await tx.account.findMany({ where: { id: { in: ids }, companyId: input.companyId } })).map((a) => [a.id, a]));
      const cost = accts.get(input.costAccountId);
      const acc = accts.get(input.accumAccountId);
      const exp = accts.get(input.expenseAccountId);
      if (!cost || cost.type !== 'ASSET' || cost.controlType !== 'NONE') throw new DomainError('VALIDATION', 'The cost account must be an asset account that is not a control account');
      if (!acc || acc.type !== 'ASSET' || acc.controlType !== 'NONE') throw new DomainError('VALIDATION', 'The accumulated depreciation account must be an asset (contra) account that is not a control account');
      if (!exp || exp.type !== 'EXPENSE') throw new DomainError('VALIDATION', 'The depreciation account must be an expense account');
      const clash = await tx.assetCategory.findFirst({ where: { companyId: input.companyId, OR: [{ accumAccountId: input.costAccountId }, { costAccountId: input.accumAccountId }] } });
      if (clash) throw new DomainError('VALIDATION', `Category ${clash.code} already uses one of these accounts the other way round (cost vs accumulated depreciation)`);
      try {
        const c = await tx.assetCategory.create({ data: { companyId: input.companyId, code: input.code.toUpperCase(), name: input.name, costAccountId: cost.id, accumAccountId: acc.id, expenseAccountId: exp.id, method, usefulLifeMonths: input.usefulLifeMonths, annualRate: rate } });
        await this.audit.record(tx, { actorId: user.id, action: 'ASSET_CATEGORY_CREATED', entityType: 'asset_category', entityId: c.id, companyId: input.companyId, data: { code: c.code, cost: cost.code, accumulated: acc.code, expense: exp.code, method, life: input.usefulLifeMonths, rate } });
        return c;
      } catch (e) {
        if (isUniqueViolation(e)) throw new DomainError('DUPLICATE', `Category ${input.code} already exists`, 409);
        throw e;
      }
    });
  }

  /** Name, default life and method apply to assets capitalised from now on; the accounts of a category never change. */
  async updateCategory(user: AuthUser, id: string, input: { name?: string; usefulLifeMonths?: number; method?: 'STRAIGHT_LINE' | 'REDUCING_BALANCE'; annualRate?: string | null; active?: boolean }) {
    const c0 = await this.prisma.assetCategory.findUnique({ where: { id } });
    if (!c0) throw NotFound('Asset category', id);
    assertScope(user, Permission.ASSET_APPROVE, c0.companyId);
    const method = input.method ?? c0.method;
    const rate = input.method || input.annualRate !== undefined ? this.rateFor(method, input.annualRate ?? (method === c0.method ? c0.annualRate?.toString() : undefined)) : c0.annualRate?.toString() ?? null;
    return this.prisma.tx(async (tx) => {
      const c = await tx.assetCategory.update({ where: { id }, data: { name: input.name ?? undefined, usefulLifeMonths: input.usefulLifeMonths ?? undefined, method, annualRate: rate, active: input.active ?? undefined } });
      await this.audit.record(tx, { actorId: user.id, action: 'ASSET_CATEGORY_UPDATED', entityType: 'asset_category', entityId: id, companyId: c.companyId, data: { before: { name: c0.name, life: c0.usefulLifeMonths, method: c0.method, rate: c0.annualRate?.toString() ?? null, active: c0.active }, after: { name: c.name, life: c.usefulLifeMonths, method: c.method, rate: c.annualRate?.toString() ?? null, active: c.active } } });
      return c;
    });
  }

  private rateFor(method: string, rate?: string | null): string | null {
    if (method !== 'REDUCING_BALANCE') {
      if (rate) throw new DomainError('VALIDATION', 'An annual rate only applies to reducing balance');
      return null;
    }
    if (!rate || !/^0?\.\d{1,6}$/.test(rate) || d(rate).lte(0)) throw new DomainError('VALIDATION', 'Reducing balance needs an annual rate between 0 and 1, such as 0.25');
    return rate;
  }

  // ───────────── capitalisation ─────────────

  /** Posted supplier invoice lines on an asset account that are not yet fully on the register. */
  async candidates(user: AuthUser, companyId: string) {
    assertScope(user, Permission.ASSET_READ, companyId);
    return this.findCandidates(this.prisma, companyId);
  }

  private async findCandidates(db: Tx | PrismaService, companyId: string, only?: { invoiceId: string; lineNo: number; excludeAssetId?: string }): Promise<Candidate[]> {
    const rows = await db.$queryRaw<{ invoice_id: string; invoice_number: string; invoice_date: Date; supplier_name: string; facility_id: string; line_no: number; description: string; account_id: string; code: string; name: string; amount: string; capitalised: string }[]>`
      SELECT i.id AS invoice_id, i.invoice_number, i.invoice_date, s.name AS supplier_name, i.facility_id, il.line_no, il.description,
             jl.account_id, a.code, a.name, jl.base_debit::text AS amount,
             COALESCE((SELECT SUM(fa.cost) FROM fixed_assets fa
                        WHERE fa.ap_invoice_id = i.id AND fa.ap_invoice_line_no = il.line_no
                          AND fa.status NOT IN ('REJECTED', 'CANCELLED')
                          AND fa.id IS DISTINCT FROM ${only?.excludeAssetId ?? null}::uuid), 0)::text AS capitalised
        FROM ap_invoices i
        JOIN suppliers s ON s.id = i.supplier_id
        JOIN ap_invoice_lines il ON il.invoice_id = i.id
        JOIN journal_lines jl ON jl.journal_id = i.journal_id AND jl.dimensions->>'line_no' = il.line_no::text
        JOIN accounts a ON a.id = jl.account_id
       WHERE i.company_id = ${companyId}::uuid AND i.kind = 'INVOICE' AND i.status IN ('POSTED', 'PARTIALLY_SETTLED', 'SETTLED')
         AND a.type = 'ASSET' AND a.control_type = 'NONE' AND jl.base_debit > 0
         AND NOT EXISTS (SELECT 1 FROM asset_categories c WHERE c.accum_account_id = a.id)
         AND (${only?.invoiceId ?? null}::uuid IS NULL OR (i.id = ${only?.invoiceId ?? null}::uuid AND il.line_no = ${only?.lineNo ?? 0}))
       ORDER BY i.invoice_date, i.invoice_number, il.line_no`;
    return rows
      .map((r) => ({
        apInvoiceId: r.invoice_id, invoiceNumber: r.invoice_number, invoiceDate: iso(r.invoice_date), supplierName: r.supplier_name, facilityId: r.facility_id, lineNo: r.line_no, description: r.description,
        accountId: r.account_id, accountCode: r.code, accountName: r.name, amount: s4(d(r.amount)), capitalised: s4(d(r.capitalised)), remaining: s4(d(r.amount).minus(d(r.capitalised))),
      }))
      .filter((c) => only || d(c.remaining).gt(0));
  }

  /** Put an asset on the register as a draft (asset:manage). Another person approves it. */
  async capitalise(user: AuthUser, input: CapitaliseInput) {
    assertScope(user, Permission.ASSET_MANAGE, input.companyId);
    return this.prisma.tx(async (tx) => {
      await lockAssets(tx, input.companyId);
      const cat = await tx.assetCategory.findUnique({ where: { id: input.categoryId } });
      if (!cat || cat.companyId !== input.companyId) throw NotFound('Asset category', input.categoryId);
      if (!cat.active) throw new DomainError('VALIDATION', `Category ${cat.code} is inactive`);
      const residual = money(input.residualValue, 'Residual value') ?? d(0);
      const openingAcc = money(input.openingAccumulated, 'Opening accumulated depreciation') ?? d(0);
      if (input.source !== 'OPENING' && openingAcc.gt(0)) throw new DomainError('VALIDATION', 'Opening accumulated depreciation only applies to assets brought in from a previous system');
      if (input.source !== 'OPENING' && input.openingInLedger) throw new DomainError('VALIDATION', 'openingInLedger only applies to opening assets');
      const src = await this.resolveSource(tx, cat, { ...input, cost: money(input.cost, 'Cost')?.toFixed(4) });
      assertScope(user, Permission.ASSET_MANAGE, input.companyId, src.facilityId);
      const cost = src.cost;
      if (residual.gte(cost)) throw new DomainError('VALIDATION', 'The residual value must be less than the cost');
      if (openingAcc.gt(cost.minus(residual))) throw new DomainError('VALIDATION', 'Opening accumulated depreciation cannot exceed cost less residual value');
      const life = input.usefulLifeMonths ?? cat.usefulLifeMonths;
      if (!Number.isInteger(life) || life < 1 || life > 1200) throw new DomainError('VALIDATION', 'Useful life must be 1 to 1200 months');
      // An opening asset is depreciated by the previous system up to the month before it comes in.
      const monthBefore = prevDay(`${src.postingDate.slice(0, 8)}01`);
      const depreciatedTo = input.source === 'OPENING' && input.inServiceDate <= monthBefore ? monthBefore : null;
      const assetNo = await nextDocNo(tx, input.companyId, 'FIXED_ASSET', 'FA');
      const a = await tx.fixedAsset.create({
        data: {
          companyId: input.companyId, assetNo, categoryId: cat.id, facilityId: src.facilityId, description: input.description, tagNo: input.tagNo ?? null, serialNo: input.serialNo ?? null,
          source: input.source, sourceAccountId: src.sourceAccountId, apInvoiceId: input.source === 'AP_INVOICE' ? input.apInvoiceId! : null, apInvoiceLineNo: input.source === 'AP_INVOICE' ? input.apInvoiceLineNo! : null,
          inServiceDate: new Date(input.inServiceDate), postingDate: new Date(src.postingDate), cost: s4(cost), residualValue: s4(residual), method: cat.method, usefulLifeMonths: life, annualRate: cat.annualRate,
          openingAccumulated: s4(openingAcc), accumulatedDepreciation: s4(openingAcc), depreciatedTo: depreciatedTo ? new Date(depreciatedTo) : null, note: input.note ?? null, createdBy: user.id,
        },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'ASSET_CAPITALISATION_REQUESTED', entityType: 'fixed_asset', entityId: a.id, companyId: input.companyId, data: { assetNo, category: cat.code, source: input.source, cost: s4(cost), apInvoiceId: a.apInvoiceId, lineNo: a.apInvoiceLineNo } });
      return a;
    });
  }

  /** Where the cost comes from, and the checks that must hold at request and again at approval. */
  private async resolveSource(tx: Tx, cat: AssetCategory, input: CapitaliseInput & { excludeAssetId?: string }): Promise<{ sourceAccountId: string; facilityId: string; cost: Decimal; postingDate: string }> {
    const facility = async (id: string | undefined) => {
      if (!id) throw new DomainError('VALIDATION', 'Choose the facility that holds the asset');
      const f = await tx.facility.findUnique({ where: { id } });
      if (!f || f.companyId !== cat.companyId) throw NotFound('Facility', id);
      return f.id;
    };
    if (input.source === 'AP_INVOICE') {
      if (!input.apInvoiceId || !input.apInvoiceLineNo) throw new DomainError('VALIDATION', 'Choose the supplier invoice line to capitalise');
      const [c] = await this.findCandidates(tx, cat.companyId, { invoiceId: input.apInvoiceId, lineNo: input.apInvoiceLineNo, excludeAssetId: input.excludeAssetId });
      if (!c) throw new DomainError('NOT_CAPITALISABLE', 'That invoice line is not a posted supplier invoice line on an asset account', 422);
      const cost = input.cost ? d(input.cost) : d(c.remaining);
      if (cost.lte(0) || cost.gt(d(c.remaining))) throw new DomainError('OVER_CAPITALISED', `Only ${d(c.remaining).toFixed(2)} of ${c.invoiceNumber} line ${c.lineNo} is left to capitalise`, 422, { remaining: c.remaining });
      const sameAccount = c.accountId === cat.costAccountId;
      const postingDate = sameAccount ? c.invoiceDate : input.postingDate ?? (input.inServiceDate > c.invoiceDate ? input.inServiceDate : c.invoiceDate);
      if (postingDate < c.invoiceDate) throw new DomainError('VALIDATION', `The asset cannot be capitalised before the invoice date ${c.invoiceDate}`);
      const facilityId = input.facilityId ? await facility(input.facilityId) : c.facilityId;
      // Moving the cost off another account (work in progress): that account must still hold it, so a reclassification
      // of the same cost (by hand or from the invoice line) cannot be capitalised twice.
      if (!sameAccount) await this.assertHolds(tx, cat.companyId, c.accountId, c.accountCode, facilityId, postingDate, cost);
      return { sourceAccountId: c.accountId, facilityId, cost, postingDate };
    }
    const facilityId = await facility(input.facilityId);
    if (!input.cost || d(input.cost).lte(0)) throw new DomainError('VALIDATION', 'Enter the cost');
    const cost = d(input.cost);
    const postingDate = input.postingDate ?? input.inServiceDate;
    if (input.source === 'OPENING') {
      const sourceAccountId = input.openingInLedger ? cat.costAccountId : (await resolveAccounts(tx, cat.companyId, [ASSET_OPENING])).get(ASSET_OPENING)!;
      return { sourceAccountId, facilityId, cost, postingDate };
    }
    // Reclassification from work in progress (or another asset account) at the facility.
    if (!input.sourceAccountId) throw new DomainError('VALIDATION', 'Choose the account the cost is in now, such as capital work in progress');
    const acct = await tx.account.findUnique({ where: { id: input.sourceAccountId } });
    if (!acct || acct.companyId !== cat.companyId) throw NotFound('Account', input.sourceAccountId);
    if (acct.type !== 'ASSET' || acct.controlType !== 'NONE') throw new DomainError('VALIDATION', `${acct.code} is not an asset account that can be reclassified`);
    if (acct.id === cat.costAccountId) throw new DomainError('VALIDATION', `The cost is already on ${acct.code}; capitalise the supplier invoice line instead`);
    if (await tx.assetCategory.findFirst({ where: { accumAccountId: acct.id } })) throw new DomainError('VALIDATION', `${acct.code} is an accumulated depreciation account`);
    await this.assertHolds(tx, cat.companyId, acct.id, acct.code, facilityId, postingDate, cost);
    return { sourceAccountId: acct.id, facilityId, cost, postingDate };
  }

  private async assertHolds(tx: Tx, companyId: string, accountId: string, code: string, facilityId: string, date: string, cost: Decimal) {
    const bal = d((await glBalances(tx, companyId, [accountId], date, facilityId)).get(accountId) ?? '0');
    if (cost.gt(bal)) throw new DomainError('INSUFFICIENT_BALANCE', `${code} holds ${bal.toFixed(2)} for this facility at ${date}; cannot move ${cost.toFixed(2)} to the asset`, 422, { balance: s4(bal) });
  }

  /** A second person approves: checks again, then posts the capitalisation journal (if the cost is not already on the cost account). */
  async approve(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const a0 = await tx.fixedAsset.findUnique({ where: { id } });
      if (!a0) throw NotFound('Asset', id);
      assertScope(user, Permission.ASSET_APPROVE, a0.companyId, a0.facilityId);
      await lockAssets(tx, a0.companyId);
      const a = await tx.fixedAsset.findUniqueOrThrow({ where: { id } });
      if (a.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Asset is ${a.status}`, 409);
      if (a.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who capitalised the asset cannot approve it', 403);
      const cat = await tx.assetCategory.findUniqueOrThrow({ where: { id: a.categoryId } });
      const src = await this.resolveSource(tx, cat, {
        companyId: a.companyId, categoryId: cat.id, source: a.source, description: a.description, facilityId: a.facilityId, apInvoiceId: a.apInvoiceId ?? undefined, apInvoiceLineNo: a.apInvoiceLineNo ?? undefined,
        sourceAccountId: a.sourceAccountId, cost: a.cost.toString(), inServiceDate: iso(a.inServiceDate), postingDate: iso(a.postingDate), openingInLedger: a.source === 'OPENING' && a.sourceAccountId === cat.costAccountId, excludeAssetId: a.id,
      });
      if (src.sourceAccountId !== a.sourceAccountId) throw new DomainError('STALE_ASSET', 'Where the cost sits has changed since the asset was capitalised. Reject it and capitalise it again.', 409);
      let journalId: string | null = null;
      const lines: LineInput[] = [];
      const dims = { fixed_asset: a.assetNo, asset_id: a.id };
      if (a.sourceAccountId !== cat.costAccountId) {
        lines.push({ accountId: cat.costAccountId, currency: await this.base(tx, a.companyId), debit: s4(dec(a.cost)), credit: '0', facilityId: a.facilityId, description: `Capitalise ${a.assetNo} ${a.description}`, dimensions: dims });
        lines.push({ accountId: a.sourceAccountId, currency: await this.base(tx, a.companyId), debit: '0', credit: s4(dec(a.cost)), facilityId: a.facilityId, description: `Capitalise ${a.assetNo}`, dimensions: dims });
        if (dec(a.openingAccumulated).gt(0)) {
          lines.push({ accountId: a.sourceAccountId, currency: await this.base(tx, a.companyId), debit: s4(dec(a.openingAccumulated)), credit: '0', facilityId: a.facilityId, description: `Opening accumulated depreciation ${a.assetNo}`, dimensions: dims });
          lines.push({ accountId: cat.accumAccountId, currency: await this.base(tx, a.companyId), debit: '0', credit: s4(dec(a.openingAccumulated)), facilityId: a.facilityId, description: `Opening accumulated depreciation ${a.assetNo}`, dimensions: dims });
        }
        const { journal } = await this.journals.postSystemJournal(tx, user.id, {
          companyId: a.companyId, journalDate: iso(a.postingDate), description: `Capitalise ${a.assetNo} ${a.description}`, idempotencyKey: `ASSET_CAP:${a.id}`, source: 'FINTRACK', sourceEntityType: ASSET_SOURCE, sourceEntityId: a.id, lines,
        });
        journalId = journal.id;
      }
      const full = dec(a.accumulatedDepreciation).gte(dec(a.cost).minus(dec(a.residualValue)));
      const out = await tx.fixedAsset.update({ where: { id }, data: { status: full ? 'FULLY_DEPRECIATED' : 'ACTIVE', decidedBy: user.id, decidedAt: new Date(), journalId } });
      await this.audit.record(tx, { actorId: user.id, action: 'ASSET_CAPITALISED', entityType: 'fixed_asset', entityId: id, companyId: a.companyId, data: { assetNo: a.assetNo, cost: a.cost.toString(), journalId } });
      return out;
    });
  }

  /** The person who capitalised cancels their own draft; an approver rejects it. */
  async reject(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const a0 = await tx.fixedAsset.findUnique({ where: { id } });
      if (!a0) throw NotFound('Asset', id);
      const byMaker = a0.createdBy === user.id;
      assertScope(user, byMaker ? Permission.ASSET_MANAGE : Permission.ASSET_APPROVE, a0.companyId, a0.facilityId);
      await tx.$queryRaw`SELECT id FROM fixed_assets WHERE id = ${id}::uuid FOR UPDATE`;
      const a = await tx.fixedAsset.findUniqueOrThrow({ where: { id } });
      if (a.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Asset is ${a.status}`, 409);
      const out = await tx.fixedAsset.update({ where: { id }, data: { status: byMaker ? 'CANCELLED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: byMaker ? 'ASSET_CANCELLED' : 'ASSET_REJECTED', entityType: 'fixed_asset', entityId: id, companyId: a.companyId, data: { assetNo: a.assetNo, reason } });
      return out;
    });
  }

  // ───────────── reading ─────────────

  async list(user: AuthUser, q: { companyId: string; status?: string; facilityId?: string; categoryId?: string }) {
    assertScope(user, Permission.ASSET_READ, q.companyId, q.facilityId);
    const where: Prisma.FixedAssetWhereInput = { companyId: q.companyId };
    if (q.status) where.status = q.status as FixedAsset['status'];
    if (q.facilityId) where.facilityId = q.facilityId;
    if (q.categoryId) where.categoryId = q.categoryId;
    const assets = await this.prisma.fixedAsset.findMany({ where, orderBy: { assetNo: 'desc' }, take: 1000 });
    const [cats, facs] = await Promise.all([this.categoryMap(q.companyId), this.facilityMap(q.companyId)]);
    return assets.map((a) => this.view(a, cats, facs));
  }

  async get(user: AuthUser, id: string) {
    const a = await this.prisma.fixedAsset.findUnique({ where: { id } });
    if (!a) throw NotFound('Asset', id);
    assertScope(user, Permission.ASSET_READ, a.companyId);
    const [cats, facs, depreciation, disposals, transfers, src] = await Promise.all([
      this.categoryMap(a.companyId),
      this.facilityMap(a.companyId),
      this.prisma.depreciationLine.findMany({ where: { assetId: id, run: { status: 'POSTED' } }, include: { run: { select: { id: true, runNo: true, status: true, asOfDate: true } } }, orderBy: { toDate: 'asc' } }),
      this.prisma.assetDisposal.findMany({ where: { assetId: id }, orderBy: { createdAt: 'desc' } }),
      this.prisma.assetTransfer.findMany({ where: { assetId: id }, orderBy: { transferDate: 'asc' } }),
      this.prisma.account.findUnique({ where: { id: a.sourceAccountId }, select: { code: true, name: true } }),
    ]);
    const invoice = a.apInvoiceId ? await this.prisma.apInvoice.findUnique({ where: { id: a.apInvoiceId }, select: { id: true, invoiceNumber: true, invoiceDate: true } }) : null;
    const journalIds = [a.journalId, ...disposals.map((x) => x.journalId), ...transfers.map((x) => x.journalId), ...depreciation.map(() => null)].filter((x): x is string => !!x);
    const journals = new Map((await this.prisma.journal.findMany({ where: { id: { in: journalIds } }, select: { id: true, journalNo: true } })).map((j) => [j.id, j.journalNo]));
    // What the rest of the useful life looks like from here (not posted).
    const lifeEnd = endOfMonth(iso(new Date(Date.UTC(a.inServiceDate.getUTCFullYear(), a.inServiceDate.getUTCMonth() + a.usefulLifeMonths + 1, 1))));
    const schedule = IN_USE.includes(a.status as (typeof IN_USE)[number]) || a.status === 'DRAFT' ? depreciationSchedule(this.depreciable(a), lifeEnd) : [];
    return {
      ...this.view(a, cats, facs),
      sourceAccount: src,
      invoice: invoice ? { ...invoice, invoiceDate: iso(invoice.invoiceDate) } : null,
      journalNo: a.journalId ? journals.get(a.journalId) ?? null : null,
      depreciation: depreciation.map((l) => ({ id: l.id, runId: l.run.id, runNo: l.run.runNo, status: l.run.status, fromDate: iso(l.fromDate), toDate: iso(l.toDate), amount: l.amount.toString(), facility: facs.get(l.facilityId)?.code ?? null })),
      disposals: disposals.map((x) => ({ ...x, journalNo: x.journalId ? journals.get(x.journalId) ?? null : null })),
      transfers: transfers.map((x) => ({ ...x, from: facs.get(x.fromFacilityId) ?? null, to: facs.get(x.toFacilityId) ?? null, journalNo: journals.get(x.journalId) ?? null })),
      schedule,
    };
  }

  depreciable(a: FixedAsset) {
    return { cost: a.cost.toString(), residualValue: a.residualValue.toString(), method: a.method, usefulLifeMonths: a.usefulLifeMonths, annualRate: a.annualRate?.toString() ?? null, inServiceDate: iso(a.inServiceDate), accumulated: a.accumulatedDepreciation.toString(), depreciatedTo: a.depreciatedTo ? iso(a.depreciatedTo) : null };
  }

  private view(a: FixedAsset, cats: Map<string, { code: string; name: string }>, facs: Map<string, { code: string; name: string }>) {
    return {
      ...a,
      inServiceDate: iso(a.inServiceDate), postingDate: iso(a.postingDate), depreciatedTo: a.depreciatedTo ? iso(a.depreciatedTo) : null, disposedOn: a.disposedOn ? iso(a.disposedOn) : null,
      category: cats.get(a.categoryId) ?? null, facility: facs.get(a.facilityId) ?? null,
      netBookValue: s4(dec(a.cost).minus(dec(a.accumulatedDepreciation))),
    };
  }

  // ───────────── transfers ─────────────

  /** Move an asset to another facility (asset:approve): its cost and accumulated depreciation move with it in the ledger. */
  async transfer(user: AuthUser, id: string, input: { toFacilityId: string; transferDate: string; reason: string }) {
    return this.prisma.tx(async (tx) => {
      const a0 = await tx.fixedAsset.findUnique({ where: { id } });
      if (!a0) throw NotFound('Asset', id);
      assertScope(user, Permission.ASSET_APPROVE, a0.companyId, a0.facilityId);
      assertScope(user, Permission.ASSET_APPROVE, a0.companyId, input.toFacilityId);
      await lockAssets(tx, a0.companyId);
      const a = await tx.fixedAsset.findUniqueOrThrow({ where: { id } });
      if (!IN_USE.includes(a.status as (typeof IN_USE)[number])) throw new DomainError('INVALID_STATUS', `Asset is ${a.status}`, 409);
      if (a.facilityId === input.toFacilityId) throw new DomainError('VALIDATION', 'The asset is already at that facility');
      const to = await tx.facility.findUnique({ where: { id: input.toFacilityId } });
      if (!to || to.companyId !== a.companyId) throw NotFound('Facility', input.toFacilityId);
      if (input.transferDate < iso(a.postingDate)) throw new DomainError('VALIDATION', `The asset was capitalised on ${iso(a.postingDate)}`);
      if (a.depreciatedTo && input.transferDate < iso(a.depreciatedTo)) throw new DomainError('DEPRECIATED_PAST_DATE', `Depreciation is posted to ${iso(a.depreciatedTo)} at the current facility; transfer on or after that date`, 409);
      const pending = await tx.assetDisposal.findFirst({ where: { assetId: id, status: 'DRAFT' } });
      if (pending) throw new DomainError('DISPOSAL_PENDING', `Disposal ${pending.disposalNo} is waiting for approval`, 409);
      const cat = await tx.assetCategory.findUniqueOrThrow({ where: { id: a.categoryId } });
      const ccy = await this.base(tx, a.companyId);
      const cost = s4(dec(a.cost));
      const acc = dec(a.accumulatedDepreciation);
      const dims = { fixed_asset: a.assetNo, asset_id: a.id };
      const lines: LineInput[] = [
        { accountId: cat.costAccountId, currency: ccy, debit: cost, credit: '0', facilityId: to.id, description: `Transfer in ${a.assetNo}`, dimensions: dims },
        { accountId: cat.costAccountId, currency: ccy, debit: '0', credit: cost, facilityId: a.facilityId, description: `Transfer out ${a.assetNo}`, dimensions: dims },
      ];
      if (acc.gt(0)) {
        lines.push({ accountId: cat.accumAccountId, currency: ccy, debit: s4(acc), credit: '0', facilityId: a.facilityId, description: `Transfer out ${a.assetNo}`, dimensions: dims });
        lines.push({ accountId: cat.accumAccountId, currency: ccy, debit: '0', credit: s4(acc), facilityId: to.id, description: `Transfer in ${a.assetNo}`, dimensions: dims });
      }
      const n = await tx.assetTransfer.count({ where: { assetId: id } });
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: a.companyId, journalDate: input.transferDate, description: `Transfer ${a.assetNo} to ${to.code}: ${input.reason}`, idempotencyKey: `ASSET_TRF:${a.id}:${n + 1}`, source: 'FINTRACK', sourceEntityType: 'asset_transfer', sourceEntityId: a.id, lines,
      });
      const t = await tx.assetTransfer.create({ data: { companyId: a.companyId, assetId: id, fromFacilityId: a.facilityId, toFacilityId: to.id, transferDate: new Date(input.transferDate), reason: input.reason, cost, accumulated: s4(acc), journalId: journal.id, createdBy: user.id } });
      await tx.fixedAsset.update({ where: { id }, data: { facilityId: to.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'ASSET_TRANSFERRED', entityType: 'fixed_asset', entityId: id, companyId: a.companyId, data: { assetNo: a.assetNo, from: a.facilityId, to: to.id, date: input.transferDate, reason: input.reason, journalId: journal.id } });
      return t;
    });
  }

  // ───────────── disposals ─────────────

  async requestDisposal(user: AuthUser, assetId: string, input: { disposalDate: string; proceeds?: string; bankMappingKey?: string; reason: string }) {
    const a0 = await this.prisma.fixedAsset.findUnique({ where: { id: assetId } });
    if (!a0) throw NotFound('Asset', assetId);
    assertScope(user, Permission.ASSET_MANAGE, a0.companyId, a0.facilityId);
    const proceeds = money(input.proceeds, 'Proceeds') ?? d(0);
    if (proceeds.gt(0) && !input.bankMappingKey?.startsWith('BANK:')) throw new DomainError('VALIDATION', 'Say which bank or cash account received the proceeds');
    try {
      return await this.prisma.tx(async (tx) => {
        await lockAssets(tx, a0.companyId);
        const a = await tx.fixedAsset.findUniqueOrThrow({ where: { id: assetId } });
        if (!IN_USE.includes(a.status as (typeof IN_USE)[number])) throw new DomainError('INVALID_STATUS', `Asset is ${a.status}`, 409);
        if (input.disposalDate < iso(a.postingDate)) throw new DomainError('VALIDATION', `The asset was capitalised on ${iso(a.postingDate)}`);
        if (a.depreciatedTo && input.disposalDate <= iso(a.depreciatedTo)) throw new DomainError('DEPRECIATED_PAST_DATE', `Depreciation is already posted to ${iso(a.depreciatedTo)}; the disposal date must be after it`, 409);
        if (proceeds.gt(0)) await resolveAccounts(tx, a.companyId, [input.bankMappingKey!]);
        const disposalNo = await nextDocNo(tx, a.companyId, 'ASSET_DISPOSAL', 'DSP');
        const x = await tx.assetDisposal.create({ data: { companyId: a.companyId, assetId, disposalNo, disposalDate: new Date(input.disposalDate), proceeds: s4(proceeds), bankMappingKey: proceeds.gt(0) ? input.bankMappingKey! : null, reason: input.reason, createdBy: user.id } });
        await this.audit.record(tx, { actorId: user.id, action: 'ASSET_DISPOSAL_REQUESTED', entityType: 'asset_disposal', entityId: x.id, companyId: a.companyId, data: { assetNo: a.assetNo, disposalNo, date: input.disposalDate, proceeds: s4(proceeds), reason: input.reason } });
        return x;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('DUPLICATE', 'A disposal of this asset is already waiting or posted', 409);
      throw e;
    }
  }

  /**
   * Approve a disposal (not the requester). Depreciation must be posted up to the end of the month before the disposal;
   * nothing is charged for the disposal month (A-FA-04). Posts DR accumulated depreciation, DR bank (proceeds),
   * CR cost, and the difference to gain or loss on disposal.
   */
  async approveDisposal(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const x0 = await tx.assetDisposal.findUnique({ where: { id } });
      if (!x0) throw NotFound('Disposal', id);
      const a0 = await tx.fixedAsset.findUniqueOrThrow({ where: { id: x0.assetId } });
      assertScope(user, Permission.ASSET_APPROVE, x0.companyId, a0.facilityId);
      await lockAssets(tx, x0.companyId);
      const x = await tx.assetDisposal.findUniqueOrThrow({ where: { id } });
      const a = await tx.fixedAsset.findUniqueOrThrow({ where: { id: x.assetId } });
      if (x.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Disposal is ${x.status}`, 409);
      if (x.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who asked for the disposal cannot approve it', 403);
      if (!IN_USE.includes(a.status as (typeof IN_USE)[number])) throw new DomainError('INVALID_STATUS', `Asset is ${a.status}`, 409);
      const date = iso(x.disposalDate);
      if (a.depreciatedTo && date <= iso(a.depreciatedTo)) throw new DomainError('DEPRECIATED_PAST_DATE', `Depreciation is already posted to ${iso(a.depreciatedTo)}; reject this disposal and date it after that`, 409);
      const before = prevDay(`${date.slice(0, 8)}01`);
      const owed = depreciationSchedule(this.depreciable(a), before);
      if (owed.length) {
        const total = owed.reduce((s, m) => s.plus(d(m.amount)), d(0));
        throw new DomainError('DEPRECIATION_NOT_POSTED', `Post depreciation for ${a.assetNo} up to ${before} first (${total.toFixed(2)} for ${owed[0].month}${owed.length > 1 ? ` to ${owed[owed.length - 1].month}` : ''})`, 409, { through: before, amount: total.toFixed(2) });
      }
      const cat = await tx.assetCategory.findUniqueOrThrow({ where: { id: a.categoryId } });
      const keys = [ASSET_DISPOSAL_GAIN_LOSS, ...(x.bankMappingKey ? [x.bankMappingKey] : [])];
      const acct = await resolveAccounts(tx, a.companyId, keys);
      const ccy = await this.base(tx, a.companyId);
      const cost = dec(a.cost);
      const acc = dec(a.accumulatedDepreciation);
      const proceeds = dec(x.proceeds);
      const gain = proceeds.minus(cost.minus(acc));
      const dims = { fixed_asset: a.assetNo, asset_id: a.id, asset_disposal: x.disposalNo };
      const lines: LineInput[] = [];
      if (acc.gt(0)) lines.push({ accountId: cat.accumAccountId, currency: ccy, debit: s4(acc), credit: '0', facilityId: a.facilityId, description: `Dispose ${a.assetNo}: accumulated depreciation`, dimensions: dims });
      if (proceeds.gt(0)) lines.push({ accountId: acct.get(x.bankMappingKey!)!, currency: ccy, debit: s4(proceeds), credit: '0', facilityId: a.facilityId, description: `Proceeds ${x.disposalNo} ${a.assetNo}`, dimensions: dims });
      lines.push({ accountId: cat.costAccountId, currency: ccy, debit: '0', credit: s4(cost), facilityId: a.facilityId, description: `Dispose ${a.assetNo}: cost`, dimensions: dims });
      if (!gain.isZero()) lines.push({ accountId: acct.get(ASSET_DISPOSAL_GAIN_LOSS)!, currency: ccy, debit: gain.lt(0) ? s4(gain.neg()) : '0', credit: gain.gt(0) ? s4(gain) : '0', facilityId: a.facilityId, description: `${gain.gt(0) ? 'Gain' : 'Loss'} on disposal of ${a.assetNo}`, dimensions: dims });
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: a.companyId, journalDate: date, description: `Disposal ${x.disposalNo} of ${a.assetNo} ${a.description}: ${x.reason}`, idempotencyKey: `ASSET_DSP:${x.id}`, source: 'FINTRACK', sourceEntityType: 'asset_disposal', sourceEntityId: x.id, lines,
      });
      const out = await tx.assetDisposal.update({ where: { id }, data: { status: 'POSTED', decidedBy: user.id, decidedAt: new Date(), costAtDisposal: s4(cost), accumulatedAtDisposal: s4(acc), gainLoss: s4(gain), journalId: journal.id } });
      await tx.fixedAsset.update({ where: { id: a.id }, data: { status: 'DISPOSED', disposedOn: x.disposalDate } });
      await this.audit.record(tx, { actorId: user.id, action: 'ASSET_DISPOSED', entityType: 'fixed_asset', entityId: a.id, companyId: a.companyId, data: { assetNo: a.assetNo, disposalNo: x.disposalNo, proceeds: s4(proceeds), gainLoss: s4(gain), journalId: journal.id } });
      return out;
    });
  }

  async rejectDisposal(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const x0 = await tx.assetDisposal.findUnique({ where: { id } });
      if (!x0) throw NotFound('Disposal', id);
      const byMaker = x0.createdBy === user.id;
      assertScope(user, byMaker ? Permission.ASSET_MANAGE : Permission.ASSET_APPROVE, x0.companyId);
      await tx.$queryRaw`SELECT id FROM asset_disposals WHERE id = ${id}::uuid FOR UPDATE`;
      const x = await tx.assetDisposal.findUniqueOrThrow({ where: { id } });
      if (x.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Disposal is ${x.status}`, 409);
      const out = await tx.assetDisposal.update({ where: { id }, data: { status: byMaker ? 'CANCELLED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: byMaker ? 'ASSET_DISPOSAL_CANCELLED' : 'ASSET_DISPOSAL_REJECTED', entityType: 'asset_disposal', entityId: id, companyId: x.companyId, data: { disposalNo: x.disposalNo, reason } });
      return out;
    });
  }

  async disposals(user: AuthUser, companyId: string) {
    assertScope(user, Permission.ASSET_READ, companyId);
    const xs = await this.prisma.assetDisposal.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' }, take: 500 });
    const assets = new Map((await this.prisma.fixedAsset.findMany({ where: { id: { in: xs.map((x) => x.assetId) } }, select: { id: true, assetNo: true, description: true, cost: true, accumulatedDepreciation: true } })).map((a) => [a.id, a]));
    return xs.map((x) => ({ ...x, disposalDate: iso(x.disposalDate), asset: assets.get(x.assetId) ?? null }));
  }

  // ───────────── register and reconciliation ─────────────

  /** The register at a date: each asset capitalised by then and not yet disposed, with accumulated depreciation posted by then. */
  async register(user: AuthUser, q: { companyId: string; asOf: string; facilityId?: string; categoryId?: string }) {
    assertScope(user, Permission.ASSET_READ, q.companyId, q.facilityId);
    const rows = await this.registerRows(this.prisma, q.companyId, q.asOf);
    const [cats, facs] = await Promise.all([this.categoryMap(q.companyId), this.facilityMap(q.companyId)]);
    const out = rows
      .filter((r) => (!q.facilityId || r.facilityId === q.facilityId) && (!q.categoryId || r.categoryId === q.categoryId))
      .map((r) => ({ ...r, category: cats.get(r.categoryId)?.name ?? '', categoryCode: cats.get(r.categoryId)?.code ?? '', facility: facs.get(r.facilityId)?.code ?? '' }));
    const totals = { cost: s4(out.reduce((s, r) => s.plus(d(r.cost)), d(0))), accumulated: s4(out.reduce((s, r) => s.plus(d(r.accumulated)), d(0))), netBookValue: s4(out.reduce((s, r) => s.plus(d(r.netBookValue)), d(0))) };
    return { asOf: q.asOf, rows: out, totals };
  }

  async registerRows(db: Tx | PrismaService, companyId: string, asOf: string) {
    const rows = await db.$queryRaw<{ id: string; asset_no: string; description: string; tag_no: string | null; category_id: string; facility_id: string; in_service_date: Date; method: string; useful_life_months: number; cost: string; accumulated: string; status: string }[]>`
      SELECT fa.id, fa.asset_no, fa.description, fa.tag_no, fa.category_id, fa.facility_id, fa.in_service_date, fa.method::text, fa.useful_life_months,
             fa.cost::text AS cost,
             (fa.opening_accumulated + COALESCE((SELECT SUM(l.amount) FROM depreciation_lines l JOIN depreciation_runs r ON r.id = l.run_id
                                                  WHERE l.asset_id = fa.id AND r.status = 'POSTED' AND r.as_of_date <= ${asOf}::date), 0))::text AS accumulated,
             fa.status::text
        FROM fixed_assets fa
       WHERE fa.company_id = ${companyId}::uuid AND fa.status IN ('ACTIVE', 'FULLY_DEPRECIATED', 'DISPOSED')
         AND fa.posting_date <= ${asOf}::date AND (fa.disposed_on IS NULL OR fa.disposed_on > ${asOf}::date)
       ORDER BY fa.asset_no`;
    return rows.map((r) => ({
      id: r.id, assetNo: r.asset_no, description: r.description, tagNo: r.tag_no, categoryId: r.category_id, facilityId: r.facility_id, inServiceDate: iso(r.in_service_date), method: r.method, usefulLifeMonths: r.useful_life_months,
      cost: s4(d(r.cost)), accumulated: s4(d(r.accumulated)), netBookValue: s4(d(r.cost).minus(d(r.accumulated))), status: r.status,
    }));
  }

  /** Each category's cost and accumulated depreciation accounts in the ledger against the register, at a date. */
  async reconciliation(user: AuthUser, companyId: string, asOf: string) {
    assertScope(user, Permission.ASSET_READ, companyId);
    return this.reconcile(this.prisma, companyId, asOf);
  }

  async reconcile(db: Tx | PrismaService, companyId: string, asOf: string) {
    const cats = await db.assetCategory.findMany({ where: { companyId } });
    if (!cats.length) return [];
    const reg = await this.registerRows(db, companyId, asOf);
    const byCat = new Map(cats.map((c) => [c.id, c]));
    const want = new Map<string, { kind: 'COST' | 'ACCUMULATED'; register: Decimal }>();
    for (const c of cats) {
      if (!want.has(c.costAccountId)) want.set(c.costAccountId, { kind: 'COST', register: d(0) });
      if (!want.has(c.accumAccountId)) want.set(c.accumAccountId, { kind: 'ACCUMULATED', register: d(0) });
    }
    for (const r of reg) {
      const c = byCat.get(r.categoryId)!;
      want.get(c.costAccountId)!.register = want.get(c.costAccountId)!.register.plus(d(r.cost));
      want.get(c.accumAccountId)!.register = want.get(c.accumAccountId)!.register.plus(d(r.accumulated));
    }
    const gl = await glBalances(db, companyId, [...want.keys()], asOf);
    const accts = new Map((await db.account.findMany({ where: { id: { in: [...want.keys()] } }, select: { id: true, code: true, name: true } })).map((a) => [a.id, a]));
    return [...want.entries()]
      .map(([id, w]) => {
        const raw = d(gl.get(id) ?? '0');
        // Accumulated depreciation is a credit balance; show it as a positive amount like the register does.
        const glBalance = w.kind === 'COST' ? raw : raw.neg();
        return { accountId: id, code: accts.get(id)?.code ?? '', name: accts.get(id)?.name ?? '', kind: w.kind, glBalance: s4(glBalance), registerBalance: s4(w.register), difference: s4(glBalance.minus(w.register)) };
      })
      .sort((a, b) => a.code.localeCompare(b.code));
  }

  // ───────────── helpers ─────────────

  private async base(tx: Tx, companyId: string) {
    return (await tx.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } })).baseCurrency;
  }

  private async accountsById(ids: string[]) {
    return new Map((await this.prisma.account.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, code: true, name: true } })).map((a) => [a.id, a]));
  }

  async categoryMap(companyId: string) {
    return new Map((await this.prisma.assetCategory.findMany({ where: { companyId }, select: { id: true, code: true, name: true } })).map((c) => [c.id, c]));
  }

  async facilityMap(companyId: string) {
    return new Map((await this.prisma.facility.findMany({ where: { companyId }, select: { id: true, code: true, name: true } })).map((f) => [f.id, f]));
  }
}
