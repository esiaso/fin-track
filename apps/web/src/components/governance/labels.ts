import { DueState, ReconState } from '@/lib/api';

export const RECON_LABEL: Record<ReconState, string> = {
  NOT_IN_REGISTER: 'Not in register', NOT_DUE: 'Not due', NOT_STARTED: 'Not started', DRAFT: 'Draft', PREPARED: 'Awaiting review', REVIEWED: 'Reviewed', STALE: 'Ledger moved',
};
export const DUE_LABEL: Record<DueState, string> = {
  UPCOMING: 'Upcoming', DUE_SOON: 'Due soon', OVERDUE: 'Overdue', SUBMITTED_ON_TIME: 'Submitted on time', SUBMITTED_LATE: 'Submitted late', NOT_APPLICABLE: 'Not applicable',
};
export const LICENCE_LABEL = { VALID: 'Valid', RENEWAL_DUE: 'Renewal due', EXPIRED: 'Expired' } as const;
