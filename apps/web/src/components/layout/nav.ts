import {
  LayoutDashboard, BookOpenText, FileWarning, Wallet, Clock3, FilePlus2, Scale, CalendarClock, Inbox, ShieldCheck, Settings,
  Receipt, Truck, Users, Banknote, Send, CalendarCheck2, HandCoins, ClipboardCheck, PhoneCall, FileX2, Building2, Stethoscope, PiggyBank, Landmark, Target, ShieldAlert, FileSignature, Calculator, Network, ClipboardList, Split, FileSpreadsheet, ArrowLeftRight, BadgeCheck, Repeat, Undo2, Building, type LucideIcon,
} from 'lucide-react';

export interface NavItem { title: string; href: string; icon: LucideIcon; soon?: boolean }
export interface NavGroup { label: string; items: NavItem[] }

export const NAV: NavGroup[] = [
  {
    label: 'Main menu',
    items: [{ title: 'Dashboard', href: '/', icon: LayoutDashboard }],
  },
  {
    label: 'General ledger',
    items: [
      { title: 'Journals', href: '/journals', icon: BookOpenText },
      { title: 'New journal', href: '/journals/new', icon: FilePlus2 },
      { title: 'Trial balance', href: '/trial-balance', icon: Scale },
      { title: 'Periods', href: '/periods', icon: CalendarClock },
    ],
  },
  {
    label: 'Accounts payable',
    items: [
      { title: 'Supplier invoices', href: '/ap/invoices', icon: Truck },
      { title: 'Match exceptions', href: '/ap/exceptions', icon: FileWarning },
      { title: 'Payment runs', href: '/ap/payment-runs', icon: Wallet },
      { title: 'Supplier ageing', href: '/ap/ageing', icon: Clock3 },
    ],
  },
  {
    label: 'Receivables & claims',
    items: [
      { title: 'Receivables overview', href: '/ar', icon: Building2 },
      { title: 'Debtor invoices', href: '/ar/invoices', icon: Receipt },
      { title: 'Claims', href: '/ar/claims', icon: ClipboardCheck },
      { title: 'Remittances', href: '/ar/remittances', icon: HandCoins },
      { title: 'Collections', href: '/ar/collections', icon: PhoneCall },
      { title: 'Write-offs & provisions', href: '/ar/write-offs', icon: FileX2 },
    ],
  },
  {
    label: 'Payroll liabilities',
    items: [
      { title: 'Payroll overview', href: '/payroll', icon: Users },
      { title: 'Payroll batches', href: '/payroll/batches', icon: CalendarCheck2 },
      { title: 'Salary pay runs', href: '/payroll/pay-runs', icon: Banknote },
      { title: 'Statutory remittances', href: '/payroll/remittances', icon: Send },
    ],
  },
  {
    label: "Doctors' fees",
    items: [
      { title: "Doctors' fees overview", href: '/doctors', icon: Stethoscope },
      { title: 'Doctors & contracts', href: '/doctors/register', icon: FileSignature },
      { title: 'Advances & exposure', href: '/doctors/advances', icon: ShieldAlert },
      { title: 'Settlement runs', href: '/doctors/settlements', icon: Banknote },
    ],
  },
  {
    label: 'Budgets & vote heads',
    items: [
      { title: 'Budget vs actual', href: '/budgets', icon: PiggyBank },
      { title: 'Appropriations', href: '/budgets/appropriations', icon: Calculator },
      { title: 'Vote heads & mapping', href: '/budgets/vote-heads', icon: Network },
      { title: 'Commitments', href: '/budgets/commitments', icon: ClipboardList },
      { title: 'Receipt allocations', href: '/budgets/allocations', icon: Split },
    ],
  },
  {
    label: 'Cash & bank',
    items: [
      { title: 'Cash position', href: '/cash', icon: Landmark },
      { title: 'Bank statements', href: '/cash/statements', icon: FileSpreadsheet },
      { title: 'Reconcile', href: '/cash/reconcile', icon: ArrowLeftRight },
      { title: 'Reconciliations', href: '/cash/reconciliations', icon: BadgeCheck },
      { title: 'Bank entries & transfers', href: '/cash/entries', icon: Repeat },
      { title: 'Refunds', href: '/cash/refunds', icon: Undo2 },
      { title: 'Bank accounts & rules', href: '/cash/accounts', icon: Building },
    ],
  },
  {
    label: 'Sub-ledgers',
    items: [
      { title: 'KPI scorecards', href: '#', icon: Target, soon: true },
    ],
  },
  {
    label: 'Control',
    items: [
      { title: 'Integration inbox', href: '/integration', icon: Inbox },
      { title: 'Audit trail', href: '/audit', icon: ShieldCheck },
      { title: 'Settings', href: '/settings', icon: Settings },
    ],
  },
];
