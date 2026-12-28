import * as React from 'react';
import { cn } from '@/lib/utils';

export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('card', className)} {...props} />;
}

/** The title also names the card in the page menu on the right (layout/page-menu.tsx); menuTitle gives it another name there. */
export function CardHeader({ title, menuTitle, subtitle, action, className }: { title: string; menuTitle?: string; subtitle?: string; action?: React.ReactNode; className?: string }) {
  return (
    <div data-section={menuTitle ?? title} className={cn('flex flex-wrap items-center justify-between gap-3 px-6 pt-6 sm:px-7', className)}>
      <div>
        <h2 className="text-lg font-bold text-dark dark:text-white">{title}</h2>
        {subtitle && <p className="mt-0.5 text-sm text-dark-5 dark:text-dark-6">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

export function CardBody({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('p-6', className)} {...props} />;
}
