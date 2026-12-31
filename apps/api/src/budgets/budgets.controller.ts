import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { VoteHeadsService } from './vote-heads.service';
import { BudgetsService } from './budgets.service';
import { CommitmentsService } from './commitments.service';
import { AllocationsService } from './allocations.service';
import { BudgetReportsService } from './budget-reports.service';
import { BudgetDto, BudgetLinesDto, CompanyDto, FundsCheckDto, ManualLineDto, MapAccountDto, NoteDto, ReasonDto, ReleaseDto, RevisionDto, RuleDto, VoteHeadDto } from './dto/budgets.dto';
import { paging } from '../common/paging';

@ApiTags('budgets')
@ApiBearerAuth()
@Controller('budgets')
export class BudgetsController {
  constructor(
    private readonly voteHeads: VoteHeadsService,
    private readonly budgets: BudgetsService,
    private readonly commitments: CommitmentsService,
    private readonly allocations: AllocationsService,
    private readonly reports: BudgetReportsService,
  ) {}

  // ── vote heads ──
  @Get('vote-heads')
  @RequirePermissions(Permission.BUDGET_READ)
  @ApiQuery({ name: 'companyId' })
  listVoteHeads(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.voteHeads.list(u, companyId);
  }

  @Post('vote-heads')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_MANAGE)
  @ApiOperation({ summary: 'Create or update a vote head (by code)' })
  upsertVoteHead(@CurrentUser() u: AuthUser, @Body() dto: VoteHeadDto) {
    return this.voteHeads.upsert(u, dto);
  }

  @Post('vote-heads/:id/accounts')
  @RequirePermissions(Permission.BUDGET_MANAGE)
  @ApiOperation({ summary: 'Map a GL expense/asset account to the vote head (actuals and commitments follow the map)' })
  mapAccount(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MapAccountDto) {
    return this.voteHeads.mapAccount(u, id, dto.accountId, dto.facilityId);
  }

  @Delete('vote-head-accounts/:id')
  @RequirePermissions(Permission.BUDGET_MANAGE)
  unmapAccount(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.voteHeads.unmapAccount(u, id);
  }

  // ── budgets & revisions ──
  @Get()
  @RequirePermissions(Permission.BUDGET_READ)
  @ApiQuery({ name: 'companyId' })
  list(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.budgets.list(u, companyId);
  }

  @Post()
  @RequirePermissions(Permission.BUDGET_MANAGE)
  @ApiOperation({ summary: 'Prepare a budget (appropriation per vote head) for a fiscal year' })
  create(@CurrentUser() u: AuthUser, @Body() dto: BudgetDto) {
    return this.budgets.create(u, dto);
  }

  // ── reports (static paths before :id) ──
  @Post('funds-check')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_READ)
  @ApiOperation({ summary: 'Available budget for a proposed spend (by vote head or expense code)' })
  fundsCheck(@CurrentUser() u: AuthUser, @Body() dto: FundsCheckDto) {
    return this.reports.fundsCheck(u, dto);
  }

  // ── commitments ──
  @Get('commitments')
  @RequirePermissions(Permission.BUDGET_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'voteHeadId', required: false, description: 'A vote head id, or UNASSIGNED' })
  @ApiQuery({ name: 'status', required: false, enum: ['OPEN', 'CLOSED', 'CONVERTED', 'CANCELLED'] })
  @ApiQuery({ name: 'source', required: false, enum: ['REQUISITION', 'PO_LINE'] })
  @ApiQuery({ name: 'exceptions', required: false, type: Boolean })
  @ApiQuery({ name: 'take', required: false, description: 'Rows per page, at most 200' })
  @ApiQuery({ name: 'skip', required: false, description: 'Rows to pass over' })
  listCommitments(
    @CurrentUser() u: AuthUser,
    @Query('companyId', ParseUUIDPipe) companyId: string,
    @Query('voteHeadId') voteHeadId?: string,
    @Query('status') status?: string,
    @Query('source') source?: string,
    @Query('exceptions') exceptions?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.commitments.list(u, { companyId, voteHeadId, status, source, exceptions: exceptions === 'true', ...paging(take, skip) });
  }

  @Post('commitments/rebuild')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_MANAGE)
  @ApiOperation({ summary: 'Recompute commitments for every PO of the company (go-live backfill; idempotent)' })
  rebuild(@CurrentUser() u: AuthUser, @Body() dto: CompanyDto) {
    return this.commitments.rebuild(u, dto.companyId);
  }

  @Get('commitments/:id')
  @RequirePermissions(Permission.BUDGET_READ)
  getCommitment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.commitments.get(u, id);
  }

  @Post('commitments/:id/release')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_MANAGE)
  @ApiOperation({ summary: 'Release part of an open commitment that will not be spent' })
  release(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReleaseDto) {
    return this.commitments.release(u, id, dto.amount, dto.reason);
  }

  @Post('commitments/:id/acknowledge')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_APPROVE)
  @ApiOperation({ summary: 'Checker acknowledges a budget exception (over budget, unmapped, no budget, foreign currency)' })
  acknowledge(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.commitments.acknowledge(u, id, dto.note);
  }

  // ── allocation rules & runs ──
  @Get('allocation-rules')
  @RequirePermissions(Permission.BUDGET_READ)
  @ApiQuery({ name: 'companyId' })
  listRules(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.allocations.listRules(u, companyId);
  }

  @Post('allocation-rules')
  @RequirePermissions(Permission.BUDGET_MANAGE)
  @ApiOperation({ summary: 'Percentage, fixed or priority rule; payer and/or service line make it restricted' })
  createRule(@CurrentUser() u: AuthUser, @Body() dto: RuleDto) {
    return this.allocations.createRule(u, dto);
  }

  @Post('allocation-rules/:id/deactivate')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_MANAGE)
  deactivateRule(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.allocations.deactivateRule(u, id, dto.reason);
  }

  @Get('allocation-runs')
  @RequirePermissions(Permission.BUDGET_READ)
  @ApiQuery({ name: 'companyId' })
  listRuns(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.allocations.listRuns(u, companyId);
  }

  @Post('allocation-runs')
  @RequirePermissions(Permission.BUDGET_MANAGE)
  @ApiOperation({ summary: 'Prepare a run over receipts matched to invoices since the last run (memo only, no journal)' })
  prepareRun(@CurrentUser() u: AuthUser, @Body() dto: CompanyDto) {
    return this.allocations.prepare(u, dto.companyId);
  }

  @Get('allocation-runs/:id')
  @RequirePermissions(Permission.BUDGET_READ)
  getRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.allocations.getRun(u, id);
  }

  @Post('allocation-runs/:id/manual-lines')
  @RequirePermissions(Permission.BUDGET_MANAGE)
  @ApiOperation({ summary: 'Assign part of the unallocated remainder to a vote head' })
  addManual(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ManualLineDto) {
    return this.allocations.addManualLine(u, id, dto.voteHeadId, dto.amount, dto.note);
  }

  @Delete('allocation-runs/:id/manual-lines/:lineId')
  @RequirePermissions(Permission.BUDGET_MANAGE)
  removeManual(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('lineId', ParseUUIDPipe) lineId: string) {
    return this.allocations.removeManualLine(u, id, lineId);
  }

  @Post('allocation-runs/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_APPROVE)
  approveRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.allocations.approve(u, id);
  }

  @Post('allocation-runs/:id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_MANAGE)
  cancelRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.allocations.cancel(u, id, dto.reason);
  }

  // ── revisions ──
  @Post('revisions/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_APPROVE)
  approveRevision(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.budgets.approveRevision(u, id);
  }

  @Post('revisions/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_APPROVE)
  rejectRevision(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.budgets.rejectRevision(u, id, dto.reason);
  }

  // ── one budget ──
  @Get(':id')
  @RequirePermissions(Permission.BUDGET_READ)
  get(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.budgets.get(u, id);
  }

  @Put(':id/lines')
  @RequirePermissions(Permission.BUDGET_MANAGE)
  @ApiOperation({ summary: 'Replace the appropriations of a draft budget' })
  replaceLines(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: BudgetLinesDto) {
    return this.budgets.replaceLines(u, id, dto.lines);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_APPROVE)
  @ApiOperation({ summary: 'Approve a draft budget (preparer cannot approve; BUDGET approval limit applies)' })
  approve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.budgets.approve(u, id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_MANAGE)
  cancel(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.budgets.cancel(u, id, dto.reason);
  }

  @Post(':id/close')
  @HttpCode(200)
  @RequirePermissions(Permission.BUDGET_APPROVE)
  close(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.budgets.close(u, id, dto.reason);
  }

  @Post(':id/revisions')
  @RequirePermissions(Permission.BUDGET_MANAGE)
  @ApiOperation({ summary: 'Propose a supplementary, virement (nets to zero) or reduction' })
  createRevision(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RevisionDto) {
    return this.budgets.createRevision(u, id, dto);
  }

  @Get(':id/position')
  @RequirePermissions(Permission.BUDGET_READ)
  @ApiOperation({ summary: 'Budget vs commitment vs actual per vote head, with allocations and bank cash shown separately' })
  position(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.reports.position(u, id);
  }

  @Get(':id/vote-heads/:voteHeadId')
  @RequirePermissions(Permission.BUDGET_READ)
  @ApiOperation({ summary: 'Drill-down: appropriation history, commitments, GL actuals and allocations for one vote head' })
  drill(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('voteHeadId', ParseUUIDPipe) voteHeadId: string) {
    return this.reports.voteHead(u, id, voteHeadId);
  }
}
