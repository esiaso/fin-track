import { AccessAction, SubjectType } from '@fintrack/shared';
import { Tx } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';

export interface AccessEntry {
  companyId: string | null;
  action: AccessAction;
  subjectType: SubjectType;
  /** The pseudonymous reference or doctor code; null when a read covers many people (e.g. a payroll batch). */
  subjectRef?: string | null;
  resource: string;
  recordCount?: number;
  purpose?: string;
}

/**
 * Records that personal data was viewed, exported or decrypted. Pass the business transaction when there is one,
 * so a decryption and its log entry commit together. A failed write fails the request: no unlogged access.
 * The database sets the time and refuses updates (trigger ft_access_log_guard).
 */
export async function logAccess(db: Pick<Tx, 'accessLog'>, user: Pick<AuthUser, 'id'>, e: AccessEntry): Promise<void> {
  await db.accessLog.create({
    data: {
      actorId: user.id,
      companyId: e.companyId,
      action: e.action,
      subjectType: e.subjectType,
      subjectRef: e.subjectRef ?? null,
      resource: e.resource,
      recordCount: e.recordCount ?? 1,
      purpose: e.purpose ?? null,
    },
  });
}

/** Report sections that list identifiable people (doctors by name). Aggregated sections are not personal data. */
export const PERSONAL_SECTIONS: Record<string, 'DOCTOR'> = { DOCTOR_FUND: 'DOCTOR' };
