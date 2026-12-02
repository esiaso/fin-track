import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { ReportsService } from './reports.service';
import { ClaimToCashService } from './claim-to-cash.service';
import { PacksService } from './packs.service';
import { StatementsService } from './statements.service';
import { PackRunDto, ScheduleDto, ScheduleUpdateDto } from './dto/reports.dto';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const isoOrThrow = (v: string | undefined, name: string) => {
  if (v !== undefined && !ISO.test(v)) throw new DomainError('VALIDATION', `${name} must be YYYY-MM-DD`, 400);
  return v;
};
const send = (res: Response, f: { content: Buffer; contentType: string; fileName: string; sha256?: string }) => {
  res.setHeader('Content-Type', f.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${f.fileName}"`);
  res.setHeader('Content-Length', String(f.content.length));
  res.setHeader('Cache-Control', 'private, no-store');
  if (f.sha256) res.setHeader('X-Content-SHA256', f.sha256);
  res.end(f.content);
};

@ApiTags('reports')
@ApiBearerAuth()
@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService, private readonly c2c: ClaimToCashService, private readonly packs: PacksService, private readonly statements: StatementsService) {}

  @Get('trial-balance')
  @RequirePermissions(Permission.REPORT_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'periodId', required: false })
  @ApiQuery({ name: 'facilityId', required: false })
  trialBalance(
    @CurrentUser() u: AuthUser,
    @Query('companyId', ParseUUIDPipe) companyId: string,
    @Query('periodId') periodId?: string,
    @Query('facilityId') facilityId?: string,
  ) {
    return this.reports.trialBalance(u, { companyId, periodId, facilityId });
  }

  @Get('income-statement')
  @RequirePermissions(Permission.REPORT_READ)
  @ApiOperation({ summary: 'Income statement in base currency for a period (or from/to), optionally for one facility, with a comparative period' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'periodId', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'compareFrom', required: false, description: 'Defaults to the previous period (or month)' })
  @ApiQuery({ name: 'compareTo', required: false })
  @ApiQuery({ name: 'facilityId', required: false })
  incomeStatement(
    @CurrentUser() u: AuthUser,
    @Query('companyId', ParseUUIDPipe) companyId: string,
    @Query('periodId') periodId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('compareFrom') compareFrom?: string,
    @Query('compareTo') compareTo?: string,
    @Query('facilityId') facilityId?: string,
  ) {
    return this.statements.incomeStatement(u, { companyId, periodId: periodId || undefined, from: isoOrThrow(from, 'from'), to: isoOrThrow(to, 'to'), compareFrom: isoOrThrow(compareFrom, 'compareFrom'), compareTo: isoOrThrow(compareTo, 'compareTo'), facilityId: facilityId || undefined });
  }

  @Get('cash-flow')
  @RequirePermissions(Permission.REPORT_READ)
  @ApiOperation({ summary: 'Cash flow statement (indirect method) in base currency for a period (or from/to), with a comparative period; ties to the movement in cash' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'periodId', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'compareFrom', required: false, description: 'Defaults to the previous month (or the same number of days before)' })
  @ApiQuery({ name: 'compareTo', required: false })
  cashFlow(
    @CurrentUser() u: AuthUser,
    @Query('companyId', ParseUUIDPipe) companyId: string,
    @Query('periodId') periodId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('compareFrom') compareFrom?: string,
    @Query('compareTo') compareTo?: string,
  ) {
    return this.statements.cashFlow(u, { companyId, periodId: periodId || undefined, from: isoOrThrow(from, 'from'), to: isoOrThrow(to, 'to'), compareFrom: isoOrThrow(compareFrom, 'compareFrom'), compareTo: isoOrThrow(compareTo, 'compareTo') });
  }

  @Get('cash-flow-classes')
  @RequirePermissions(Permission.REPORT_READ)
  @ApiOperation({ summary: 'The cash flow section of every balance sheet account: its own setting or the one derived from its use' })
  @ApiQuery({ name: 'companyId' })
  cashFlowClasses(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.statements.cashFlowClasses(u, companyId);
  }

  @Get('balance-sheet')
  @RequirePermissions(Permission.REPORT_READ)
  @ApiOperation({ summary: 'Balance sheet in base currency at a date, company-wide, with a comparative date (default: the previous month end)' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf' })
  @ApiQuery({ name: 'compareAsOf', required: false })
  balanceSheet(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf: string, @Query('compareAsOf') compareAsOf?: string) {
    if (!asOf) throw new DomainError('VALIDATION', 'asOf is required', 400);
    return this.statements.balanceSheet(u, { companyId, asOf: isoOrThrow(asOf, 'asOf')!, compareAsOf: isoOrThrow(compareAsOf, 'compareAsOf') });
  }

  @Get('claim-to-cash')
  @RequirePermissions(Permission.AR_READ)
  @ApiOperation({ summary: 'Claim-to-cash funnel for payer invoices dated in the period: billed, claimed, adjudicated, approved, collected, leakage, cycle days, vote-head allocation and doctor share' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'from' })
  @ApiQuery({ name: 'to' })
  @ApiQuery({ name: 'payerId', required: false })
  @ApiQuery({ name: 'facilityId', required: false })
  claimToCash(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('from') from: string, @Query('to') to: string, @Query('payerId') payerId?: string, @Query('facilityId') facilityId?: string) {
    if (!from || !to) throw new DomainError('VALIDATION', 'from and to are required', 400);
    return this.c2c.funnel(u, { companyId, from: isoOrThrow(from, 'from')!, to: isoOrThrow(to, 'to')!, payerId, facilityId });
  }

  // ── packs ──
  @Get('packs/sections')
  @RequirePermissions(Permission.REPORT_READ)
  sections() {
    return this.packs.sections();
  }

  @Post('packs/run')
  @RequirePermissions(Permission.REPORT_READ)
  @ApiOperation({ summary: 'Build a management pack now (PDF or Excel) with your own access; the file is kept for download' })
  run(@CurrentUser() u: AuthUser, @Body() dto: PackRunDto) {
    return this.packs.run(u, dto);
  }

  @Get('export')
  @RequirePermissions(Permission.REPORT_READ)
  @ApiOperation({ summary: 'Download one report section as PDF or Excel without storing it' })
  @ApiProduces('application/pdf', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'section' })
  @ApiQuery({ name: 'format', enum: ['PDF', 'XLSX'] })
  @ApiQuery({ name: 'asOf', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'facilityId', required: false })
  async export(
    @CurrentUser() u: AuthUser,
    @Res() res: Response,
    @Query('companyId', ParseUUIDPipe) companyId: string,
    @Query('section') section: string,
    @Query('format') format: string,
    @Query('asOf') asOf?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('facilityId') facilityId?: string,
  ) {
    send(res, await this.packs.export(u, { companyId, sections: [section], format, asOf: isoOrThrow(asOf, 'asOf'), from: isoOrThrow(from, 'from'), to: isoOrThrow(to, 'to'), facilityId }));
  }

  @Get('runs')
  @RequirePermissions(Permission.REPORT_READ)
  @ApiQuery({ name: 'companyId' })
  runs(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.packs.listRuns(u, companyId);
  }

  @Get('runs/:id/download')
  @RequirePermissions(Permission.REPORT_READ)
  @ApiProduces('application/pdf', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  async download(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    send(res, await this.packs.download(u, id));
  }

  // ── schedules ──
  @Get('schedules')
  @RequirePermissions(Permission.REPORT_READ)
  @ApiQuery({ name: 'companyId' })
  schedules(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.packs.listSchedules(u, companyId);
  }

  @Get('schedules/recipients')
  @RequirePermissions(Permission.REPORT_SCHEDULE)
  @ApiOperation({ summary: 'People who can receive a scheduled pack (active users with report:read in the company)' })
  @ApiQuery({ name: 'companyId' })
  recipients(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.packs.recipients(u, companyId);
  }

  @Post('schedules')
  @RequirePermissions(Permission.REPORT_SCHEDULE)
  @ApiOperation({ summary: 'Schedule a management pack (daily, weekly or monthly at a local time); it runs with the owner\'s access' })
  createSchedule(@CurrentUser() u: AuthUser, @Body() dto: ScheduleDto) {
    return this.packs.createSchedule(u, dto);
  }

  @Patch('schedules/:id')
  @RequirePermissions(Permission.REPORT_SCHEDULE)
  updateSchedule(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ScheduleUpdateDto) {
    return this.packs.updateSchedule(u, id, dto);
  }

  @Post('schedules/:id/run-now')
  @HttpCode(200)
  @RequirePermissions(Permission.REPORT_SCHEDULE)
  runNow(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.packs.runScheduleNow(u, id);
  }
}
