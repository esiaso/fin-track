import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/prisma/prisma.service';
import { seedReference, Reference } from '../prisma/fixtures';
import { signBody } from '../src/integration/signature';
import { AuthUser } from '../src/auth/auth.types';
import { d as dd, payrollCanonical, permissionsFor } from '@fintrack/shared';

export interface TestCtx {
  app: INestApplication;
  prisma: PrismaService;
  ref: Reference;
  token(user: { id: string; roles: unknown[] }): string;
  authUser(user: { id: string; roles: { role: string; companyId?: string | null; facilityId?: string | null }[] }): AuthUser;
}

export async function createTestApp(configure: Parameters<typeof configureApp>[1] = {}): Promise<TestCtx> {
  const mod = await Test.createTestingModule({ imports: [AppModule.register({ queue: false })] }).compile();
  const app = mod.createNestApplication({ rawBody: true, logger: false });
  configureApp(app, configure);
  await app.init();
  const prisma = app.get(PrismaService);
  const suffix = randomUUID().slice(0, 6).toUpperCase();
  const ref = await seedReference(prisma, suffix);
  const jwt = app.get(JwtService);
  return {
    app,
    prisma,
    ref,
    token: (u) => jwt.sign({ sub: u.id, roles: u.roles }),
    authUser: (u) => ({ id: u.id, roles: u.roles, permissions: permissionsFor(u.roles.map((r) => r.role)) }),
  };
}

export function signedEvent(envelope: Record<string, unknown>, secret = 'clini-test-secret', ts = Math.floor(Date.now() / 1000)) {
  const body = JSON.stringify(envelope);
  return { body, headers: { 'content-type': 'application/json', 'x-fintrack-timestamp': String(ts), 'x-fintrack-signature': signBody(secret, String(ts), body) } };
}

export const PAYER_FOR_TYPE: Record<string, string | undefined> = { SHA: 'SHA', PRIVATE_INSURER: 'AAR', CORPORATE: 'KPC', GOVERNMENT: 'MOH', DONOR: 'AMREF', STAFF: 'STAFF', PATIENT: undefined };

export function invoiceEvent(
  ref: Reference,
  opts: { invoice?: string; version?: number; eventId?: string; amounts?: string[]; patientShares?: string[]; date?: string; debtorType?: string; payerCode?: string; patientRef?: string; doctorRefs?: (string | undefined)[]; serviceLines?: string[]; currency?: string } = {},
) {
  const invoice = opts.invoice ?? `INV-${randomUUID().slice(0, 8)}`;
  const amounts = opts.amounts ?? ['1500.00', '2350.50'];
  const keys = ['CONSULTATION', 'LAB', 'PHARMACY'];
  return {
    source_system: 'CLINITRACK',
    event_type: 'clinitrack.invoice.finalized',
    source_entity_type: 'invoice',
    source_entity_id: invoice,
    event_id: opts.eventId ?? randomUUID(),
    source_version: opts.version ?? 1,
    occurred_at: new Date().toISOString(),
    facility_id: ref.facilities.nbo.externalId,
    correlation_id: `corr-${invoice}`,
    payload: {
      invoice_number: invoice,
      company_code: ref.company.code,
      currency: opts.currency ?? 'KES',
      invoice_date: opts.date ?? '2026-11-15',
      debtor_type: opts.debtorType ?? 'SHA',
      debtor_ref: 'SHA-MEMBER-REDACTED',
      payer_code: opts.payerCode ?? PAYER_FOR_TYPE[opts.debtorType ?? 'SHA'],
      patient_ref: opts.patientRef ?? (opts.patientShares || opts.debtorType === 'PATIENT' ? 'PT-REF-0001' : undefined),
      lines: amounts.map((amount, i) => ({
        line_id: `${invoice}-L${i + 1}`,
        service_line: opts.serviceLines?.[i] ?? keys[i % 3],
        revenue_mapping_key: opts.serviceLines?.[i] ?? keys[i % 3],
        department_code: 'OPD',
        amount,
        ...(opts.patientShares?.[i] ? { patient_share: opts.patientShares[i] } : {}),
        ...(opts.doctorRefs?.[i] ? { doctor_ref: opts.doctorRefs[i] } : {}),
      })),
    },
  };
}

// ───────────── PeopleTrack payroll events ─────────────

export const PAYROLL_COMPONENTS = [
  { code: 'BASIC', name: 'Basic salary', kind: 'EARNING', expense_key: 'BASIC' },
  { code: 'HOUSE', name: 'House allowance', kind: 'EARNING', expense_key: 'ALLOWANCES' },
  { code: 'MILEAGE', name: 'Mileage claim', kind: 'REIMBURSEMENT', expense_key: 'REIMBURSEMENTS' },
  { code: 'ADV', name: 'Salary advance', kind: 'ADVANCE' },
  { code: 'PAYE', name: 'PAYE', kind: 'DEDUCTION', creditor_code: 'KRA_PAYE' },
  { code: 'NSSF_EE', name: 'NSSF employee', kind: 'DEDUCTION', creditor_code: 'NSSF' },
  { code: 'NSSF_ER', name: 'NSSF employer', kind: 'EMPLOYER_CONTRIBUTION', creditor_code: 'NSSF', expense_key: 'EMPLOYER_STATUTORY' },
  { code: 'SHIF', name: 'SHIF', kind: 'DEDUCTION', creditor_code: 'SHIF' },
  { code: 'AHL_EE', name: 'Housing levy employee', kind: 'DEDUCTION', creditor_code: 'AHL' },
  { code: 'AHL_ER', name: 'Housing levy employer', kind: 'EMPLOYER_CONTRIBUTION', creditor_code: 'AHL', expense_key: 'EMPLOYER_STATUTORY' },
  { code: 'SACCO', name: 'SACCO contribution', kind: 'DEDUCTION', creditor_code: 'SACCO' },
  { code: 'LOANREC', name: 'Staff loan recovery', kind: 'RECOVERY' },
] as const;

export interface EmpSpec {
  ref: string;
  basic?: string;
  method?: 'BANK_TRANSFER' | 'MPESA';
  account?: string;
  dept?: string;
  /** Explicit lines instead of the standard calculation (used for adjustments). */
  lines?: { component: string; amount: string }[];
  noPayee?: boolean;
}

const r2 = (x: ReturnType<typeof dd>) => x.toDecimalPlaces(2).toFixed(2);

/** Standard Kenyan-style payslip: basic + house allowance, PAYE 25%, NSSF 1,080 each side, SHIF 2.75%, AHL 1.5% each side, SACCO 2,000. */
export function payslip(basic: string) {
  const b = dd(basic);
  const gross = b.plus(10000);
  return [
    { component: 'BASIC', amount: r2(b) },
    { component: 'HOUSE', amount: '10000.00' },
    { component: 'PAYE', amount: r2(gross.mul('0.25')) },
    { component: 'NSSF_EE', amount: '1080.00' },
    { component: 'NSSF_ER', amount: '1080.00' },
    { component: 'SHIF', amount: r2(gross.mul('0.0275')) },
    { component: 'AHL_EE', amount: r2(gross.mul('0.015')) },
    { component: 'AHL_ER', amount: r2(gross.mul('0.015')) },
    { component: 'SACCO', amount: '2000.00' },
  ];
}

const KIND = new Map<string, string>(PAYROLL_COMPONENTS.map((c) => [c.code, c.kind]));

export function payrollEvent(
  ref: Reference,
  opts: { batchRef?: string; version?: number; eventId?: string; period?: string; payDate?: string; type?: 'REGULAR' | 'SUPPLEMENTARY' | 'ADJUSTMENT'; adjusts?: string; employees?: EmpSpec[]; facility?: 'nbo' | 'ksm'; tamper?: 'totals' | 'hash' } = {},
) {
  const batchRef = opts.batchRef ?? `PAY-${randomUUID().slice(0, 8)}`;
  const specs = opts.employees ?? [
    { ref: `EMP-${batchRef}-1`, basic: '80000.00', method: 'BANK_TRANSFER' as const, account: '0123456789012' },
    { ref: `EMP-${batchRef}-2`, basic: '45000.00', method: 'MPESA' as const, account: '254712345678', dept: 'OPD' },
  ];
  let gross = dd(0), less = dd(0), employer = dd(0), net = dd(0);
  const employees = specs.map((s) => {
    const lines = s.lines ?? payslip(s.basic ?? '50000.00');
    let g = dd(0), l = dd(0);
    for (const x of lines) {
      const k = KIND.get(x.component);
      if (k === 'EARNING' || k === 'REIMBURSEMENT' || k === 'ADVANCE') g = g.plus(x.amount);
      else if (k === 'DEDUCTION' || k === 'RECOVERY') l = l.plus(x.amount);
      else employer = employer.plus(x.amount);
    }
    gross = gross.plus(g);
    less = less.plus(l);
    net = net.plus(g.minus(l));
    return {
      employee_ref: s.ref,
      ...(s.dept ? { department_code: s.dept } : {}),
      net_pay: r2(g.minus(l)),
      ...(s.noPayee ? {} : { payee: { payment_method: s.method ?? 'BANK_TRANSFER', payee_account: s.account ?? `ACC${s.ref}`.slice(-12) } }),
      lines,
    };
  });
  const hash = createHash('sha256').update(payrollCanonical(employees)).digest('hex');
  const fac = ref.facilities[opts.facility ?? 'nbo'];
  return {
    source_system: 'PEOPLETRACK',
    event_type: 'peopletrack.payroll.approved',
    source_entity_type: 'payroll_batch',
    source_entity_id: batchRef,
    event_id: opts.eventId ?? randomUUID(),
    source_version: opts.version ?? 1,
    occurred_at: new Date().toISOString(),
    facility_id: fac.externalId,
    correlation_id: `corr-${batchRef}`,
    payload: {
      company_code: ref.company.code,
      batch_ref: batchRef,
      batch_type: opts.type ?? 'REGULAR',
      ...(opts.adjusts ? { adjusts_batch_ref: opts.adjusts } : {}),
      period: opts.period ?? '2026-11',
      pay_date: opts.payDate ?? '2026-11-27',
      currency: 'KES',
      approved_by_ref: 'HR-APPROVER-7',
      components: PAYROLL_COMPONENTS,
      employees,
      control: {
        employee_count: employees.length,
        gross_total: opts.tamper === 'totals' ? r2(gross.plus(1)) : r2(gross),
        deductions_total: r2(less),
        employer_total: r2(employer),
        net_total: r2(net),
        content_hash: opts.tamper === 'hash' ? hash.replace(/^./, hash[0] === 'a' ? 'b' : 'a') : hash,
      },
    },
  };
}
