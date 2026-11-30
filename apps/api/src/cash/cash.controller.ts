import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { BankAccountsService } from './bank-accounts.service';
import { StatementsService } from './statements.service';
import { MatchingService } from './matching.service';
import { BankEntriesService } from './bank-entries.service';
import { ReconciliationsService } from './reconciliations.service';
import { CashReportsService } from './cash-reports.service';
import { RefundsService } from './refunds.service';
import { CashForecastService } from './cash-forecast.service';
import { BankAccountDto, BankAccountUpdateDto, BankEntryDto, ForecastItemDto, ImportStatementDto, ManualMatchDto, OpeningClearanceDto, PrepareReconDto, ReasonDto, RefundDto, RefundResultDto, RuleDto, TransferDto } from './dto/cash.dto';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const isoOrThrow = (v: string | undefined, name: string) => {
  if (v !== undefined && !ISO.test(v)) throw new DomainError('VALIDATION', `${name} must be YYYY-MM-DD`, 400);
  return v;
};

@ApiTags('cash')
@ApiBearerAuth()
@Controller('cash')
export class CashController {
  constructor(
    private readonly accounts: BankAccountsService,
    private readonly statements: StatementsService,
    private readonly matching: MatchingService,
    private readonly entries: BankEntriesService,
    private readonly recons: ReconciliationsService,
    private readonly reports: CashReportsService,
    private readonly refunds: RefundsService,
    private readonly forecasts: CashForecastService,
  ) {}

  // ── position & exceptions ──
  @Get('position')
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'Cash position per bank account: GL balance, last statement, last reconciliation, open items' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  position(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string) {
    return this.reports.position(u, companyId, isoOrThrow(asOf, 'asOf'));
  }

  @Get('exceptions')
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'Reconciliation exception queue: unmatched statement lines, stale ledger items, drafts, gaps, overdue sign-offs' })
  @ApiQuery({ name: 'companyId' })
  exceptions(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.reports.exceptions(u, companyId);
  }

  // ── forecast ──
  @Get('forecast')
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'Weekly cash forecast (default 13 weeks) from bank book balances, open receivables timed by payer history, payables, payroll, statutory, doctors and manual items' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  @ApiQuery({ name: 'weeks', required: false })
  forecast(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string, @Query('weeks') weeks?: string) {
    return this.forecasts.forecast(u, companyId, isoOrThrow(asOf, 'asOf'), weeks ? Number(weeks) : 13);
  }

  @Get('forecast/items')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  forecastItems(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.forecasts.listItems(u, companyId);
  }

  @Post('forecast/items')
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Add an expected cash flow no sub-ledger holds (a grant, a loan repayment, a capital purchase)' })
  addForecastItem(@CurrentUser() u: AuthUser, @Body() dto: ForecastItemDto) {
    return this.forecasts.createItem(u, dto);
  }

  @Post('forecast/items/:id/remove')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_MANAGE)
  removeForecastItem(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.forecasts.deactivateItem(u, id);
  }

  // ── bank accounts & rules ──
  @Get('bank-accounts')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  listAccounts(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.accounts.list(u, companyId);
  }

  @Get('bank-accounts/candidates')
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'GL bank accounts not yet registered' })
  @ApiQuery({ name: 'companyId' })
  candidates(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.accounts.unregistered(u, companyId);
  }

  @Post('bank-accounts')
  @RequirePermissions(Permission.CASH_APPROVE)
  @ApiOperation({ summary: 'Register a bank / M-PESA / cash / card account against its GL bank account' })
  createAccount(@CurrentUser() u: AuthUser, @Body() dto: BankAccountDto) {
    return this.accounts.create(u, dto);
  }

  @Patch('bank-accounts/:id')
  @RequirePermissions(Permission.CASH_APPROVE)
  updateAccount(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: BankAccountUpdateDto) {
    return this.accounts.update(u, id, dto);
  }

  @Get('rules')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  listRules(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.accounts.listRules(u, companyId);
  }

  @Post('rules')
  @RequirePermissions(Permission.CASH_APPROVE)
  @ApiOperation({ summary: 'Add a matching rule (reference, group, amount/date) or a bank-charge rule that drafts entries' })
  createRule(@CurrentUser() u: AuthUser, @Body() dto: RuleDto) {
    return this.accounts.createRule(u, dto);
  }

  @Post('rules/:id/deactivate')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_APPROVE)
  deactivateRule(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.accounts.deactivateRule(u, id);
  }

  // ── statements ──
  @Post('statements')
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Import a bank statement (CSV, M-PESA CSV, MT940 or JSON lines); re-importing the same file is a no-op' })
  importStatement(@CurrentUser() u: AuthUser, @Body() dto: ImportStatementDto) {
    return this.statements.import(u, dto);
  }

  @Get('statements')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'bankAccountId', required: false })
  listStatements(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('bankAccountId') bankAccountId?: string) {
    return this.statements.list(u, { companyId, bankAccountId: bankAccountId || undefined });
  }

  @Get('statements/:id')
  @RequirePermissions(Permission.CASH_READ)
  getStatement(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.statements.get(u, id);
  }

  // ── matching ──
  @Get('bank-accounts/:id/workbench')
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'Open statement lines, open GL lines and suggested matches for one account' })
  workbench(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.matching.workbench(u, id);
  }

  @Post('bank-accounts/:id/auto-match')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Run matching rules and bank-charge rules over the open items' })
  async autoMatch(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const m = await this.matching.autoMatch(u, id);
    return { ...m, bankEntriesDrafted: await this.entries.draftFromRules(u, id) };
  }

  @Post('bank-accounts/:id/matches')
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Match statement lines to GL lines by hand (totals must be equal; one-to-one, one-to-many or many-to-many)' })
  manualMatch(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ManualMatchDto) {
    return this.matching.manualMatch(u, id, dto);
  }

  @Post('bank-accounts/:id/opening-clearance')
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Mark GL lines dated before the first statement as already in its opening balance' })
  clearOpening(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: OpeningClearanceDto) {
    return this.matching.clearOpening(u, id, dto);
  }

  @Get('bank-accounts/:id/matches')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'status', required: false, enum: ['PROPOSED', 'CONFIRMED', 'REJECTED', 'UNMATCHED'] })
  listMatches(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('status') status?: 'PROPOSED' | 'CONFIRMED' | 'REJECTED' | 'UNMATCHED') {
    return this.matching.listMatches(u, id, { status });
  }

  @Post('matches/:id/confirm')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_MANAGE)
  confirm(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.matching.confirm(u, id);
  }

  @Post('matches/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_MANAGE)
  rejectMatch(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.matching.reject(u, id, dto.reason);
  }

  @Post('matches/:id/unmatch')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Undo a confirmed match (refused once an approved reconciliation covers it)' })
  unmatch(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.matching.unmatch(u, id, dto.reason);
  }

  // ── bank entries & transfers ──
  @Get('bank-entries')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'bankAccountId', required: false })
  @ApiQuery({ name: 'status', required: false, enum: ['DRAFT', 'POSTED', 'REJECTED', 'CANCELLED'] })
  listEntries(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('bankAccountId') bankAccountId?: string, @Query('status') status?: 'DRAFT' | 'POSTED' | 'REJECTED' | 'CANCELLED') {
    return this.entries.list(u, { companyId, bankAccountId: bankAccountId || undefined, status });
  }

  @Post('bank-entries')
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Draft a GL entry for bank-originated statement lines (charges, interest, unidentified receipts to suspense)' })
  createEntry(@CurrentUser() u: AuthUser, @Body() dto: BankEntryDto) {
    return this.entries.create(u, dto);
  }

  @Post('bank-entries/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_APPROVE)
  @ApiOperation({ summary: 'Approve and post a bank entry (not by its preparer; BANK_ENTRY approval limit)' })
  approveEntry(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.entries.approve(u, id);
  }

  @Post('bank-entries/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'Reject a draft (checker) or withdraw it (its preparer)' })
  rejectEntry(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.entries.reject(u, id, dto.reason);
  }

  @Get('transfers')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  listTransfers(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.entries.listTransfers(u, companyId);
  }

  @Post('transfers')
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Draft a transfer between two of the company’s own accounts' })
  createTransfer(@CurrentUser() u: AuthUser, @Body() dto: TransferDto) {
    return this.entries.createTransfer(u, dto);
  }

  @Post('transfers/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_APPROVE)
  approveTransfer(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.entries.approveTransfer(u, id);
  }

  @Post('transfers/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_READ)
  rejectTransfer(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.entries.rejectTransfer(u, id, dto.reason);
  }

  // ── reconciliations ──
  @Get('bank-accounts/:id/reconciliation-preview')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'asOf', description: 'A statement end date' })
  preview(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('asOf') asOf: string) {
    if (!asOf) throw new DomainError('VALIDATION', 'asOf is required', 400);
    return this.recons.preview(u, id, isoOrThrow(asOf, 'asOf')!);
  }

  @Get('reconciliations')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'bankAccountId', required: false })
  listRecons(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('bankAccountId') bankAccountId?: string) {
    return this.recons.list(u, { companyId, bankAccountId: bankAccountId || undefined });
  }

  @Post('reconciliations')
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Prepare a bank reconciliation at a statement end date and submit it for approval' })
  prepare(@CurrentUser() u: AuthUser, @Body() dto: PrepareReconDto) {
    return this.recons.prepare(u, dto.bankAccountId, dto.asOfDate.slice(0, 10), dto.note);
  }

  @Get('reconciliations/:id')
  @RequirePermissions(Permission.CASH_READ)
  getRecon(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.recons.get(u, id);
  }

  @Post('reconciliations/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_APPROVE)
  @ApiOperation({ summary: 'Approve (not by the preparer); needs a nil difference and no changes since preparation' })
  approveRecon(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.recons.approve(u, id);
  }

  @Post('reconciliations/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_READ)
  rejectRecon(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.recons.reject(u, id, dto.reason);
  }

  // ── refunds of unapplied receipts ──
  @Get('refunds')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  listRefunds(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.refunds.list(u, companyId);
  }

  @Get('refunds/candidates')
  @RequirePermissions(Permission.AR_READ)
  @ApiOperation({ summary: 'Receipts with unapplied cash available to refund' })
  @ApiQuery({ name: 'companyId' })
  refundCandidates(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.refunds.candidates(u, companyId);
  }

  @Post('refunds')
  @RequirePermissions(Permission.AR_MANAGE)
  @ApiOperation({ summary: 'Raise a refund of unapplied cash (overpayment or deposit)' })
  createRefund(@CurrentUser() u: AuthUser, @Body() dto: RefundDto) {
    return this.refunds.create(u, dto);
  }

  @Post('refunds/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_APPROVE)
  approveRefund(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.refunds.approve(u, id);
  }

  @Post('refunds/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_READ)
  rejectRefund(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.refunds.reject(u, id, dto.reason);
  }

  @Post('refunds/:id/result')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Treasury records the bank result: PAID posts DR unapplied / CR bank; RETURNED reverses' })
  refundResult(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RefundResultDto) {
    return this.refunds.execute(u, id, dto);
  }
}
