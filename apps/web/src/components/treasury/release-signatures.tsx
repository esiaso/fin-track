'use client';

import { useQuery } from '@tanstack/react-query';
import { api, ReleaseStatus } from '@/lib/api';
import { formatAmount, formatDate } from '@/lib/utils';

/** Who has signed a payment run's release, and whether a second signatory is still needed (bank signatory matrix). */
export function ReleaseSignatures({ docType, docId, status, currency }: { docType: 'AP_PAYMENT_RUN' | 'PAYROLL_PAY_RUN'; docId: string; status: string; currency: string }) {
  const q = useQuery({ queryKey: ['release-status', docType, docId, status], queryFn: () => api<ReleaseStatus>(`/treasury/release-status?docType=${docType}&docId=${docId}`) });
  const r = q.data;
  if (!r) return null;
  return (
    <div className="rounded-lg border border-stroke p-3 text-xs dark:border-stroke-dark" data-testid="release-signatures">
      <p className="font-medium text-dark dark:text-white">
        {r.needed === 2 ? 'Two signatories needed' : 'One signatory needed'}
      </p>
      <p className="mt-0.5 text-dark-5">
        {formatAmount(r.amountBase)} in base currency; two are needed above {formatAmount(r.threshold)} (treasury rules).
        {currency !== 'KES' ? ` Run currency ${currency}.` : ''}
      </p>
      {r.signatures.length > 0 && (
        <ul className="mt-2 space-y-0.5">
          {r.signatures.map((s, i) => <li key={s.userId}>{i + 1}. {s.name ?? s.userId} <span className="text-dark-5">{formatDate(s.at)}</span></li>)}
        </ul>
      )}
      {r.awaitingSecond && <p className="mt-2 font-medium text-amber">Waiting for a second signatory to release it.</p>}
    </div>
  );
}
