import type { LucideIcon } from 'lucide-react';
import { Card } from './card';

/** Stat tile for money values: the value wraps instead of truncating, the hint sits under the label. */
export function Stat({ icon: Icon, label, value, hint, tone }: { icon: LucideIcon; label: string; value: string; hint?: string; tone: string }) {
  return (
    <Card className="flex items-center gap-4 p-6">
      <div className="grid h-11 w-11 shrink-0 place-items-center rounded-full" style={{ background: `${tone}1A`, color: tone }}>
        <Icon size={22} />
      </div>
      <div className="min-w-0">
        <p className="text-sm font-medium text-dark-5 dark:text-dark-6">{label}</p>
        <p className="mt-0.5 break-words text-lg font-bold tracking-tight 2xl:text-xl text-dark dark:text-white">{value}</p>
        {hint && <p className="mt-0.5 text-xs text-dark-5 dark:text-dark-6">{hint}</p>}
      </div>
    </Card>
  );
}
