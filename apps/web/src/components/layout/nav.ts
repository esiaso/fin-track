import {
  LayoutDashboard, BookOpenText, FileWarning, Wallet, Clock3, FilePlus2, Scale, CalendarClock, Inbox, ShieldCheck, Settings,
  Receipt, Truck, Users, Banknote, Send, CalendarCheck2, HandCoins, ClipboardCheck, PhoneCall, FileX2, Building2, Stethoscope, PiggyBank, Landmark, Target, ShieldAlert, FileSignature, Calculator, Network, ClipboardList, Split, FileSpreadsheet, ArrowLeftRight, BadgeCheck, Repeat, Undo2, Building, TrendingUp, SlidersHorizontal, Gavel, Briefcase, FileBarChart, Filter, AlarmClock, Lock, Eye, UserSearch, Coins, RefreshCcw, type LucideIcon,
  UserCog, UserCheck, ListChecks, PackageCheck, FileText, LayoutList, HardDrive, TrendingDown, Scale3d, Tags,
  FileUp, Gauge, Flag, CreditCard, Mail, PenLine, CalendarRange, Sliders,
  Vault, Crosshair, ListOrdered, Handshake, WalletCards, Store,
  ScrollText, BookCheck, Waves, CalendarDays, FileBadge, ListTodo, Tag, PlugZap, Smartphone, BrainCircuit, SearchCheck, History,
} from 'lucide-react';

import { Permission, permissionsFor } from '@fintrack/shared';

const P = Permission;

/**
 * Sidebar menu, grouped by module. Each group is a collapsible section.
 *
 * Who sees what: an item is shown when the user holds ANY of the permissions in its `perm` (one permission or a list),
 * falling back to its group's `perm`. An item with neither is shown to every signed-in user. Groups left with no
 * visible items are hidden. Mirror the permission the page's main API read needs, so the menu never offers a page
 * that would only answer "not permitted".
 *
 * To add a menu entry, add one line with its title, href and icon to the right group's `items`. It inherits the
 * group's permission; add `perm: P.SOMETHING` only when the page needs a different one.
 * Keep each item on one line: e2e/pages.spec.ts reads this file to visit every page.
 */
export type NavPerm = Permission | readonly Permission[];
export interface NavItem { title: string; href: string; icon: LucideIcon; perm?: NavPerm; soon?: boolean }
export interface NavGroup {
  /** Stable key, used to remember whether the section is open. */
  id: string;
  label: string;
  icon: LucideIcon;
  /** Default permission for the group's items. */
  perm?: NavPerm;
  /** Always open, with no section header (the dashboard). */
  pinned?: boolean;
  items: NavItem[];
}

export const NAV: NavGroup[] = [
  {
    id: 'main',
    label: 'Main menu',
    icon: LayoutDashboard,
    pinned: true,
    items: [{ title: 'Dashboard', href: '/', icon: LayoutDashboard }],
  },
  {
    id: 'ledger',
    label: 'General ledger',
    icon: BookOpenText,
    perm: P.LEDGER_READ,
    items: [
      { title: 'Journals', href: '/journals', icon: BookOpenText },
      { title: 'New journal', href: '/journals/new', icon: FilePlus2, perm: P.JOURNAL_CREATE },
      { title: 'Trial balance', href: '/trial-balance', icon: Scale, perm: P.REPORT_READ },
      { title: 'Periods', href: '/periods', icon: CalendarClock },
      { title: 'Revenue accounts', href: '/revenue-accounts', icon: Split },
      { title: 'Exchange rates', href: '/fx/rates', icon: Coins },
      { title: 'FX revaluation', href: '/fx/revaluation', icon: RefreshCcw },
    ],
  },
  {
    id: 'close',
    label: 'Month-end close',
    icon: ListChecks,
    perm: P.LEDGER_READ,
    items: [
      { title: 'Close checklist', href: '/close', icon: ListChecks },
      { title: 'Received not invoiced', href: '/close/accruals', icon: PackageCheck },
      { title: 'Account reconciliations', href: '/close/reconciliations', icon: BookCheck },
      { title: 'Reconciliation register', href: '/close/reconciliations/register', icon: ScrollText },
      { title: 'Income statement', href: '/reports/income-statement', icon: FileText, perm: P.REPORT_READ },
      { title: 'Balance sheet', href: '/reports/balance-sheet', icon: LayoutList, perm: P.REPORT_READ },
      { title: 'Cash flow statement', href: '/reports/cash-flow', icon: Waves, perm: P.REPORT_READ },
    ],
  },
  {
    id: 'compliance',
    label: 'Compliance',
    icon: CalendarDays,
    perm: P.COMPLIANCE_READ,
    items: [
      { title: 'Compliance calendar', href: '/compliance', icon: CalendarDays },
      { title: 'Returns and reports', href: '/compliance/obligations', icon: ListTodo },
      { title: 'Licences and renewals', href: '/compliance/licences', icon: FileBadge },
    ],
  },
  {
    id: 'tariff',
    label: 'Tariff',
    icon: Tag,
    perm: P.TARIFF_READ,
    items: [
      { title: 'Chargemaster', href: '/tariff', icon: Tag },
      { title: 'Price changes', href: '/tariff/changes', icon: Gavel },
      { title: 'Costs for pricing', href: '/tariff/costs', icon: Calculator },
      { title: 'Tariff reviews', href: '/tariff/reviews', icon: CalendarCheck2 },
      { title: 'Billed price exceptions', href: '/tariff/exceptions', icon: FileWarning },
    ],
  },
  {
    id: 'assets',
    label: 'Fixed assets',
    icon: HardDrive,
    perm: P.ASSET_READ,
    items: [
      { title: 'Asset register', href: '/assets', icon: HardDrive },
      { title: 'Depreciation', href: '/assets/depreciation', icon: TrendingDown },
      { title: 'Register vs ledger', href: '/assets/reconciliation', icon: Scale3d },
      { title: 'Asset categories', href: '/assets/categories', icon: Tags },
    ],
  },
  {
    id: 'ap',
    label: 'Accounts payable',
    icon: Truck,
    perm: P.AP_READ,
    items: [
      { title: 'Supplier invoices', href: '/ap/invoices', icon: Truck },
      { title: 'Match exceptions', href: '/ap/exceptions', icon: FileWarning },
      { title: 'Payment runs', href: '/ap/payment-runs', icon: Wallet },
      { title: 'Prepayments', href: '/ap/prepayments', icon: HandCoins },
      { title: 'Retention', href: '/ap/retention', icon: Lock },
      { title: 'Purchase returns', href: '/ap/returns', icon: Undo2 },
      { title: 'Supplier ageing', href: '/ap/ageing', icon: Clock3 },
    ],
  },
  {
    id: 'ar',
    label: 'Receivables & claims',
    icon: Building2,
    perm: P.AR_READ,
    items: [
      { title: 'Receivables overview', href: '/ar', icon: Building2 },
      { title: 'Debtor invoices', href: '/ar/invoices', icon: Receipt },
      { title: 'Claims', href: '/ar/claims', icon: ClipboardCheck },
      { title: 'Claims time bar', href: '/ar/time-bar', icon: AlarmClock },
      { title: 'Unbilled services', href: '/ar/unbilled', icon: ListTodo },
      { title: 'Remittances', href: '/ar/remittances', icon: HandCoins },
      { title: 'Payer file uploads', href: '/ar/uploads', icon: FileUp },
      { title: 'Collections', href: '/ar/collections', icon: PhoneCall },
      { title: 'Write-offs & provisions', href: '/ar/write-offs', icon: FileX2 },
    ],
  },
  {
    id: 'credit',
    label: 'Credit control',
    icon: CreditCard,
    perm: P.AR_READ,
    items: [
      { title: 'Credit accounts', href: '/credit', icon: CreditCard },
      { title: 'Letters', href: '/credit/letters', icon: Mail },
      { title: 'Payment plans', href: '/credit/plans', icon: CalendarRange },
      { title: 'Letter wording', href: '/credit/templates', icon: PenLine },
      { title: 'Credit rules', href: '/credit/settings', icon: Sliders },
    ],
  },
  {
    id: 'payroll',
    label: 'Payroll liabilities',
    icon: Users,
    perm: P.PAYROLL_READ,
    items: [
      { title: 'Payroll overview', href: '/payroll', icon: Users },
      { title: 'Payroll batches', href: '/payroll/batches', icon: CalendarCheck2 },
      { title: 'Salary pay runs', href: '/payroll/pay-runs', icon: Banknote },
      { title: 'Statutory remittances', href: '/payroll/remittances', icon: Send },
    ],
  },
  {
    id: 'doctors',
    label: "Doctors' fees",
    icon: Stethoscope,
    perm: P.DOCTORS_READ,
    items: [
      { title: "Doctors' fees overview", href: '/doctors', icon: Stethoscope },
      { title: 'Doctors & contracts', href: '/doctors/register', icon: FileSignature },
      { title: 'Advances & exposure', href: '/doctors/advances', icon: ShieldAlert },
      { title: 'Settlement runs', href: '/doctors/settlements', icon: Banknote },
    ],
  },
  {
    id: 'budgets',
    label: 'Budgets & vote heads',
    icon: PiggyBank,
    perm: P.BUDGET_READ,
    items: [
      { title: 'Budget vs actual', href: '/budgets', icon: PiggyBank },
      { title: 'Appropriations', href: '/budgets/appropriations', icon: Calculator },
      { title: 'Vote heads & mapping', href: '/budgets/vote-heads', icon: Network },
      { title: 'Commitments', href: '/budgets/commitments', icon: ClipboardList },
      { title: 'Receipt allocations', href: '/budgets/allocations', icon: Split },
    ],
  },
  {
    id: 'cash',
    label: 'Cash & bank',
    icon: Landmark,
    perm: P.CASH_READ,
    items: [
      { title: 'Cash position', href: '/cash', icon: Landmark },
      { title: 'Cash forecast', href: '/cash/forecast', icon: TrendingUp },
      { title: 'Bank statements', href: '/cash/statements', icon: FileSpreadsheet },
      { title: 'Reconcile', href: '/cash/reconcile', icon: ArrowLeftRight },
      { title: 'Reconciliations', href: '/cash/reconciliations', icon: BadgeCheck },
      { title: 'Bank entries & transfers', href: '/cash/entries', icon: Repeat },
      { title: 'Refunds', href: '/cash/refunds', icon: Undo2, perm: P.AR_READ },
      { title: 'Bank accounts & rules', href: '/cash/accounts', icon: Building },
      { title: 'Bank connections', href: '/cash/bank-connections', icon: PlugZap },
      { title: 'M-PESA paybill', href: '/cash/mpesa-collections', icon: Smartphone },
    ],
  },
  {
    id: 'treasury',
    label: 'Treasury',
    icon: Vault,
    perm: P.CASH_READ,
    items: [
      { title: 'Liquidity', href: '/treasury', icon: Vault },
      { title: 'Forecast accuracy', href: '/treasury/accuracy', icon: Crosshair },
      { title: 'Payment planning', href: '/treasury/payments', icon: ListOrdered },
      { title: 'Payables meeting', href: '/treasury/payables-meeting', icon: Handshake, perm: P.AP_READ },
      { title: 'Petty cash', href: '/treasury/petty-cash', icon: WalletCards },
      { title: 'Cashiers and tills', href: '/treasury/cashiers', icon: Store },
      { title: 'Treasury rules', href: '/treasury/rules', icon: Sliders, perm: [P.CASH_READ, P.AR_READ] },
    ],
  },
  {
    id: 'kpis',
    label: 'Performance',
    icon: Target,
    perm: P.KPI_READ,
    items: [
      { title: 'KPI scorecards', href: '/kpis', icon: Target },
      { title: 'Targets & weights', href: '/kpis/targets', icon: SlidersHorizontal },
      { title: 'Appeals', href: '/kpis/appeals', icon: Gavel },
      { title: 'Officer portfolios', href: '/kpis/portfolios', icon: Briefcase },
      { title: 'Finance operations KPIs', href: '/fop', icon: Gauge, perm: P.FOP_READ },
      { title: 'KPI owners & targets', href: '/fop/targets', icon: Flag, perm: P.FOP_READ },
    ],
  },
  {
    id: 'intelligence',
    label: 'Finance intelligence',
    icon: BrainCircuit,
    perm: P.INTELLIGENCE_READ,
    items: [
      { title: 'Intelligence dashboard', href: '/intelligence', icon: BrainCircuit },
      { title: 'Findings', href: '/intelligence/findings', icon: SearchCheck },
      { title: 'Analyses & officers', href: '/intelligence/runs', icon: History },
    ],
  },
  {
    id: 'reporting',
    label: 'Reporting',
    icon: FileBarChart,
    perm: P.REPORT_READ,
    items: [
      { title: 'Reports & packs', href: '/reports', icon: FileBarChart },
      { title: 'Claim-to-cash', href: '/reports/claim-to-cash', icon: Filter, perm: P.AR_READ },
      { title: 'Scheduled packs', href: '/reports/schedules', icon: AlarmClock },
    ],
  },
  {
    id: 'privacy',
    label: 'Data protection',
    icon: Lock,
    perm: P.PRIVACY_READ,
    items: [
      { title: 'Retention & holds', href: '/privacy', icon: Lock },
      { title: 'Access log', href: '/privacy/access-log', icon: Eye },
      { title: 'Data requests', href: '/privacy/requests', icon: UserSearch },
    ],
  },
  {
    id: 'control',
    label: 'Control',
    icon: ShieldCheck,
    items: [
      { title: 'Integration inbox', href: '/integration', icon: Inbox, perm: P.INTEGRATION_ADMIN },
      { title: 'Audit trail', href: '/audit', icon: ShieldCheck, perm: P.AUDIT_READ },
      { title: 'Users & access', href: '/access/users', icon: UserCog, perm: P.USER_READ },
      { title: 'Access approvals', href: '/access/requests', icon: UserCheck, perm: P.USER_READ },
      { title: 'Settings', href: '/settings', icon: Settings },
    ],
  },
];

const allows = (held: ReadonlySet<Permission>, perm: NavPerm | undefined) =>
  perm === undefined || (typeof perm === 'string' ? held.has(perm) : perm.some((p) => held.has(p)));

/** The menu a user with these permissions may see: items they are not allowed are dropped, then empty groups. */
export function navFor(held: ReadonlySet<Permission>, nav: NavGroup[] = NAV): NavGroup[] {
  return nav
    .map((g) => ({ ...g, items: g.items.filter((i) => allows(held, i.perm ?? g.perm)) }))
    .filter((g) => g.items.length > 0);
}

/**
 * Permissions that apply in the selected company: role grants for that company plus group-wide grants (no company).
 * Before a company is chosen, every grant counts.
 */
export function permissionsInCompany(roles: { role: string; companyId?: string | null }[], companyId: string | null): Set<Permission> {
  return permissionsFor(roles.filter((r) => !companyId || !r.companyId || r.companyId === companyId).map((r) => r.role));
}
