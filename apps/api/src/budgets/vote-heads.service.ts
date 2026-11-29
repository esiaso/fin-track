import { Injectable } from '@nestjs/common';
import { Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { CommitmentsService } from './commitments.service';

export interface VoteHeadInput {
  companyId: string;
  code: string;
  name: string;
  description?: string;
  facilityId?: string;
  departmentId?: string;
  parentId?: string;
  active?: boolean;
}

/** Vote heads and the GL-account map that routes commitments and actuals to them. */
@Injectable()
export class VoteHeadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly commitments: CommitmentsService,
  ) {}

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.BUDGET_READ, companyId);
    const [rows, accounts] = await Promise.all([
      this.prisma.voteHead.findMany({ where: { companyId }, orderBy: { code: 'asc' }, include: { accounts: true } }),
      this.prisma.account.findMany({ where: { companyId }, select: { id: true, code: true, name: true, type: true } }),
    ]);
    const acc = new Map(accounts.map((a) => [a.id, a]));
    return rows.map((v) => ({ ...v, accounts: v.accounts.map((m) => ({ ...m, account: acc.get(m.accountId) ?? null })) }));
  }

  async upsert(user: AuthUser, input: VoteHeadInput) {
    assertScope(user, Permission.BUDGET_MANAGE, input.companyId);
    if (input.facilityId) await this.assertFacility(input.companyId, input.facilityId);
    if (input.departmentId) {
      const dep = await this.prisma.department.findUnique({ where: { id: input.departmentId }, include: { facility: true } });
      if (!dep || dep.facility.companyId !== input.companyId) throw new DomainError('VALIDATION', 'Department does not belong to this company', 422);
    }
    try {
      return await this.prisma.tx(async (tx) => {
        const existing = await tx.voteHead.findUnique({ where: { companyId_code: { companyId: input.companyId, code: input.code } } });
        if (input.parentId) {
          const parent = await tx.voteHead.findUnique({ where: { id: input.parentId } });
          if (!parent || parent.companyId !== input.companyId) throw new DomainError('VALIDATION', 'Parent vote head not found in this company', 422);
          if (existing && parent.id === existing.id) throw new DomainError('VALIDATION', 'A vote head cannot be its own parent', 422);
        }
        const data = { name: input.name, description: input.description ?? null, facilityId: input.facilityId ?? null, departmentId: input.departmentId ?? null, parentId: input.parentId ?? null, ...(input.active !== undefined ? { active: input.active } : {}) };
        const v = existing ? await tx.voteHead.update({ where: { id: existing.id }, data }) : await tx.voteHead.create({ data: { companyId: input.companyId, code: input.code, ...data } });
        await this.audit.record(tx, { actorId: user.id, action: existing ? 'VOTE_HEAD_UPDATED' : 'VOTE_HEAD_CREATED', entityType: 'bg_vote_head', entityId: v.id, companyId: input.companyId, data: { code: v.code, name: v.name, active: v.active } });
        return v;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('DUPLICATE_VOTE_HEAD', `Vote head ${input.code} already exists`, 409);
      throw e;
    }
  }

  /** Map a GL account (optionally for one facility) to a vote head. Unmapped commitments are re-resolved at once. */
  async mapAccount(user: AuthUser, voteHeadId: string, accountId: string, facilityId?: string) {
    const v = await this.prisma.voteHead.findUnique({ where: { id: voteHeadId } });
    if (!v) throw NotFound('Vote head', voteHeadId);
    assertScope(user, Permission.BUDGET_MANAGE, v.companyId);
    const a = await this.prisma.account.findUnique({ where: { id: accountId } });
    if (!a || a.companyId !== v.companyId) throw new DomainError('VALIDATION', 'Account not found in this company', 422);
    if (a.type !== 'EXPENSE' && a.type !== 'ASSET') throw new DomainError('VALIDATION', 'Only expense and asset (capital) accounts consume a vote head', 422);
    if (a.controlType !== 'NONE') throw new DomainError('VALIDATION', `${a.code} is a control account; map the expense or asset account instead`, 422);
    if (facilityId) await this.assertFacility(v.companyId, facilityId);
    try {
      return await this.prisma.tx(async (tx) => {
        const m = await tx.voteHeadAccount.create({ data: { companyId: v.companyId, voteHeadId, accountId, facilityId: facilityId ?? null, createdBy: user.id } });
        await this.audit.record(tx, { actorId: user.id, action: 'VOTE_HEAD_ACCOUNT_MAPPED', entityType: 'bg_vote_head', entityId: voteHeadId, companyId: v.companyId, data: { account: a.code, facilityId: facilityId ?? null } });
        await this.commitments.reresolve(tx, v.companyId);
        return m;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('DUPLICATE_MAPPING', `Account ${a.code} is already mapped${facilityId ? ' for this facility' : ''}`, 409);
      throw e;
    }
  }

  async unmapAccount(user: AuthUser, mappingId: string) {
    const m = await this.prisma.voteHeadAccount.findUnique({ where: { id: mappingId } });
    if (!m) throw NotFound('Vote head mapping', mappingId);
    assertScope(user, Permission.BUDGET_MANAGE, m.companyId);
    return this.prisma.tx(async (tx) => {
      await tx.voteHeadAccount.delete({ where: { id: mappingId } });
      await this.audit.record(tx, { actorId: user.id, action: 'VOTE_HEAD_ACCOUNT_UNMAPPED', entityType: 'bg_vote_head', entityId: m.voteHeadId, companyId: m.companyId, data: { accountId: m.accountId, facilityId: m.facilityId } });
      return { ok: true };
    });
  }

  private async assertFacility(companyId: string, facilityId: string) {
    const f = await this.prisma.facility.findUnique({ where: { id: facilityId } });
    if (!f || f.companyId !== companyId) throw new DomainError('VALIDATION', 'Facility does not belong to this company', 422);
  }
}
