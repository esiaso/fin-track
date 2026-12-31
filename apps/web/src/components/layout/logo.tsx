// FinTrack mark and wordmark, from the SynergyOne Application Suite brand sheet (served locally from /public/brand).
export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="flex items-center gap-2.5">
      <img src="/brand/fintrack-icon.png" alt="FinTrack" width={40} height={37} className="h-[37px] w-10 shrink-0 object-contain" />
      {!compact && <Wordmark />}
    </span>
  );
}

export function Wordmark({ size = 'md' }: { size?: 'md' | 'lg' }) {
  return (
    <span className="leading-tight">
      <span className={`block font-display font-bold tracking-tight ${size === 'lg' ? 'text-3xl' : 'text-xl'}`}>
        <span className="text-navy dark:text-white">Fin</span><span className="text-primary">Track</span>
      </span>
      <span className={`block font-medium text-dark-5 dark:text-dark-6 ${size === 'lg' ? 'text-sm' : 'text-[11px] uppercase tracking-wider'}`}>
        {size === 'lg' ? 'Financial Management & Transactions System' : 'SynergyOne suite'}
      </span>
    </span>
  );
}

export function SynergyOneWordmark({ invert = false }: { invert?: boolean }) {
  return (
    <span className="font-display font-bold tracking-tight">
      <span className={invert ? 'text-white' : 'text-navy dark:text-white'}>Synergy</span><span className={invert ? 'text-[#5FB0FF]' : 'text-suite dark:text-[#7DB8F2]'}>One</span>
    </span>
  );
}
