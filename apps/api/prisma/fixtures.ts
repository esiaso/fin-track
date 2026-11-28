import { PrismaClient, AccountType, ControlAccountType } from '@prisma/client';

/**
 * Reference data used by the dev seed and by integration tests.
 * `suffix` lets tests create isolated companies in a shared database.
 */
export async function seedReference(prisma: PrismaClient, suffix = '') {
  const company = await prisma.company.create({
    data: { code: `HOSP${suffix}`, name: `SynergyOne Demo Hospital Group${suffix ? ' ' + suffix : ''}`, baseCurrency: 'KES' },
  });
  const nbo = await prisma.facility.create({
    data: { companyId: company.id, code: `NBO${suffix}`, name: 'Nairobi Main Hospital', externalId: `clini-fac-nbo${suffix}` },
  });
  const ksm = await prisma.facility.create({
    data: { companyId: company.id, code: `KSM${suffix}`, name: 'Kisumu Satellite Clinic', externalId: `clini-fac-ksm${suffix}` },
  });
  for (const f of [nbo, ksm]) {
    await prisma.department.createMany({
      data: [
        { facilityId: f.id, code: 'OPD', name: 'Outpatient' },
        { facilityId: f.id, code: 'LAB', name: 'Laboratory' },
        { facilityId: f.id, code: 'PHARM', name: 'Pharmacy' },
      ],
    });
  }

  const defs: [string, string, AccountType, ControlAccountType?][] = [
    ['1000', 'Bank - Operating (KES)', 'ASSET', 'BANK'],
    ['1010', 'Cash Office - Cashiers', 'ASSET', 'BANK'],
    ['1050', 'M-PESA Paybill Clearing', 'ASSET', 'BANK'],
    ['1060', 'Card Settlement Clearing', 'ASSET', 'BANK'],
    ['1100', 'Debtors - SHA', 'ASSET', 'AR_CONTROL'],
    ['1110', 'Debtors - Private Insurers', 'ASSET', 'AR_CONTROL'],
    ['1120', 'Debtors - Corporate', 'ASSET', 'AR_CONTROL'],
    ['1130', 'Debtors - Patients', 'ASSET', 'AR_CONTROL'],
    ['1190', 'Allowance for Doubtful Debts', 'ASSET', 'AR_ALLOWANCE'],
    ['1400', 'VAT Input Recoverable', 'ASSET'],
    ['1500', 'Prepayments', 'ASSET'],
    ['1999', 'Suspense', 'ASSET', 'SUSPENSE'],
    ['2000', 'Trade Creditors', 'LIABILITY', 'AP_CONTROL'],
    ['2100', 'Net Salaries Payable', 'LIABILITY', 'PAYROLL_CONTROL'],
    ['2110', 'PAYE Payable', 'LIABILITY', 'STATUTORY_CONTROL'],
    ['2120', 'Withholding Tax Payable', 'LIABILITY', 'STATUTORY_CONTROL'],
    ['2200', 'Doctors Fund Payable', 'LIABILITY', 'DOCTOR_FUND_CONTROL'],
    ['2300', 'Accrued Expenses', 'LIABILITY'],
    ['2400', 'Unapplied Receipts and Patient Deposits', 'LIABILITY', 'UNAPPLIED_RECEIPTS'],
    ['3000', 'Retained Earnings', 'EQUITY'],
    ['4000', 'Revenue - Consultation', 'REVENUE'],
    ['4010', 'Revenue - Laboratory', 'REVENUE'],
    ['4020', 'Revenue - Pharmacy', 'REVENUE'],
    ['5000', 'Salaries and Wages', 'EXPENSE'],
    ['6000', 'Medical Supplies', 'EXPENSE'],
    ['6100', 'Utilities', 'EXPENSE'],
    ['6500', 'Bad and Doubtful Debts', 'EXPENSE'],
  ];
  const accounts: Record<string, string> = {};
  for (const [code, name, type, controlType] of defs) {
    const a = await prisma.account.create({
      data: { companyId: company.id, code, name, type, controlType: controlType ?? 'NONE', normalBalance: (type === 'ASSET' && controlType !== 'AR_ALLOWANCE') || type === 'EXPENSE' ? 'DEBIT' : 'CREDIT' },
    });
    accounts[code] = a.id;
  }
  const maps: [string, string][] = [
    ['AR_CONTROL:SHA', '1100'],
    ['AR_CONTROL:PRIVATE_INSURER', '1110'],
    ['AR_CONTROL:CORPORATE', '1120'],
    ['AR_CONTROL:GOVERNMENT', '1120'],
    ['AR_CONTROL:PATIENT', '1130'],
    ['AR_CONTROL:STAFF', '1130'],
    ['AR_CONTROL:DONOR', '1120'],
    ['REVENUE:CONSULTATION', '4000'],
    ['REVENUE:LAB', '4010'],
    ['REVENUE:PHARMACY', '4020'],
    ['AP_CONTROL', '2000'],
    ['VAT_INPUT', '1400'],
    ['WHT_PAYABLE', '2120'],
    ['AP_EXPENSE:DEFAULT', '6000'],
    ['AP_EXPENSE:MEDICAL_SUPPLIES', '6000'],
    ['AP_EXPENSE:UTILITIES', '6100'],
    ['BANK:DEFAULT', '1000'],
    ['BANK:MPESA', '1050'],
    ['BANK:CASH', '1010'],
    ['BANK:CARD', '1060'],
    ['AR_UNAPPLIED', '2400'],
    ['AR_ALLOWANCE', '1190'],
    ['BAD_DEBT_EXPENSE', '6500'],
  ];
  await prisma.accountMapping.createMany({ data: maps.map(([mappingKey, code]) => ({ companyId: company.id, mappingKey, accountId: accounts[code] })) });

  // Third-party payers. Codes are what CliniTrack sends as payer_code.
  const payerDefs: [string, string, 'SHA' | 'PRIVATE_INSURER' | 'CORPORATE' | 'GOVERNMENT' | 'DONOR' | 'STAFF', number][] = [
    ['SHA', 'Social Health Authority', 'SHA', 90],
    ['AAR', 'AAR Insurance', 'PRIVATE_INSURER', 30],
    ['JUBILEE', 'Jubilee Health Insurance', 'PRIVATE_INSURER', 45],
    ['KPC', 'Kenya Pipeline Company (staff scheme)', 'CORPORATE', 60],
    ['MOH', 'Ministry of Health', 'GOVERNMENT', 90],
    ['AMREF', 'Amref Health Africa (donor programme)', 'DONOR', 60],
    ['STAFF', 'Hospital staff medical scheme', 'STAFF', 30],
  ];
  const payers: Record<string, string> = {};
  for (const [code, name, type, creditTermsDays] of payerDefs) {
    const p = await prisma.payer.create({ data: { companyId: company.id, code, name, type, creditTermsDays } });
    payers[code] = p.id;
  }

  const periods: Record<string, string> = {};
  for (let m = 1; m <= 12; m++) {
    const code = `2026-${String(m).padStart(2, '0')}`;
    const start = new Date(Date.UTC(2026, m - 1, 1));
    const end = new Date(Date.UTC(2026, m, 0));
    const p = await prisma.fiscalPeriod.create({ data: { companyId: company.id, code, startDate: start, endDate: end } });
    periods[code] = p.id;
  }

  const mk = async (email: string, displayName: string, role: string, facilityId: string | null = null) => {
    const u = await prisma.user.create({ data: { email: email.replace('@', `${suffix.toLowerCase()}@`), displayName } });
    await prisma.roleAssignment.create({ data: { userId: u.id, role, companyId: company.id, facilityId } });
    return { id: u.id, roles: [{ role, companyId: company.id, facilityId }] };
  };
  const users = {
    maker: await mk('accountant@demo.fintrack.local', 'Amina Accountant', 'ACCOUNTANT'),
    checker: await mk('chief@demo.fintrack.local', 'Brian Chief Accountant', 'CHIEF_ACCOUNTANT'),
    controller: await mk('controller@demo.fintrack.local', 'Carol Finance Controller', 'FINANCE_CONTROLLER'),
    auditor: await mk('auditor@demo.fintrack.local', 'Dan Internal Auditor', 'AUDITOR'),
    apOfficer: await mk('ap.officer@demo.fintrack.local', 'Faith AP Officer', 'AP_OFFICER'),
    treasury: await mk('treasury@demo.fintrack.local', 'George Treasury Officer', 'TREASURY_OFFICER'),
    arOfficer: await mk('ar.officer@demo.fintrack.local', 'Hassan AR Officer', 'AR_OFFICER'),
    claimsOfficer: await mk('claims@demo.fintrack.local', 'Irene Claims Officer', 'CLAIMS_OFFICER'),
    debtManager: await mk('debt.manager@demo.fintrack.local', 'James Debt Manager', 'DEBT_MANAGER'),
    ksmAccountant: await mk('ksm.accountant@demo.fintrack.local', 'Esther KSM Accountant', 'ACCOUNTANT', ksm.id),
  };

  return { company, facilities: { nbo, ksm }, accounts, payers, periods, users };
}

export type Reference = Awaited<ReturnType<typeof seedReference>>;
