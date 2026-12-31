import * as React from 'react';
import { cn } from '@/lib/utils';

export interface FloatingInputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  id: string;
  label: string;
  error?: string;
  hint?: string;
}

/** Outlined field whose label sits inside while empty and moves onto the border when focused or filled. */
export const FloatingInput = React.forwardRef<HTMLInputElement, FloatingInputProps>(({ id, label, error, hint, className, ...props }, ref) => (
  <div>
    <div className="relative">
      <input
        ref={ref}
        id={id}
        placeholder=" "
        aria-invalid={!!error || undefined}
        aria-describedby={error || hint ? `${id}-note` : undefined}
        className={cn(
          'peer h-10 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 text-base text-dark outline-none transition hover:border-dark-6 focus:border-primary focus:ring-4 focus:ring-primary/[0.18] dark:border-[#2C3A52] dark:bg-surface-dark dark:text-white dark:focus:border-primary-light sm:text-[15px]',
          error && 'border-red focus:border-red focus:ring-red/20 dark:border-red',
          className,
        )}
        {...props}
      />
      <label
        htmlFor={id}
        className="pointer-events-none absolute left-2.5 top-0 -translate-y-1/2 rounded bg-white px-1 text-xs text-dark-4 transition-all peer-placeholder-shown:top-1/2 peer-placeholder-shown:text-[15px] peer-focus:top-0 peer-focus:text-xs peer-focus:text-primary dark:bg-surface-dark dark:text-dark-6 dark:peer-focus:text-primary-light"
      >
        {label}
      </label>
    </div>
    {(error || hint) && <p id={`${id}-note`} className={cn('mt-1.5 text-xs', error ? 'text-red' : 'text-dark-5 dark:text-dark-6')}>{error ?? hint}</p>}
  </div>
));
FloatingInput.displayName = 'FloatingInput';
