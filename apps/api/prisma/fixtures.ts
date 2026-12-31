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
    ['1020', 'Bank - USD Account', 'ASSET', 'BANK'],
    ['1050', 'M-PESA Paybill Clearing', 'ASSET', 'BANK'],
    ['1060', 'Card Settlement Clearing', 'ASSET', 'BANK'],
    ['1100', 'Debtors - SHA', 'ASSET', 'AR_CONTROL'],
    ['1110', 'Debtors - Private Insurers', 'ASSET', 'AR_CONTROL'],
    ['1120', 'Debtors - Corporate', 'ASSET', 'AR_CONTROL'],
    ['1130', 'Debtors - Patients', 'ASSET', 'AR_CONTROL'],
    ['1190', 'Allowance for Doubtful Debts', 'ASSET', 'AR_ALLOWANCE'],
    ['1300', 'Staff Advances and Loans', 'ASSET', 'STAFF_RECEIVABLE'],
    ['1310', 'Doctor Advances and Guarantee Top-ups', 'ASSET', 'DOCTOR_FUND_CONTROL'],
    ['1400', 'VAT Input Recoverable', 'ASSET'],
    ['1500', 'Prepayments', 'ASSET'],
    ['1510', 'Supplier Advances', 'ASSET'],
    ['1600', 'Medical Equipment (capital)', 'ASSET'],
    ['1610', 'Accumulated Depreciation - Medical Equipment', 'ASSET'],
    ['1990', 'Foreign Exchange Clearing', 'ASSET', 'FX_CLEARING'],
    ['1999', 'Suspense', 'ASSET', 'SUSPENSE'],
    ['2000', 'Trade Creditors', 'LIABILITY', 'AP_CONTROL'],
    ['2100', 'Net Salaries Payable', 'LIABILITY', 'PAYROLL_CONTROL'],
    ['2110', 'PAYE Payable', 'LIABILITY', 'STATUTORY_CONTROL'],
    ['2120', 'Withholding Tax Payable', 'LIABILITY', 'STATUTORY_CONTROL'],
    ['2130', 'NSSF Payable', 'LIABILITY', 'STATUTORY_CONTROL'],
    ['2140', 'SHIF Payable', 'LIABILITY', 'STATUTORY_CONTROL'],
    ['2150', 'Affordable Housing Levy Payable', 'LIABILITY', 'STATUTORY_CONTROL'],
    ['2160', 'Payroll Third-party Deductions Payable', 'LIABILITY', 'PAYROLL_CONTROL'],
    ['2200', 'Doctors Fund Payable', 'LIABILITY', 'DOCTOR_FUND_CONTROL'],
    ['2300', 'Accrued Expenses', 'LIABILITY'],
    ['2310', 'Goods and Services Received Not Invoiced', 'LIABILITY'],
    ['2400', 'Unapplied Receipts and Patient Deposits', 'LIABILITY', 'UNAPPLIED_RECEIPTS'],
    ['3000', 'Retained Earnings', 'EQUITY'],
    ['4000', 'Revenue - Consultation', 'REVENUE'],
    ['4010', 'Revenue - Laboratory', 'REVENUE'],
    ['4020', 'Revenue - Pharmacy', 'REVENUE'],
    ['4030', 'Revenue - Imaging', 'REVENUE'],
    ['4040', 'Revenue - Procedures', 'REVENUE'],
    ['4050', 'Revenue - Consumables', 'REVENUE'],
    ['4060', 'Revenue - Ward and Bed', 'REVENUE'],
    ['4090', 'Revenue - Other Patient Services', 'REVENUE'],
    ['4900', 'Interest Income', 'REVENUE'],
    ['4950', 'Realised Exchange Gains and Losses', 'REVENUE'],
    ['4960', 'Unrealised Exchange Gains and Losses', 'REVENUE'],
    ['4970', 'Gain or Loss on Disposal of Assets', 'REVENUE'],
    ['4980', 'Payroll Rounding', 'REVENUE'],
    ['5000', 'Salaries and Wages', 'EXPENSE'],
    ['5010', 'Staff Allowances', 'EXPENSE'],
    ['5020', 'Employer Statutory Contributions', 'EXPENSE'],
    ['5030', 'Staff Reimbursements', 'EXPENSE'],
    ['5100', "Doctors' Professional Fees", 'EXPENSE'],
    ['6000', 'Medical Supplies', 'EXPENSE'],
    ['6100', 'Utilities', 'EXPENSE'],
    ['6500', 'Bad and Doubtful Debts', 'EXPENSE'],
    ['6600', 'Depreciation', 'EXPENSE'],
    ['6900', 'Bank Charges', 'EXPENSE'],
  ];
  const accounts: Record<string, string> = {};
  for (const [code, name, type, controlType] of defs) {
    const a = await prisma.account.create({
      data: { companyId: company.id, code, name, type, controlType: controlType ?? 'NONE', currency: code === '1020' ? 'USD' : null, normalBalance: (type === 'ASSET' && controlType !== 'AR_ALLOWANCE' && code !== '1610') || type === 'EXPENSE' ? 'DEBIT' : 'CREDIT' },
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
    ['REVENUE:IMAGING', '4030'],
    ['REVENUE:PROCEDURE', '4040'],
    ['REVENUE:CONSUMABLE', '4050'],
    ['REVENUE:BED_DAY', '4060'],
    ['REVENUE:OTHER', '4090'],
    ['AP_CONTROL', '2000'],
    ['VAT_INPUT', '1400'],
    ['SUPPLIER_ADVANCES', '1510'],
    ['AP_ACCRUALS', '2310'],
    ['WHT_PAYABLE', '2120'],
    ['AP_EXPENSE:DEFAULT', '6000'],
    ['AP_EXPENSE:MEDICAL_SUPPLIES', '6000'],
    ['AP_EXPENSE:UTILITIES', '6100'],
    ['AP_EXPENSE:EQUIPMENT', '1600'],
    ['BANK:DEFAULT', '1000'],
    ['BANK:MPESA', '1050'],
    ['BANK:CASH', '1010'],
    ['BANK:CARD', '1060'],
    ['BANK:USD', '1020'],
    ['FX_CLEARING', '1990'],
    ['FX_REALISED', '4950'],
    ['PAYROLL_ROUNDING', '4980'],
    ['FX_UNREALISED', '4960'],
    ['AR_UNAPPLIED', '2400'],
    ['AR_ALLOWANCE', '1190'],
    ['BAD_DEBT_EXPENSE', '6500'],
    ['PAYROLL_NET', '2100'],
    ['STAFF_ADVANCES', '1300'],
    ['PAYROLL_EXPENSE:BASIC', '5000'],
    ['PAYROLL_EXPENSE:ALLOWANCES', '5010'],
    ['PAYROLL_EXPENSE:EMPLOYER_STATUTORY', '5020'],
    ['PAYROLL_EXPENSE:REIMBURSEMENTS', '5030'],
    ['PAYROLL_LIAB:PAYE', '2110'],
    ['PAYROLL_LIAB:NSSF', '2130'],
    ['PAYROLL_LIAB:SHIF', '2140'],
    ['PAYROLL_LIAB:AHL', '2150'],
    ['PAYROLL_LIAB:THIRD_PARTY', '2160'],
    ['DOCTOR_FUND', '2200'],
    ['DOCTOR_ADVANCES', '1310'],
    ['DOCTOR_FEE_EXPENSE', '5100'],
    ['ASSET_DISPOSAL_GAIN_LOSS', '4970'],
    ['ASSET_OPENING', '3000'],
  ];
  await prisma.accountMapping.createMany({ data: maps.map(([mappingKey, code]) => ({ companyId: company.id, mappingKey, accountId: accounts[code] })) });
  const equipment = await prisma.assetCategory.create({
    data: { companyId: company.id, code: 'MEDICAL_EQUIPMENT', name: 'Medical equipment', costAccountId: accounts['1600'], accumAccountId: accounts['1610'], expenseAccountId: accounts['6600'], method: 'STRAIGHT_LINE', usefulLifeMonths: 60 },
  });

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

  // Payroll creditors. Codes are what PeopleTrack sends as creditor_code. Statutory amounts fall due on the 9th.
  const creditorDefs: [string, string, 'STATUTORY' | 'THIRD_PARTY', string, number | null][] = [
    ['KRA_PAYE', 'Kenya Revenue Authority - PAYE', 'STATUTORY', 'PAYROLL_LIAB:PAYE', null],
    ['NSSF', 'National Social Security Fund', 'STATUTORY', 'PAYROLL_LIAB:NSSF', null],
    ['SHIF', 'Social Health Insurance Fund', 'STATUTORY', 'PAYROLL_LIAB:SHIF', null],
    ['AHL', 'Affordable Housing Levy (KRA)', 'STATUTORY', 'PAYROLL_LIAB:AHL', null],
    ['SACCO', 'Staff SACCO', 'THIRD_PARTY', 'PAYROLL_LIAB:THIRD_PARTY', 15],
    ['HELB', 'Higher Education Loans Board', 'THIRD_PARTY', 'PAYROLL_LIAB:THIRD_PARTY', 15],
  ];
  const creditors: Record<string, string> = {};
  for (const [code, name, kind, mappingKey, dueDay] of creditorDefs) {
    const c = await prisma.payrollCreditor.create({ data: { companyId: company.id, code, name, kind, mappingKey, dueDay } });
    creditors[code] = c.id;
  }

  const periods: Record<string, string> = {};
  // Two years: some work posts on today's date, which has moved on from the 2026 the demo data is set in.
  for (let i = 0; i < 24; i++) {
    const start = new Date(Date.UTC(2026, i, 1));
    const end = new Date(Date.UTC(2026, i + 1, 0));
    const code = start.toISOString().slice(0, 7);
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
    payrollAccountant: await mk('payroll@demo.fintrack.local', 'Kevin Payroll Accountant', 'PAYROLL_ACCOUNTANT'),
    feesAccountant: await mk('doctor.fees@demo.fintrack.local', 'Lucy Doctor Fees Accountant', 'ACCOUNTANT'),
    ksmAccountant: await mk('ksm.accountant@demo.fintrack.local', 'Esther KSM Accountant', 'ACCOUNTANT', ksm.id),
    claimsManager: await mk('claims.manager@demo.fintrack.local', 'Mary Claims Manager', 'CLAIMS_MANAGER'),
    debtOfficer: await mk('debt.officer@demo.fintrack.local', 'Nelson Debt Officer', 'DEBT_OFFICER'),
    debtOfficer2: await mk('collections@demo.fintrack.local', 'Olive Debt Officer', 'DEBT_OFFICER'),
    dpo: await mk('dpo@demo.fintrack.local', 'Pauline Data Protection Officer', 'DATA_PROTECTION_OFFICER'),
    admin: await mk('admin@demo.fintrack.local', 'Sam System Administrator', 'SYSTEM_ADMIN'),
  };

  return { company, facilities: { nbo, ksm }, accounts, payers, creditors, periods, users, assetCategories: { equipment } };
}

export type Reference = Awaited<ReturnType<typeof seedReference>>;
