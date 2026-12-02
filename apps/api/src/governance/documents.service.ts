import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { DOCUMENT_MAX_BYTES, DocumentEntityType, documentContentType, Permission, retainUntil, safeFileName } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { DomainError, Forbidden, NotFound } from '../common/errors';
import { RulesService } from '../treasury/rules.service';
import { StorageService } from './storage.service';

interface Owner { companyId: string; facilityId: string | null; label: string; read: Permission; canAdd: boolean; canRemove: (uploadedBy: string) => boolean; why?: string }

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Supporting documents (C5, decision 8): files attached to journals, reconciliations, compliance submissions and
 * licences. Each file is hashed (SHA-256) on upload and checked on every download; rows are never deleted and the
 * stored object is kept at least DOCUMENT_RETENTION_YEARS after upload. Removing a file only hides it, with a reason.
 */
@Injectable()
export class DocumentsService {
  private readonly log = new Logger(DocumentsService.name);
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly storage: StorageService, private readonly rules: RulesService) {}

  /** Files still attached (not removed) to an entity. */
  liveCount(db: Tx | PrismaService, entityType: DocumentEntityType, entityId: string) {
    return db.docFile.count({ where: { entityType, entityId, removedAt: null } });
  }

  async list(user: AuthUser, entityType: DocumentEntityType, entityId: string) {
    const o = await this.owner(user, entityType, entityId);
    assertScope(user, o.read, o.companyId, o.facilityId);
    const rows = await this.prisma.docFile.findMany({ where: { entityType, entityId }, orderBy: { uploadedAt: 'asc' } });
    const names = await this.names(rows.flatMap((r) => [r.uploadedBy, r.removedBy]));
    return {
      canAdd: o.canAdd,
      why: o.why ?? null,
      files: rows.map((r) => ({
        id: r.id, fileName: r.fileName, contentType: r.contentType, sizeBytes: r.sizeBytes, sha256: r.sha256, retainUntil: r.retainUntil.toISOString().slice(0, 10),
        uploadedBy: names.get(r.uploadedBy) ?? r.uploadedBy, uploadedAt: r.uploadedAt, removedAt: r.removedAt, removedBy: r.removedBy ? names.get(r.removedBy) ?? r.removedBy : null, removeReason: r.removeReason,
        canRemove: !r.removedAt && o.canRemove(r.uploadedBy),
      })),
    };
  }

  async upload(user: AuthUser, x: { entityType: DocumentEntityType; entityId: string; fileName: string; content: string }) {
    const o = await this.owner(user, x.entityType, x.entityId);
    assertScope(user, o.read, o.companyId, o.facilityId);
    if (!o.canAdd) throw Forbidden(o.why ?? `You cannot attach documents to ${o.label}`);
    const fileName = safeFileName(x.fileName);
    const contentType = documentContentType(fileName);
    if (!contentType) throw new DomainError('INVALID_FILE', 'Attach a PDF, image, spreadsheet, Word document, CSV, text or email file', 422);
    const body = Buffer.from(x.content, 'base64');
    if (!body.length) throw new DomainError('INVALID_FILE', 'The file is empty', 422);
    if (body.length > DOCUMENT_MAX_BYTES) throw new DomainError('INVALID_FILE', 'The file is larger than 5 MB', 422);
    const sha256 = createHash('sha256').update(body).digest('hex');
    const id = randomUUID();
    const key = `${o.companyId}/${x.entityType.toLowerCase()}/${x.entityId}/${id}-${fileName.replace(/ /g, '_')}`;
    const years = (await this.rules.value(this.prisma, o.companyId, 'DOCUMENT_RETENTION_YEARS')).toNumber();
    try {
      await this.storage.put(key, body, contentType, sha256);
    } catch (e) {
      this.log.error(e);
      throw new DomainError('STORAGE_UNAVAILABLE', `The document store could not save the file: ${(e as Error).message}`, 503);
    }
    return this.prisma.tx(async (tx) => {
      const f = await tx.docFile.create({
        data: { id, companyId: o.companyId, entityType: x.entityType, entityId: x.entityId, fileName, contentType, sizeBytes: body.length, sha256, storageDriver: this.storage.driver, storageKey: key, retainUntil: new Date(retainUntil(today(), years)), uploadedBy: user.id },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCUMENT_ATTACHED', entityType: x.entityType.toLowerCase(), entityId: x.entityId, companyId: o.companyId, data: { documentId: f.id, fileName, sha256, sizeBytes: body.length } });
      return { id: f.id, fileName: f.fileName, contentType: f.contentType, sizeBytes: f.sizeBytes, sha256: f.sha256, retainUntil: f.retainUntil.toISOString().slice(0, 10), uploadedAt: f.uploadedAt };
    });
  }

  /** The file's bytes after checking them against the hash taken at upload. */
  async content(user: AuthUser, id: string) {
    const f = await this.prisma.docFile.findUnique({ where: { id } });
    if (!f) throw NotFound('Document', id);
    const o = await this.owner(user, f.entityType as DocumentEntityType, f.entityId);
    assertScope(user, o.read, o.companyId, o.facilityId);
    let body: Buffer;
    try {
      body = await this.storage.get(f.storageKey);
    } catch (e) {
      throw new DomainError('STORAGE_UNAVAILABLE', `The document store could not return the file: ${(e as Error).message}`, 503);
    }
    const sha = createHash('sha256').update(body).digest('hex');
    if (sha !== f.sha256) {
      await this.prisma.tx((tx) => this.audit.record(tx, { actorId: user.id, action: 'DOCUMENT_INTEGRITY_FAILED', entityType: f.entityType.toLowerCase(), entityId: f.entityId, companyId: f.companyId, data: { documentId: f.id, expected: f.sha256, found: sha } }));
      throw new DomainError('DOCUMENT_TAMPERED', `${f.fileName} does not match the file that was attached (hash check failed)`, 409);
    }
    return { body, fileName: f.fileName, contentType: f.contentType };
  }

  async remove(user: AuthUser, id: string, reason: string) {
    if (!reason?.trim()) throw new DomainError('REASON_REQUIRED', 'Say why the document is being removed');
    const f = await this.prisma.docFile.findUnique({ where: { id } });
    if (!f) throw NotFound('Document', id);
    const o = await this.owner(user, f.entityType as DocumentEntityType, f.entityId);
    assertScope(user, o.read, o.companyId, o.facilityId);
    if (f.removedAt) throw new DomainError('INVALID_STATUS', 'This document was already removed', 409);
    if (!o.canRemove(f.uploadedBy)) throw Forbidden(`Documents on ${o.label} can no longer be removed by you`);
    return this.prisma.tx(async (tx) => {
      const out = await tx.docFile.update({ where: { id }, data: { removedAt: new Date(), removedBy: user.id, removeReason: reason.trim() } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCUMENT_REMOVED', entityType: f.entityType.toLowerCase(), entityId: f.entityId, companyId: f.companyId, data: { documentId: f.id, fileName: f.fileName, reason: reason.trim() } });
      return { id: out.id, removedAt: out.removedAt };
    });
  }

  /** Who may read, add and remove documents on an entity, by what the entity is and where it stands. */
  private async owner(user: AuthUser, entityType: DocumentEntityType, entityId: string): Promise<Owner> {
    const can = (p: Permission, companyId: string, facilityId: string | null = null) => hasScopedPermission(user, p, companyId, facilityId ?? undefined);
    switch (entityType) {
      case 'JOURNAL': {
        const j = await this.prisma.journal.findUnique({ where: { id: entityId }, select: { companyId: true, facilityId: true, status: true, journalNo: true, createdBy: true } });
        if (!j) throw NotFound('Journal', entityId);
        const editable = j.status === 'DRAFT' || j.status === 'VALIDATED';
        return {
          companyId: j.companyId, facilityId: j.facilityId, label: `journal ${j.journalNo ?? entityId.slice(0, 8)}`, read: Permission.LEDGER_READ,
          canAdd: can(Permission.JOURNAL_CREATE, j.companyId, j.facilityId) || can(Permission.JOURNAL_APPROVE, j.companyId, j.facilityId),
          why: 'Attaching documents needs journal:create or journal:approve',
          // Once approved, the support the checker saw stays attached.
          canRemove: (by) => editable && by === user.id,
        };
      }
      case 'RECONCILIATION': {
        const r = await this.prisma.glReconciliation.findUnique({ where: { id: entityId }, include: { register: { select: { preparerId: true, reviewerId: true } } } });
        if (!r) throw NotFound('Reconciliation', entityId);
        const named = user.id === r.register.preparerId || user.id === r.register.reviewerId;
        return {
          companyId: r.companyId, facilityId: null, label: 'this reconciliation', read: Permission.LEDGER_READ,
          canAdd: named && r.status !== 'REVIEWED', why: r.status === 'REVIEWED' ? 'The reconciliation is reviewed; reopen it to add support' : 'Only the named preparer or reviewer can attach support',
          canRemove: (by) => r.status === 'DRAFT' && by === user.id,
        };
      }
      case 'COMPLIANCE_ITEM': {
        const i = await this.prisma.cmpDueItem.findUnique({ where: { id: entityId }, include: { obligation: { select: { name: true } } } });
        if (!i) throw NotFound('Due item', entityId);
        return {
          companyId: i.companyId, facilityId: null, label: `${i.obligation.name} ${i.periodLabel}`, read: Permission.COMPLIANCE_READ,
          canAdd: can(Permission.COMPLIANCE_MANAGE, i.companyId), why: 'Recording submissions needs compliance:manage',
          canRemove: (by) => !i.submittedOn && by === user.id,
        };
      }
      case 'LICENCE': {
        const l = await this.prisma.cmpLicence.findUnique({ where: { id: entityId } });
        if (!l) throw NotFound('Licence', entityId);
        return {
          companyId: l.companyId, facilityId: l.facilityId, label: l.name, read: Permission.COMPLIANCE_READ,
          canAdd: can(Permission.COMPLIANCE_MANAGE, l.companyId), why: 'Maintaining licences needs compliance:manage',
          canRemove: () => can(Permission.COMPLIANCE_ADMIN, l.companyId),
        };
      }
      default:
        throw new DomainError('VALIDATION', `Documents cannot be attached to ${entityType}`, 422);
    }
  }

  private async names(ids: (string | null)[]) {
    const list = [...new Set(ids.filter((x): x is string => !!x))];
    return new Map((await this.prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
  }
}
