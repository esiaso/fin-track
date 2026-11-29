import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { PayrollBatchesService } from './batches.service';
import { PayRunsService } from './pay-runs.service';
import { PayrollRemittancesService } from './remittances.service';
import { CreatePayRunDto, CreatePayrollRemittanceDto, CreditorDto, PayResultsDto, PeriodLockDto, ReasonDto, RemittanceResultDto, SettingsDto } from './dto/payroll.dto';

const today = () => new Date().toISOString().slice(0, 10);

@ApiTags('payroll')
@ApiBearerAuth()
@Controller('payroll')
export class PayrollController {
  constructor(
    private readonly batches: PayrollBatchesService,
    private readonly runs: PayRunsService,
    private readonly remits: PayrollRemittancesService,
  ) {}

  // ── overview & reports ──
  @Get('summary')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  summary(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string) {
    return this.remits.summary(u, companyId, asOf ?? today());
  }

  @Get('liability-schedule')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiOperation({ summary: 'Payroll liability schedule by creditor' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  schedule(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string) {
    return this.remits.schedule(u, companyId, asOf ?? today());
  }

  @Get('statutory-ageing')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  ageing(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string) {
    return this.remits.ageing(u, companyId, asOf ?? today());
  }

  @Get('liabilities')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'creditorId', required: false })
  @ApiQuery({ name: 'openOnly', required: false })
  liabilities(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('creditorId') creditorId?: string, @Query('openOnly') openOnly?: string) {
    return this.remits.liabilities(u, companyId, { creditorId, openOnly: openOnly === 'true', asOf: today() });
  }

  @Get('reconciliation')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiOperation({ summary: 'Net salaries and payroll liability accounts: GL vs sub-ledger' })
  @ApiQuery({ name: 'companyId' })
  reconciliation(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.remits.reconciliation(u, companyId);
  }

  // ── batches & periods ──
  @Get('batches')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'periodCode', required: false })
  @ApiQuery({ name: 'status', required: false })
  listBatches(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('periodCode') periodCode?: string, @Query('status') status?: string) {
    return this.batches.list(u, { companyId, periodCode, status });
  }

  @Get('batches/:id')
  @RequirePermissions(Permission.PAYROLL_READ)
  getBatch(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.batches.get(u, id);
  }

  @Post('batches/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_APPROVE)
  @ApiOperation({ summary: 'Approve a validated PeopleTrack batch and post expense and liabilities' })
  approveBatch(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.batches.approve(u, id);
  }

  @Post('batches/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_APPROVE)
  rejectBatch(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.batches.reject(u, id, dto.reason);
  }

  @Get('periods')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiQuery({ name: 'companyId' })
  periods(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.batches.periods(u, companyId);
  }

  @Post('periods/lock')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_APPROVE)
  lock(@CurrentUser() u: AuthUser, @Body() dto: PeriodLockDto) {
    return this.batches.lockPeriod(u, dto.companyId, dto.periodCode);
  }

  @Post('periods/unlock')
  @HttpCode(200)
  @RequirePermissions(Permission.PERIOD_MANAGE)
  unlock(@CurrentUser() u: AuthUser, @Body() dto: PeriodLockDto) {
    if (!dto.reason) throw new DomainError('REASON_REQUIRED', 'A reason is required to unlock a payroll period');
    return this.batches.unlockPeriod(u, dto.companyId, dto.periodCode, dto.reason);
  }

  // ── master data & policy ──
  @Get('creditors')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiQuery({ name: 'companyId' })
  creditors(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.batches.creditors(u, companyId);
  }

  @Post('creditors')
  @RequirePermissions(Permission.PAYROLL_APPROVE)
  upsertCreditor(@CurrentUser() u: AuthUser, @Body() dto: CreditorDto) {
    return this.batches.upsertCreditor(u, dto);
  }

  @Get('settings')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiQuery({ name: 'companyId' })
  settings(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.batches.getSettings(u, companyId);
  }

  @Post('settings')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_APPROVE)
  updateSettings(@CurrentUser() u: AuthUser, @Body() dto: SettingsDto) {
    return this.batches.updateSettings(u, dto);
  }

  // ── net pay runs ──
  @Get('open-net-pay')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiOperation({ summary: 'Unpaid and failed net pay (re-queue list)' })
  @ApiQuery({ name: 'companyId' })
  openNetPay(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.runs.openNetPay(u, companyId);
  }

  @Get('pay-runs')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiQuery({ name: 'companyId' })
  listRuns(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.runs.list(u, companyId);
  }

  @Post('pay-runs')
  @RequirePermissions(Permission.PAYROLL_MANAGE)
  createRun(@CurrentUser() u: AuthUser, @Body() dto: CreatePayRunDto) {
    return this.runs.create(u, dto);
  }

  @Get('pay-runs/:id')
  @RequirePermissions(Permission.PAYROLL_READ)
  getRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.get(u, id);
  }

  @Post('pay-runs/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_APPROVE)
  approveRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.approve(u, id);
  }

  @Post('pay-runs/:id/release')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_PAY_EXECUTE)
  @ApiOperation({ summary: 'Release to bank / M-PESA; returns the payment file (access is audit-logged)' })
  releaseRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.release(u, id);
  }

  @Get('pay-runs/:id/payment-file')
  @RequirePermissions(Permission.PAYROLL_PAY_EXECUTE)
  paymentFile(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.paymentFile(u, id);
  }

  @Post('pay-runs/:id/results')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_PAY_EXECUTE)
  results(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PayResultsDto) {
    return this.runs.recordResults(u, id, dto);
  }

  @Post('pay-runs/:id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_MANAGE)
  cancelRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.cancel(u, id);
  }

  // ── statutory & third-party remittances ──
  @Get('remittances')
  @RequirePermissions(Permission.PAYROLL_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'creditorId', required: false })
  listRemits(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('creditorId') creditorId?: string) {
    return this.remits.list(u, companyId, creditorId);
  }

  @Post('remittances')
  @RequirePermissions(Permission.PAYROLL_MANAGE)
  createRemit(@CurrentUser() u: AuthUser, @Body() dto: CreatePayrollRemittanceDto) {
    return this.remits.create(u, dto);
  }

  @Get('remittances/:id')
  @RequirePermissions(Permission.PAYROLL_READ)
  getRemit(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.remits.get(u, id);
  }

  @Post('remittances/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_APPROVE)
  approveRemit(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.remits.approve(u, id);
  }

  @Post('remittances/:id/result')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_PAY_EXECUTE)
  remitResult(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RemittanceResultDto) {
    return this.remits.recordResult(u, id, dto);
  }

  @Post('remittances/:id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.PAYROLL_MANAGE)
  cancelRemit(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.remits.cancel(u, id);
  }
}
