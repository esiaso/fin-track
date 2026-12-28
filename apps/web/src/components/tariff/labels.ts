import { PRICE_CHECK_LABEL, REVIEW_FREQUENCY_LABEL, SERVICE_CATEGORY_LABEL } from '@fintrack/shared';

export { PRICE_CHECK_LABEL, REVIEW_FREQUENCY_LABEL, SERVICE_CATEGORY_LABEL };
export const CHANGE_STATUS_LABEL: Record<string, string> = { DRAFT: 'Draft', SUBMITTED: 'With the committee', APPROVED: 'Approved', REJECTED: 'Rejected', WITHDRAWN: 'Withdrawn' };
export const CLINITRACK_ANSWER_LABEL: Record<string, string> = { PENDING: 'Waiting for CliniTrack', REFUSED: 'Refused by CliniTrack' };
export const REVIEW_STATE_LABEL: Record<string, string> = { UPCOMING: 'Upcoming', DUE: 'Due within 30 days', OVERDUE: 'Overdue', DONE_ON_TIME: 'Done on time', DONE_LATE: 'Done late' };
export const EXCEPTION_STATUS_LABEL: Record<string, string> = { OPEN: 'Open', CORRECTED: 'Corrected', ACCEPTED: 'Accepted' };
export const SOURCE_LABEL: Record<string, string> = { CLINITRACK: 'CliniTrack', IMPORT: 'Import', MANUAL: 'Entered here' };
export const COST_KIND_LABEL: Record<string, string> = { ITEM: 'Item', STAFF: 'Staff time (minutes)', OTHER: 'Other' };
