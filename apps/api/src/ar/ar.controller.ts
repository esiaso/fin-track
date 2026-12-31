import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { ReceivablesService } from './receivables.service';
import { ClaimsService } from './claims.service';
import { ReceiptsService } from './receipts.service';
import { CollectionsService } from './collections.service';
import { ActivityDto, AllocateDto, CreateRemittanceDto, DecisionDto, DisputeDto, PayerDto, PromiseDto, ProvisionRunDto, ReasonDto, ResolveDto, TransferDto, WriteOffDto } from './dto/ar.dto';
import { paging } from '../common/paging';

const today = () => new Date().toISOString().slice(0, 10);
const party = (p?: string) => (p === 'PAYER' || p === 'PATIENT' ? p : undefined);

@ApiTags('receivables')
@ApiBearerAuth()
@Controller('ar')
export class ArController {
  constructor(
    private readonly ar: ReceivablesService,
    private readonly claims: ClaimsService,
    private readonly receipts: ReceiptsService,
    private readonly collections: CollectionsService,
  ) {}

  // ── overview, debtors & reports ──
  @Get('summary')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  summary(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string) {
    return this.ar.summary(u, companyId, asOf ?? today());
  }

  @Get('payers')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  payers(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.ar.payers(u, companyId);
  }

  @Post('payers')
  @RequirePermissions(Permission.AR_APPROVE)
  @ApiOperation({ summary: 'Create or update a payer (master data, ar:approve)' })
  upsertPayer(@CurrentUser() u: AuthUser, @Body() dto: PayerDto) {
    return this.ar.upsertPayer(u, dto);
  }

  @Get('ageing')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  @ApiQuery({ name: 'party', required: false, enum: ['PAYER', 'PATIENT'] })
  ageing(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string, @Query('party') p?: string) {
    return this.ar.ageing(u, companyId, asOf ?? today(), party(p));
  }

  @Get('statement')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'payerId', required: false })
  @ApiQuery({ name: 'patientRef', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  statement(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('payerId') payerId?: string, @Query('patientRef') patientRef?: string, @Query('from') from?: string, @Query('to') to?: string) {
    if (!payerId && !patientRef) throw new DomainError('DEBTOR_REQUIRED', 'payerId or patientRef is required');
    return this.ar.statement(u, companyId, payerId ? { party: 'PAYER', payerId } : { party: 'PATIENT', patientRef }, from, to);
  }

  @Get('reconciliation')
  @RequirePermissions(Permission.AR_READ)
  @ApiOperation({ summary: 'AR control and unapplied-receipts accounts: GL vs sub-ledger' })
  @ApiQuery({ name: 'companyId' })
  reconciliation(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.ar.reconciliation(u, companyId);
  }

  // ── invoices & items ──
  @Get('invoices')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'payerId', required: false })
  @ApiQuery({ name: 'patientRef', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'take', required: false, description: 'Rows per page, at most 200' })
  @ApiQuery({ name: 'skip', required: false, description: 'Rows to pass over' })
  invoices(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('payerId') payerId?: string, @Query('patientRef') patientRef?: string, @Query('status') status?: string, @Query('search') search?: string, @Query('take') take?: string, @Query('skip') skip?: string) {
    return this.ar.listInvoices(u, { companyId, payerId, patientRef, status, search, ...paging(take, skip, 100) });
  }

  @Get('invoices/:id')
  @RequirePermissions(Permission.AR_READ)
  invoice(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.ar.getInvoice(u, id);
  }

  @Post('invoices/:id/disputes')
  @RequirePermissions(Permission.AR_MANAGE)
  openDispute(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DisputeDto) {
    return this.ar.openDispute(u, id, dto);
  }

  @Post('disputes/:id/resolve')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_MANAGE)
  resolveDispute(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ResolveDto) {
    return this.ar.resolveDispute(u, id, dto.resolution);
  }

  @Post('items/:id/transfer-to-patient')
  @RequirePermissions(Permission.CLAIMS_MANAGE)
  @ApiOperation({ summary: 'Move a payer-rejected share to the patient (limited to the rejected, still-open amount)' })
  transfer(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TransferDto) {
    return this.ar.transferToPatient(u, id, dto);
  }

  // ── claims ──
  @Get('claims')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'payerId', required: false })
  @ApiQuery({ name: 'take', required: false, description: 'Rows per page, at most 200' })
  @ApiQuery({ name: 'skip', required: false, description: 'Rows to pass over' })
  claimList(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string, @Query('payerId') payerId?: string, @Query('take') take?: string, @Query('skip') skip?: string) {
    return this.claims.list(u, { companyId, status, payerId, ...paging(take, skip) });
  }

  @Get('claims/:id')
  @RequirePermissions(Permission.AR_READ)
  claim(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.claims.get(u, id);
  }

  // ── receipts ──
  @Get('remittances')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'party', required: false, enum: ['PAYER', 'PATIENT'] })
  @ApiQuery({ name: 'payerId', required: false })
  @ApiQuery({ name: 'take', required: false, description: 'Rows per page, at most 200' })
  @ApiQuery({ name: 'skip', required: false, description: 'Rows to pass over' })
  remittances(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string, @Query('party') p?: string, @Query('payerId') payerId?: string, @Query('take') take?: string, @Query('skip') skip?: string) {
    return this.receipts.list(u, { companyId, status, party: party(p), payerId, ...paging(take, skip) });
  }

  @Get('remittances/:id')
  @RequirePermissions(Permission.AR_READ)
  remittance(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.receipts.get(u, id);
  }

  @Post('remittances')
  @RequirePermissions(Permission.AR_MANAGE)
  @ApiOperation({ summary: 'Record a payer remittance (posts to unapplied receipts) and auto-match its advice lines' })
  createRemittance(@CurrentUser() u: AuthUser, @Body() dto: CreateRemittanceDto) {
    return this.receipts.createRemittance(u, dto);
  }

  @Post('remittances/:id/auto-match')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_MANAGE)
  autoMatch(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.receipts.autoMatch(u, id);
  }

  @Post('remittances/:id/allocations')
  @RequirePermissions(Permission.AR_MANAGE)
  allocate(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AllocateDto) {
    return this.receipts.allocate(u, id, dto.allocations);
  }

  @Post('allocations/:id/reverse')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_APPROVE)
  reverseAllocation(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.receipts.reverseAllocation(u, id, dto.reason);
  }

  @Get('open-items')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'payerId', required: false })
  @ApiQuery({ name: 'patientRef', required: false })
  openItems(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('payerId') payerId?: string, @Query('patientRef') patientRef?: string) {
    if (!payerId && !patientRef) throw new DomainError('DEBTOR_REQUIRED', 'payerId or patientRef is required');
    return this.ar.openItems(u, companyId, payerId ? { party: 'PAYER', payerId } : { party: 'PATIENT', patientRef });
  }

  // ── collections ──
  @Get('collections/worklist')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  worklist(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string) {
    return this.collections.worklist(u, companyId, asOf ?? today());
  }

  @Get('collections/activities')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'payerId', required: false })
  @ApiQuery({ name: 'patientRef', required: false })
  activities(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('payerId') payerId?: string, @Query('patientRef') patientRef?: string) {
    return this.collections.activities(u, companyId, { payerId, patientRef });
  }

  @Post('collections/activities')
  @RequirePermissions(Permission.AR_MANAGE)
  logActivity(@CurrentUser() u: AuthUser, @Body() dto: ActivityDto) {
    return this.collections.logActivity(u, dto);
  }

  @Get('promises')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'asOf', required: false })
  promises(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string, @Query('asOf') asOf?: string) {
    return this.collections.promises(u, companyId, asOf ?? today(), status);
  }

  @Post('promises')
  @RequirePermissions(Permission.AR_MANAGE)
  createPromise(@CurrentUser() u: AuthUser, @Body() dto: PromiseDto) {
    return this.collections.createPromise(u, dto);
  }

  @Post('promises/:id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_MANAGE)
  cancelPromise(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.collections.cancelPromise(u, id, dto.reason);
  }

  @Get('write-offs')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  writeOffs(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string) {
    return this.collections.writeOffs(u, companyId, status);
  }

  @Post('write-offs')
  @RequirePermissions(Permission.AR_MANAGE)
  requestWriteOff(@CurrentUser() u: AuthUser, @Body() dto: WriteOffDto) {
    return this.collections.requestWriteOff(u, dto.itemId, dto.amount, dto.reason);
  }

  @Post('write-offs/:id/decide')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_APPROVE)
  @ApiOperation({ summary: 'Approve (posts against the allowance) or reject a write-off; approver must differ from requester' })
  decideWriteOff(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.collections.decideWriteOff(u, id, dto.approve, dto.note);
  }

  @Get('provisions/rates')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  rates(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.collections.provisionRates(u, companyId);
  }

  @Get('provisions/runs')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  provisionRuns(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.collections.provisionRuns(u, companyId);
  }

  @Post('provisions/runs')
  @RequirePermissions(Permission.AR_MANAGE)
  createProvisionRun(@CurrentUser() u: AuthUser, @Body() dto: ProvisionRunDto) {
    return this.collections.createProvisionRun(u, dto.companyId, dto.asOf);
  }

  @Post('provisions/runs/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_APPROVE)
  approveProvisionRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.collections.approveProvisionRun(u, id);
  }

  @Post('provisions/runs/:id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_MANAGE)
  cancelProvisionRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.collections.cancelProvisionRun(u, id);
  }
}
