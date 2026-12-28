import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { AuthUser } from '../auth/auth.types';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AssignFindingDto, ConcludeFindingDto, DomainOfficerDto, DraftJournalDto, FindingNoteDto, FindingsQuery, RequestRunDto } from './dto/intelligence.dto';
import { DashboardService } from './dashboard.service';
import { FindingsService } from './findings.service';
import { RunsService } from './runs.service';

/** Finance intelligence (Increment 28). Findings are recommendations: no route here can post, pay, approve or write off. */
@ApiTags('Finance intelligence')
@ApiBearerAuth()
@Controller('intelligence')
export class IntelligenceController {
  constructor(private readonly dashboard: DashboardService, private readonly findings: FindingsService, private readonly runs: RunsService) {}

  @Get('dashboard')
  @RequirePermissions(Permission.INTELLIGENCE_READ)
  @ApiOperation({ summary: 'Performance, cash, budgets, ageing, collections and open findings; sections the caller may not read are null' })
  @ApiQuery({ name: 'month', required: false, example: '2026-11' })
  view(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('month') month?: string) {
    return this.dashboard.view(u, companyId, month);
  }

  @Get('runs')
  @RequirePermissions(Permission.INTELLIGENCE_READ)
  @ApiOperation({ summary: 'Recent analyses with their control totals' })
  listRuns(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.runs.list(u, companyId);
  }

  @Post('runs')
  @HttpCode(202)
  @RequirePermissions(Permission.INTELLIGENCE_MANAGE)
  @ApiOperation({ summary: 'Queue an analysis; the worker runs it' })
  requestRun(@CurrentUser() u: AuthUser, @Body() dto: RequestRunDto) {
    return this.runs.request(u, dto.companyId, dto.asOf);
  }

  @Get('quality')
  @RequirePermissions(Permission.INTELLIGENCE_READ)
  @ApiOperation({ summary: 'How often each rule has been right, from closed findings' })
  quality(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.findings.quality(u, companyId);
  }

  @Get('officers')
  @RequirePermissions(Permission.INTELLIGENCE_READ)
  officers(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.findings.officers(u, companyId);
  }

  @Put('officers')
  @RequirePermissions(Permission.INTELLIGENCE_MANAGE)
  @ApiOperation({ summary: 'Choose who gets new findings of one kind' })
  setOfficer(@CurrentUser() u: AuthUser, @Body() dto: DomainOfficerDto) {
    return this.findings.setOfficer(u, dto.companyId, dto.domain, dto.userId ?? null);
  }

  @Get('findings')
  @RequirePermissions(Permission.INTELLIGENCE_READ)
  list(@CurrentUser() u: AuthUser, @Query() q: FindingsQuery) {
    return this.findings.list(u, q.companyId, q);
  }

  @Get('findings/:id')
  @RequirePermissions(Permission.INTELLIGENCE_READ)
  @ApiOperation({ summary: 'A finding with its evidence, source transactions and history' })
  get(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.findings.get(u, id);
  }

  @Get('findings/:id/candidates')
  @RequirePermissions(Permission.INTELLIGENCE_MANAGE)
  candidates(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.findings.candidates(u, id);
  }

  @Post('findings/:id/assign')
  @HttpCode(200)
  @RequirePermissions(Permission.INTELLIGENCE_INVESTIGATE)
  assign(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AssignFindingDto) {
    return this.findings.assign(u, id, dto.userId, dto.note);
  }

  @Post('findings/:id/start')
  @HttpCode(200)
  @RequirePermissions(Permission.INTELLIGENCE_INVESTIGATE)
  start(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.findings.start(u, id);
  }

  @Post('findings/:id/conclude')
  @HttpCode(200)
  @RequirePermissions(Permission.INTELLIGENCE_INVESTIGATE)
  @ApiOperation({ summary: 'Record the outcome; high and critical findings then wait for a second person' })
  conclude(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ConcludeFindingDto) {
    return this.findings.conclude(u, id, dto.outcome, dto.resolution);
  }

  @Post('findings/:id/accept')
  @HttpCode(200)
  @RequirePermissions(Permission.INTELLIGENCE_MANAGE)
  accept(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FindingNoteDto) {
    return this.findings.review(u, id, true, dto.note);
  }

  @Post('findings/:id/return')
  @HttpCode(200)
  @RequirePermissions(Permission.INTELLIGENCE_MANAGE)
  return(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FindingNoteDto) {
    return this.findings.review(u, id, false, dto.note);
  }

  @Post('findings/:id/comments')
  @HttpCode(200)
  @RequirePermissions(Permission.INTELLIGENCE_INVESTIGATE)
  comment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FindingNoteDto) {
    return this.findings.comment(u, id, dto.note);
  }

  @Post('findings/:id/draft-journal')
  @HttpCode(200)
  @RequirePermissions(Permission.JOURNAL_CREATE)
  @ApiOperation({ summary: 'Turn the proposed correction into a draft journal, which still needs approval and posting by others' })
  draftJournal(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DraftJournalDto) {
    return this.findings.draftJournal(u, id, dto.journalDate);
  }
}
