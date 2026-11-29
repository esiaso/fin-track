import { cn } from '@/lib/utils';

const tones: Record<string, string> = {
  POSTED: 'bg-green-soft text-green',
  PROCESSED: 'bg-green-soft text-green',
  OPEN: 'bg-green-soft text-green',
  SETTLED: 'bg-green-soft text-green',
  MATCHED: 'bg-green-soft text-green',
  PAID: 'bg-green-soft text-green',
  COMPLETED: 'bg-green-soft text-green',
  PARTIALLY_SETTLED: 'bg-blue-soft text-blue',
  OVERRIDDEN: 'bg-blue-soft text-blue',
  EXECUTING: 'bg-blue-soft text-blue',
  PENDING: 'bg-primary-soft text-primary',
  EXCEPTION: 'bg-amber-soft text-amber',
  ON_HOLD: 'bg-amber-soft text-amber',
  DISPUTED: 'bg-red-soft text-red',
  CANCELLED: 'bg-gray-2 text-dark-4 dark:bg-white/5 dark:text-dark-6',
  APPROVED: 'bg-blue-soft text-blue',
  VALIDATED: 'bg-primary-soft text-primary',
  RECEIVED: 'bg-primary-soft text-primary',
  DRAFT: 'bg-gray-2 text-dark-4 dark:bg-white/5 dark:text-dark-6',
  SOFT_CLOSED: 'bg-amber-soft text-amber',
  FAILED: 'bg-amber-soft text-amber',
  IGNORED_DUPLICATE: 'bg-gray-2 text-dark-4 dark:bg-white/5 dark:text-dark-6',
  REVERSED: 'bg-red-soft text-red',
  LOCKED: 'bg-red-soft text-red',
  DEAD_LETTER: 'bg-red-soft text-red',
  // receivables & claims
  SUBMITTED: 'bg-primary-soft text-primary',
  ACKNOWLEDGED: 'bg-primary-soft text-primary',
  RESUBMITTED: 'bg-primary-soft text-primary',
  QUERIED: 'bg-amber-soft text-amber',
  PARTIALLY_APPROVED: 'bg-blue-soft text-blue',
  REJECTED: 'bg-red-soft text-red',
  CLOSED: 'bg-gray-2 text-dark-4 dark:bg-white/5 dark:text-dark-6',
  UNSETTLED: 'bg-gray-2 text-dark-4 dark:bg-white/5 dark:text-dark-6',
  UNALLOCATED: 'bg-amber-soft text-amber',
  PARTIALLY_ALLOCATED: 'bg-blue-soft text-blue',
  ALLOCATED: 'bg-green-soft text-green',
  REQUESTED: 'bg-primary-soft text-primary',
  KEPT: 'bg-green-soft text-green',
  BROKEN: 'bg-red-soft text-red',
  RESOLVED: 'bg-green-soft text-green',
  // payroll
  SUPERSEDED: 'bg-gray-2 text-dark-4 dark:bg-white/5 dark:text-dark-6',
  UNPAID: 'bg-amber-soft text-amber',
  PARTIALLY_PAID: 'bg-blue-soft text-blue',
  NOT_PAYABLE: 'bg-gray-2 text-dark-4 dark:bg-white/5 dark:text-dark-6',
  REGULAR: 'bg-primary-soft text-primary',
  SUPPLEMENTARY: 'bg-blue-soft text-blue',
  ADJUSTMENT: 'bg-amber-soft text-amber',
  STATUTORY: 'bg-primary-soft text-primary',
  THIRD_PARTY: 'bg-blue-soft text-blue',
  // doctors' fees
  UNCONTRACTED: 'bg-amber-soft text-amber',
  TERMINATED: 'bg-gray-2 text-dark-4 dark:bg-white/5 dark:text-dark-6',
  ADVANCE: 'bg-primary-soft text-primary',
  GUARANTEE: 'bg-blue-soft text-blue',
  ACCRUAL: 'bg-green-soft text-green',
  RECOVERY: 'bg-amber-soft text-amber',
  TOP_UP: 'bg-blue-soft text-blue',
  DISBURSEMENT: 'bg-primary-soft text-primary',
  OVERPAID: 'bg-red-soft text-red',
};

export function StatusBadge({ status, label, className }: { status: string; label?: string; className?: string }) {
  return (
    <span className={cn('inline-flex rounded-full px-3 py-1 text-xs font-medium', tones[status] ?? 'bg-gray-2 text-dark-4', className)}>
      {label ?? status.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}
    </span>
  );
}
