import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { KpisService } from './kpis.service';
import { AppealDecisionDto, AppealDto, AssignmentDto, DecisionNoteDto, EndAssignmentDto, GenerateDto, ReviewDto, TargetSetDto, TargetSetUpdateDto } from './dto/kpi.dto';

@ApiTags('kpis')
@ApiBearerAuth()
@Controller('kpis')
export class KpisController {
  constructor(private readonly kpis: KpisService) {}

  @Get('catalogue')
  @RequirePermissions(Permission.KPI_READ)
  @ApiOperation({ summary: 'KPI definitions per role: numerator, denominator, exclusions, attribution, SLA clock, proposed target and weight' })
  catalogue() {
    return this.kpis.catalogue();
  }

  @Get('people')
  @RequirePermissions(Permission.KPI_READ)
  @ApiQuery({ name: 'companyId' })
  people(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.kpis.people(u, companyId);
  }

  // ── portfolios ──
  @Get('assignments')
  @RequirePermissions(Permission.KPI_READ)
  @ApiOperation({ summary: 'Officer portfolios used to attribute debts and claims' })
  @ApiQuery({ name: 'companyId' })
  assignments(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.kpis.listAssignments(u, companyId);
  }

  @Post('assignments')
  @RequirePermissions(Permission.KPI_MANAGE)
  createAssignment(@CurrentUser() u: AuthUser, @Body() dto: AssignmentDto) {
    return this.kpis.createAssignment(u, dto);
  }

  @Post('assignments/:id/end')
  @HttpCode(200)
  @RequirePermissions(Permission.KPI_MANAGE)
  endAssignment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: EndAssignmentDto) {
    return this.kpis.endAssignment(u, id, dto.effectiveTo);
  }

  // ── targets ──
  @Get('target-sets')
  @RequirePermissions(Permission.KPI_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'role', required: false })
  targetSets(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('role') role?: string) {
    return this.kpis.listTargetSets(u, companyId, role);
  }

  @Post('target-sets')
  @RequirePermissions(Permission.KPI_MANAGE)
  @ApiOperation({ summary: 'Draft targets and weights for a role, facility and period (defaults are proposals that still need approval)' })
  createTargetSet(@CurrentUser() u: AuthUser, @Body() dto: TargetSetDto) {
    return this.kpis.createTargetSet(u, dto);
  }

  @Patch('target-sets/:id')
  @RequirePermissions(Permission.KPI_MANAGE)
  updateTargetSet(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TargetSetUpdateDto) {
    return this.kpis.updateTargetSet(u, id, dto);
  }

  @Post('target-sets/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.KPI_APPROVE)
  @ApiOperation({ summary: 'Approve a draft target set (not by its author)' })
  approveTargetSet(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionNoteDto) {
    return this.kpis.decideTargetSet(u, id, true, dto.note);
  }

  @Post('target-sets/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.KPI_APPROVE)
  rejectTargetSet(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionNoteDto) {
    return this.kpis.decideTargetSet(u, id, false, dto.note);
  }

  // ── scorecards ──
  @Post('scorecards/generate')
  @HttpCode(200)
  @RequirePermissions(Permission.KPI_MANAGE)
  @ApiOperation({ summary: 'Compute draft scorecards for every subject of a role against the approved targets' })
  generate(@CurrentUser() u: AuthUser, @Body() dto: GenerateDto) {
    return this.kpis.generate(u, dto);
  }

  @Get('scorecards')
  @RequirePermissions(Permission.KPI_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'role', required: false })
  @ApiQuery({ name: 'periodFrom', required: false })
  @ApiQuery({ name: 'status', required: false })
  scorecards(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('role') role?: string, @Query('periodFrom') periodFrom?: string, @Query('status') status?: string) {
    return this.kpis.listScorecards(u, { companyId, role, periodFrom, status });
  }

  @Get('scorecards/:id')
  @RequirePermissions(Permission.KPI_READ)
  @ApiOperation({ summary: 'Scorecard with each KPI line, its evidence, appeals and the review history' })
  scorecard(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.kpis.getScorecard(u, id);
  }

  @Post('scorecards/:id/review')
  @HttpCode(200)
  @RequirePermissions(Permission.KPI_MANAGE)
  review(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReviewDto) {
    return this.kpis.review(u, id, dto);
  }

  @Post('scorecards/:id/publish')
  @HttpCode(200)
  @RequirePermissions(Permission.KPI_APPROVE)
  @ApiOperation({ summary: 'Publish a reviewed scorecard (not by the preparer or the person scored); opens the appeal window' })
  publish(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.kpis.publish(u, id);
  }

  @Post('scorecards/:id/appeals')
  @RequirePermissions(Permission.KPI_READ)
  appeal(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AppealDto) {
    return this.kpis.raiseAppeal(u, id, dto);
  }

  @Get('appeals')
  @RequirePermissions(Permission.KPI_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  appeals(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string) {
    return this.kpis.listAppeals(u, companyId, status);
  }

  @Post('appeals/:id/decide')
  @HttpCode(200)
  @RequirePermissions(Permission.KPI_APPROVE)
  decide(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AppealDecisionDto) {
    return this.kpis.decideAppeal(u, id, dto);
  }
}
