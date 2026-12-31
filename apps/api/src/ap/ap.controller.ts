import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { ApService } from './ap.service';
import { PaymentsService } from './payments.service';
import { ApplyPrepaymentDto, ControlDto, CreatePrepaymentDto, CreateRunDto, DecisionDto, ItemResultDto, NoteDto, RetentionReleaseDto } from './dto/ap.dto';
import { PrepaymentsService } from './prepayments.service';
import { ReturnsService } from './returns.service';
import { paging } from '../common/paging';

const today = () => new Date().toISOString().slice(0, 10);

@ApiTags('accounts-payable')
@ApiBearerAuth()
@Controller('ap')
export class ApController {
  constructor(
    private readonly ap: ApService,
    private readonly payments: PaymentsService,
    private readonly prepayments: PrepaymentsService,
    private readonly returns: ReturnsService,
  ) {}

  @Get('suppliers')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'companyId' })
  suppliers(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.ap.suppliers(u, companyId);
  }

  @Get('suppliers/:id/statement')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  statement(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('from') from?: string, @Query('to') to?: string) {
    return this.ap.statement(u, id, from, to);
  }

  @Get('invoices')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'matchStatus', required: false })
  @ApiQuery({ name: 'supplierId', required: false })
  @ApiQuery({ name: 'take', required: false, description: 'Rows per page, at most 200' })
  @ApiQuery({ name: 'skip', required: false, description: 'Rows to pass over' })
  invoices(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string, @Query('matchStatus') matchStatus?: string, @Query('supplierId') supplierId?: string, @Query('take') take?: string, @Query('skip') skip?: string) {
    return this.ap.list(u, { companyId, status, matchStatus, supplierId, ...paging(take, skip, 100) });
  }

  @Get('invoices/:id')
  @RequirePermissions(Permission.AP_READ)
  invoice(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.ap.get(u, id);
  }

  @Post('invoices/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_APPROVE)
  @ApiOperation({ summary: 'Approve and post an invoice whose match exceptions were overridden (approver must differ from overrider)' })
  approve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.ap.approve(u, id);
  }

  @Post('invoices/:id/control')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_READ)
  @ApiOperation({ summary: 'Place on hold / dispute (ap:manage) or release (ap:approve)' })
  control(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ControlDto) {
    return this.ap.setControl(u, id, dto.state, dto.reason);
  }

  @Get('exceptions')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  exceptions(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string) {
    return this.ap.exceptions(u, companyId, status ?? 'OPEN');
  }

  @Post('exceptions/:id/override')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_APPROVE)
  override(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.ap.overrideException(u, id, dto.note);
  }

  @Get('due')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  due(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string) {
    return this.ap.due(u, companyId, asOf ?? today());
  }

  @Get('ageing')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  ageing(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string) {
    return this.ap.ageing(u, companyId, asOf ?? today());
  }

  @Get('reconciliation')
  @RequirePermissions(Permission.AP_READ)
  @ApiOperation({ summary: 'AP control and supplier advances: GL balance vs the sub-ledger, per currency' })
  @ApiQuery({ name: 'companyId' })
  reconciliation(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.ap.reconciliation(u, companyId);
  }

  @Get('payment-runs')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'companyId' })
  runs(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.payments.list(u, companyId);
  }

  @Get('payment-runs/:id')
  @RequirePermissions(Permission.AP_READ)
  run(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.get(u, id);
  }

  @Post('payment-runs')
  @RequirePermissions(Permission.AP_MANAGE)
  createRun(@CurrentUser() u: AuthUser, @Body() dto: CreateRunDto) {
    return this.payments.create(u, dto);
  }

  @Post('payment-runs/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_APPROVE)
  approveRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.approve(u, id);
  }

  @Post('payment-runs/:id/execute')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_PAY_EXECUTE)
  executeRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.execute(u, id);
  }

  @Post('payment-runs/:id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_MANAGE)
  cancelRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.cancel(u, id);
  }

  @Post('payment-items/:id/result')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_PAY_EXECUTE)
  @ApiOperation({ summary: 'Record bank / M-PESA result for a payment item (idempotent)' })
  result(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ItemResultDto) {
    return this.payments.recordResult(u, id, dto);
  }

  // ───────────── prepayments (Increment 17) ─────────────

  @Get('prepayments')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'supplierId', required: false })
  @ApiQuery({ name: 'status', required: false })
  prepaymentList(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('supplierId') supplierId?: string, @Query('status') status?: string) {
    return this.prepayments.list(u, companyId, { supplierId, status });
  }

  @Get('prepayments/:id')
  @RequirePermissions(Permission.AP_READ)
  prepayment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.prepayments.get(u, id);
  }

  @Post('prepayments')
  @RequirePermissions(Permission.AP_MANAGE)
  @ApiOperation({ summary: 'Raise a supplier prepayment (deposit); a different person approves it' })
  createPrepayment(@CurrentUser() u: AuthUser, @Body() dto: CreatePrepaymentDto) {
    return this.prepayments.create(u, dto);
  }

  @Post('prepayments/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_APPROVE)
  @ApiOperation({ summary: 'Approve and post a prepayment (DR Supplier advances / CR AP control); it can then be paid in a payment run' })
  approvePrepayment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.prepayments.approve(u, id);
  }

  @Post('prepayments/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_APPROVE)
  rejectPrepayment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.prepayments.reject(u, id, dto.note);
  }

  @Post('prepayments/:id/apply')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_MANAGE)
  @ApiOperation({ summary: 'Apply a paid prepayment to an invoice of the same supplier and currency' })
  applyPrepayment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ApplyPrepaymentDto) {
    return this.prepayments.apply(u, id, dto);
  }

  @Post('prepayment-applications/:id/undo')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_APPROVE)
  undoApplication(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.prepayments.unapply(u, id, dto.note);
  }

  @Get('invoices/:id/available-prepayments')
  @RequirePermissions(Permission.AP_READ)
  availablePrepayments(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.prepayments.availableFor(u, id);
  }

  // ───────────── retention release ─────────────

  @Get('retention')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'companyId' })
  retentionHeld(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.prepayments.retentionHeld(u, companyId);
  }

  @Get('retention-releases')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  retentionReleases(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string) {
    return this.prepayments.retentionReleases(u, companyId, status);
  }

  @Post('invoices/:id/retention-releases')
  @RequirePermissions(Permission.AP_MANAGE)
  @ApiOperation({ summary: 'Ask to release retention held on an invoice; a different person decides' })
  requestRelease(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RetentionReleaseDto) {
    return this.prepayments.requestRetentionRelease(u, id, dto);
  }

  @Post('retention-releases/:id/decide')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_APPROVE)
  decideRelease(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.prepayments.decideRetentionRelease(u, id, dto.decision, dto.note);
  }

  // ───────────── purchase returns ─────────────

  @Get('returns')
  @RequirePermissions(Permission.AP_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  returnList(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string) {
    return this.returns.list(u, companyId, status);
  }

  @Post('returns/:id/close')
  @HttpCode(200)
  @RequirePermissions(Permission.AP_APPROVE)
  @ApiOperation({ summary: 'Close a return without a supplier credit note (reason required); lifts its payment holds' })
  closeReturn(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.returns.close(u, id, dto.note);
  }
}
