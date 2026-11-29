import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DoctorsService } from './doctors.service';
import { DoctorEntitlementsService } from './entitlements.service';
import { DoctorAdvancesService } from './advances.service';
import { DoctorSettlementsService } from './settlements.service';
import { DoctorReportsService } from './reports.service';
import { AdvanceDto, AdvanceLimitDto, ContractDto, DoctorDto, EndContractDto, PayAdvanceDto, ReasonDto, SettlementResultsDto, SettlementRunDto, SyncDto } from './dto/doctors.dto';

const today = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${today().slice(0, 7)}-01`;

@ApiTags('doctors')
@ApiBearerAuth()
@Controller('doctors')
export class DoctorsController {
  constructor(
    private readonly doctors: DoctorsService,
    private readonly entitlements: DoctorEntitlementsService,
    private readonly advances: DoctorAdvancesService,
    private readonly runs: DoctorSettlementsService,
    private readonly reports: DoctorReportsService,
  ) {}

  // ── overview & reports ──
  @Get('summary')
  @RequirePermissions(Permission.DOCTORS_READ)
  @ApiOperation({ summary: 'Earned, payable, eligible, disbursed and exposure totals' })
  @ApiQuery({ name: 'companyId' })
  summary(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.reports.summary(u, companyId);
  }

  @Get('positions')
  @RequirePermissions(Permission.DOCTORS_READ)
  @ApiOperation({ summary: 'Per-doctor position: earned, payable, eligible, disbursed, exposure' })
  @ApiQuery({ name: 'companyId' })
  positions(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.reports.positions(u, companyId);
  }

  @Get('reconciliation')
  @RequirePermissions(Permission.DOCTORS_READ)
  @ApiOperation({ summary: 'Doctor fund (2200) and doctor advances (1310): GL vs sub-ledger' })
  @ApiQuery({ name: 'companyId' })
  reconciliation(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.reports.reconciliation(u, companyId);
  }

  @Get('fee-lines')
  @RequirePermissions(Permission.DOCTORS_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'doctorId', required: false })
  @ApiQuery({ name: 'status', required: false, enum: ['OPEN', 'CLOSED', 'REVERSED', 'UNCONTRACTED'] })
  feeLines(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('doctorId') doctorId?: string, @Query('status') status?: string) {
    return this.reports.feeLines(u, companyId, { doctorId, status });
  }

  @Get('syncs')
  @RequirePermissions(Permission.DOCTORS_READ)
  @ApiQuery({ name: 'companyId' })
  syncs(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.reports.syncs(u, companyId);
  }

  @Post('sync')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_MANAGE)
  @ApiOperation({ summary: 'Pull new fee lines from receivables and post entitlement / recovery changes (also runs hourly)' })
  sync(@CurrentUser() u: AuthUser, @Body() dto: SyncDto) {
    return this.entitlements.sync(u, dto.companyId, dto.journalDate);
  }

  // ── advances ──
  @Get('advances')
  @RequirePermissions(Permission.DOCTORS_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'doctorId', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'kind', required: false, enum: ['ADVANCE', 'GUARANTEE'] })
  listAdvances(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('doctorId') doctorId?: string, @Query('status') status?: string, @Query('kind') kind?: string) {
    return this.advances.list(u, companyId, { doctorId, status, kind });
  }

  @Post('advances')
  @RequirePermissions(Permission.DOCTORS_MANAGE)
  @ApiOperation({ summary: 'Request a pre-collection advance (within the approved limit and line capacity)' })
  createAdvance(@CurrentUser() u: AuthUser, @Body() dto: AdvanceDto) {
    return this.advances.create(u, dto);
  }

  @Post('advances/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_APPROVE)
  approveAdvance(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.advances.approve(u, id);
  }

  @Post('advances/:id/pay')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_PAY_EXECUTE)
  payAdvance(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PayAdvanceDto) {
    return this.advances.pay(u, id, dto);
  }

  @Post('advances/:id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_MANAGE)
  cancelAdvance(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.advances.cancel(u, id, dto.reason);
  }

  // ── settlement runs ──
  @Get('settlement-runs')
  @RequirePermissions(Permission.DOCTORS_READ)
  @ApiQuery({ name: 'companyId' })
  listRuns(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.runs.list(u, companyId);
  }

  @Post('settlement-runs')
  @RequirePermissions(Permission.DOCTORS_MANAGE)
  @ApiOperation({ summary: 'Prepare a settlement run from current fund balances and guarantee top-ups' })
  createRun(@CurrentUser() u: AuthUser, @Body() dto: SettlementRunDto) {
    return this.runs.create(u, dto);
  }

  @Get('settlement-runs/:id')
  @RequirePermissions(Permission.DOCTORS_READ)
  getRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.get(u, id);
  }

  @Post('settlement-runs/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_APPROVE)
  approveRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.approve(u, id);
  }

  @Post('settlement-runs/:id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_MANAGE)
  cancelRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.cancel(u, id);
  }

  @Post('settlement-runs/:id/results')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_PAY_EXECUTE)
  @ApiOperation({ summary: 'Record bank results per doctor (paid, failed, or returned)' })
  results(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SettlementResultsDto) {
    return this.runs.recordResults(u, id, dto);
  }

  // ── contracts ──
  @Post('contracts')
  @RequirePermissions(Permission.DOCTORS_MANAGE)
  @ApiOperation({ summary: 'Draft an effective-dated contract (one of the five fee models)' })
  createContract(@CurrentUser() u: AuthUser, @Body() dto: ContractDto) {
    return this.doctors.createContract(u, dto);
  }

  @Post('contracts/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_APPROVE)
  approveContract(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.doctors.approveContract(u, id);
  }

  @Post('contracts/:id/end')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_APPROVE)
  endContract(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: EndContractDto) {
    return this.doctors.endContract(u, id, dto.effectiveTo);
  }

  @Post('contracts/:id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_MANAGE)
  cancelContract(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.doctors.cancelContract(u, id);
  }

  // ── doctors ──
  @Get()
  @RequirePermissions(Permission.DOCTORS_READ)
  @ApiQuery({ name: 'companyId' })
  list(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.doctors.list(u, companyId);
  }

  @Post()
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_MANAGE)
  @ApiOperation({ summary: 'Create or update a doctor (by CliniTrack doctor_ref)' })
  upsert(@CurrentUser() u: AuthUser, @Body() dto: DoctorDto) {
    return this.doctors.upsert(u, dto);
  }

  @Get(':id')
  @RequirePermissions(Permission.DOCTORS_READ)
  get(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.doctors.get(u, id);
  }

  @Get(':id/eligibility')
  @RequirePermissions(Permission.DOCTORS_READ)
  @ApiOperation({ summary: 'Advance eligibility: line capacity, limit and outstanding exposure' })
  eligibility(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.advances.eligibility(u, id);
  }

  @Get(':id/statement')
  @RequirePermissions(Permission.DOCTORS_READ)
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  statement(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.statement(u, id, from ?? monthStart(), to ?? today());
  }

  @Post(':id/advance-limit')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_APPROVE)
  @ApiOperation({ summary: 'Approve the maximum outstanding advance for a doctor' })
  advanceLimit(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AdvanceLimitDto) {
    return this.doctors.setAdvanceLimit(u, id, dto.advanceLimit, dto.reason);
  }

  @Post(':id/payee/reveal')
  @HttpCode(200)
  @RequirePermissions(Permission.DOCTORS_PAY_EXECUTE)
  reveal(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.doctors.revealPayee(u, id);
  }
}
