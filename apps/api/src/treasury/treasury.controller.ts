import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { RulesService } from './rules.service';
import { ReleaseDocType, ReleaseService } from './release.service';
import { SnapshotsService } from './snapshots.service';
import { LiquidityService } from './liquidity.service';
import { DisbursementService } from './disbursement.service';
import { PettyCashService } from './petty-cash.service';
import { CashierService } from './cashier.service';
import { CountDto, FloatDto, FreezeDto, NoteDto, RequiredNoteDto, RuleProposalDto, VoucherDto } from './dto/treasury.dto';

const RELEASE_DOCS: ReleaseDocType[] = ['AP_PAYMENT_RUN', 'PAYROLL_PAY_RUN'];

@ApiTags('treasury')
@ApiBearerAuth()
@Controller('treasury')
export class TreasuryController {
  constructor(
    private readonly rules: RulesService,
    private readonly release: ReleaseService,
    private readonly snapshots: SnapshotsService,
    private readonly liquidity: LiquidityService,
    private readonly disbursement: DisbursementService,
    private readonly petty: PettyCashService,
    private readonly cashier: CashierService,
  ) {}

  // ── rules table ──
  @Get('rules')
  @ApiOperation({ summary: 'The maintained rules table: each rule, the value in force, facility overrides and every dated version' })
  @ApiQuery({ name: 'companyId' })
  ruleList(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.rules.list(u, companyId);
  }

  @Post('rules')
  @ApiOperation({ summary: 'Propose a new dated value for a rule; it applies once another person approves it' })
  propose(@CurrentUser() u: AuthUser, @Body() dto: RuleProposalDto) {
    return this.rules.propose(u, dto);
  }

  @Post('rules/:id/approve')
  @HttpCode(200)
  approveRule(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.rules.decide(u, id, true, dto.note);
  }

  @Post('rules/:id/reject')
  @HttpCode(200)
  rejectRule(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.rules.decide(u, id, false, dto.note);
  }

  @Post('rules/:id/withdraw')
  @HttpCode(200)
  withdrawRule(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.rules.cancel(u, id);
  }

  // ── signatories ──
  @Get('release-status')
  @ApiOperation({ summary: 'Signatures on a payment run and whether a second signatory is still needed' })
  @ApiQuery({ name: 'docType', enum: RELEASE_DOCS })
  @ApiQuery({ name: 'docId' })
  releaseStatus(@CurrentUser() u: AuthUser, @Query('docType') docType: string, @Query('docId', ParseUUIDPipe) docId: string) {
    if (!RELEASE_DOCS.includes(docType as ReleaseDocType)) throw new DomainError('VALIDATION', `docType must be one of ${RELEASE_DOCS.join(', ')}`, 422);
    return this.release.docStatus(u, docType as ReleaseDocType, docId);
  }

  // ── forecast snapshots and accuracy ──
  @Get('snapshots')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  snapshotList(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.snapshots.snapshots(u, companyId);
  }

  @Post('snapshots')
  @ApiOperation({ summary: 'Freeze the 13-week forecast for a week now (the worker does this every Monday)' })
  freeze(@CurrentUser() u: AuthUser, @Body() dto: FreezeDto) {
    return this.snapshots.freezeNow(u, dto.companyId, dto.asOf);
  }

  @Get('forecast-accuracy')
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'Forecast accuracy (KPI 4.1) by week and month: week-1 forecast closing cash against actual closing cash' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  accuracy(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('from') from?: string, @Query('to') to?: string) {
    return this.snapshots.accuracy(u, companyId, from || undefined, to || undefined);
  }

  // ── liquidity and disbursement planning ──
  @Get('liquidity')
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'Cash by account and currency, committed outflows over 13 weeks, runway in days and runs awaiting release' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  liquidityView(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string) {
    return this.liquidity.view(u, companyId, asOf || undefined);
  }

  @Get('payment-plan')
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'Weekly payment-priority list: statutory, salaries, doctors, suppliers, against cash available' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'from', required: false, description: 'First day of the week; defaults to today' })
  paymentPlan(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('from') from?: string) {
    return this.disbursement.plan(u, companyId, from || undefined);
  }

  @Get('payables-pack')
  @RequirePermissions(Permission.AP_READ)
  @ApiOperation({ summary: 'Payables meeting pack: match exceptions, goods received not invoiced, invoices on hold or disputed' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  payablesPack(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string) {
    return this.disbursement.payablesPack(u, companyId, asOf || undefined);
  }

  // ── petty cash ──
  @Get('petty-cash/floats')
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  floats(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.petty.floats(u, companyId);
  }

  @Get('petty-cash/custodians')
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'People who may hold a float: active users with cash:manage for the company or the facility' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'facilityId', required: false })
  custodians(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('facilityId') facilityId?: string) {
    return this.petty.custodians(u, companyId, facilityId || undefined);
  }

  @Get('petty-cash/floats/:id')
  @RequirePermissions(Permission.CASH_READ)
  float(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.petty.float(u, id);
  }

  @Post('petty-cash/floats')
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Set up an imprest float for a facility; funded from the bank once another person approves' })
  createFloat(@CurrentUser() u: AuthUser, @Body() dto: FloatDto) {
    return this.petty.createFloat(u, dto);
  }

  @Post('petty-cash/floats/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_APPROVE)
  approveFloat(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.petty.decideFloat(u, id, true, dto.note);
  }

  @Post('petty-cash/floats/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_APPROVE)
  rejectFloat(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.petty.decideFloat(u, id, false, dto.note);
  }

  @Post('petty-cash/floats/:id/vouchers')
  @ApiOperation({ summary: 'Record a petty cash voucher (the custodian); above the approval threshold it waits for approval' })
  voucher(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: VoucherDto) {
    return this.petty.createVoucher(u, id, dto);
  }

  @Post('petty-cash/vouchers/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_APPROVE)
  approveVoucher(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.petty.decideVoucher(u, id, true, dto.note);
  }

  @Post('petty-cash/vouchers/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_APPROVE)
  rejectVoucher(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.petty.decideVoucher(u, id, false, dto.note);
  }

  @Post('petty-cash/floats/:id/replenish')
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Prepare a replenishment of the approved vouchers; posts to the ledger once another person approves' })
  replenish(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.petty.prepareReplenishment(u, id);
  }

  @Post('petty-cash/replenishments/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_APPROVE)
  approveReplenishment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.petty.decideReplenishment(u, id, true, dto.note);
  }

  @Post('petty-cash/replenishments/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_APPROVE)
  rejectReplenishment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.petty.decideReplenishment(u, id, false, dto.note);
  }

  @Post('petty-cash/floats/:id/counts')
  @ApiOperation({ summary: 'Record a cash count sheet: notes and coins counted against imprest less approved vouchers' })
  count(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CountDto) {
    return this.petty.count(u, id, dto);
  }

  // ── cashier sessions and tills ──
  @Get('cashier-sessions')
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'Cashier sessions from CliniTrack compared with receipts in FinTrack; shortages and overages listed' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'facilityId', required: false })
  @ApiQuery({ name: 'exceptionsOnly', required: false })
  sessions(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('from') from?: string, @Query('to') to?: string, @Query('facilityId') facilityId?: string, @Query('exceptionsOnly') exceptionsOnly?: string) {
    return this.cashier.list(u, { companyId, from: from || undefined, to: to || undefined, facilityId: facilityId || undefined, exceptionsOnly: exceptionsOnly === 'true' });
  }

  @Post('cashier-sessions/:id/review')
  @HttpCode(200)
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Mark a cashier session reviewed, with what was found' })
  reviewSession(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RequiredNoteDto) {
    return this.cashier.review(u, id, dto.note);
  }

  @Get('tills')
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'M-PESA and card till balancing by facility and day: counted, receipts and bank or till statement' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'from' })
  @ApiQuery({ name: 'to' })
  @ApiQuery({ name: 'facilityId', required: false })
  tills(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('from') from: string, @Query('to') to: string, @Query('facilityId') facilityId?: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(to ?? '')) throw new DomainError('VALIDATION', 'from and to are required dates (YYYY-MM-DD)', 422);
    return this.cashier.tills(u, { companyId, from, to, facilityId: facilityId || undefined });
  }
}
