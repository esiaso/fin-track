import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Permission, toCsv } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { CatalogueService, IMPORT_COLUMNS } from './catalogue.service';
import { TariffChangesService } from './changes.service';
import { TariffSyncService } from './price-sync.service';
import { TariffReviewsService } from './reviews.service';
import { PriceCheckService } from './price-check.service';
import {
  ChangeLineDto, ChangeRequestDto, DecisionDto, ExceptionResolveDto, ItemCostsDto, NoteDto, ReviewCompleteDto, ScheduleDto, ScheduleUpdateDto, ServiceDto, StaffRateDto, TariffImportDto,
} from './dto/tariff.dto';

/** Increment 25: the chargemaster, approved prices, price change requests, reviews and billed price exceptions. */
@ApiTags('tariff')
@ApiBearerAuth()
@Controller('tariff')
export class TariffController {
  constructor(
    private readonly catalogue: CatalogueService,
    private readonly changes: TariffChangesService,
    private readonly reviews: TariffReviewsService,
    private readonly checks: PriceCheckService,
    private readonly sync: TariffSyncService,
  ) {}

  // ── chargemaster ──
  @Get('services')
  @RequirePermissions(Permission.TARIFF_READ)
  @ApiOperation({ summary: 'Chargemaster services with the cash price in force today and the next approved change' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'category', required: false })
  @ApiQuery({ name: 'active', required: false, enum: ['true', 'false'] })
  services(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('search') search?: string, @Query('category') category?: string, @Query('active') active?: string) {
    return this.catalogue.services(u, companyId, { search, category, active });
  }

  @Get('services/:id')
  @RequirePermissions(Permission.TARIFF_READ)
  @ApiOperation({ summary: 'A service with its package components and every price version by payer and scheme' })
  service(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.catalogue.service(u, id);
  }

  @Post('services')
  @RequirePermissions(Permission.TARIFF_MANAGE)
  @ApiOperation({ summary: 'Add or update a service by code (services normally arrive from CliniTrack)' })
  saveService(@CurrentUser() u: AuthUser, @Body() dto: ServiceDto) {
    return this.catalogue.saveService(u, dto.companyId, dto);
  }

  @Get('price')
  @RequirePermissions(Permission.TARIFF_READ)
  @ApiOperation({ summary: 'The approved price for a service, payer and scheme on a date (scheme, else payer, else cash)' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'serviceCode' })
  @ApiQuery({ name: 'payerId', required: false })
  @ApiQuery({ name: 'schemeCode', required: false })
  @ApiQuery({ name: 'date', required: false })
  price(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('serviceCode') serviceCode: string, @Query('payerId') payerId?: string, @Query('schemeCode') schemeCode?: string, @Query('date') date?: string) {
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new DomainError('VALIDATION', 'date must be YYYY-MM-DD', 400);
    return this.catalogue.lookup(u, { companyId, serviceCode, payerId: payerId || null, schemeCode: schemeCode || null, date });
  }

  @Get('imports/template')
  @RequirePermissions(Permission.TARIFF_READ)
  @ApiProduces('text/csv')
  @ApiQuery({ name: 'kind', enum: ['SERVICES', 'ITEM_COSTS'] })
  template(@Query('kind') kind: string, @Res() res: Response) {
    if (kind !== 'SERVICES' && kind !== 'ITEM_COSTS') throw new DomainError('VALIDATION', 'kind must be SERVICES or ITEM_COSTS', 400);
    const cols = IMPORT_COLUMNS[kind];
    const body = toCsv([cols.map((c) => c.key), cols.map((c) => c.example)]);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${kind === 'SERVICES' ? 'chargemaster' : 'item-costs'}-template.csv"`);
    res.end(body);
  }

  @Post('imports')
  @RequirePermissions(Permission.TARIFF_MANAGE)
  @ApiOperation({ summary: 'Import the chargemaster or the item cost list from CSV or Excel; every row is checked before anything is saved' })
  importFile(@CurrentUser() u: AuthUser, @Body() dto: TariffImportDto) {
    return this.catalogue.importFile(u, dto);
  }

  // ── costs ──
  @Get('item-costs')
  @RequirePermissions(Permission.TARIFF_READ)
  @ApiQuery({ name: 'companyId' })
  itemCosts(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.catalogue.itemCosts(u, companyId);
  }

  @Post('item-costs')
  @RequirePermissions(Permission.TARIFF_MANAGE)
  @ApiOperation({ summary: 'Add item cost versions; earlier versions stay' })
  addItemCosts(@CurrentUser() u: AuthUser, @Body() dto: ItemCostsDto) {
    return this.catalogue.addItemCosts(u, dto.companyId, dto.rows);
  }

  @Get('staff-rates')
  @RequirePermissions(Permission.TARIFF_READ)
  @ApiQuery({ name: 'companyId' })
  staffRates(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.catalogue.staffRates(u, companyId);
  }

  @Post('staff-rates')
  @RequirePermissions(Permission.TARIFF_MANAGE)
  @ApiOperation({ summary: 'Propose an hourly staff cost rate for a cadre; another person approves it' })
  proposeRate(@CurrentUser() u: AuthUser, @Body() dto: StaffRateDto) {
    return this.catalogue.proposeStaffRate(u, dto);
  }

  @Post('staff-rates/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.TARIFF_APPROVE)
  approveRate(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.catalogue.decideStaffRate(u, id, true);
  }

  @Post('staff-rates/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.TARIFF_APPROVE)
  rejectRate(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.catalogue.decideStaffRate(u, id, false);
  }

  // ── change requests ──
  @Get('changes')
  @RequirePermissions(Permission.TARIFF_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false, enum: ['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'WITHDRAWN'] })
  listChanges(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string) {
    if (status && !['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'WITHDRAWN'].includes(status)) throw new DomainError('VALIDATION', 'Unknown status', 400);
    return this.changes.list(u, companyId, status);
  }

  @Post('changes')
  @RequirePermissions(Permission.TARIFF_MANAGE)
  @ApiOperation({ summary: 'Start a price change request (draft)' })
  createChange(@CurrentUser() u: AuthUser, @Body() dto: ChangeRequestDto) {
    return this.changes.create(u, dto);
  }

  @Get('changes/:id')
  @RequirePermissions(Permission.TARIFF_READ)
  @ApiOperation({ summary: 'A change request with each line’s current and proposed price, direct cost and margin, and the committee decisions' })
  getChange(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.changes.get(u, id);
  }

  @Post('changes/:id/lines')
  @RequirePermissions(Permission.TARIFF_MANAGE)
  @ApiOperation({ summary: 'Add a service price (cash, payer or payer and scheme) with its direct costs' })
  addLine(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ChangeLineDto) {
    return this.changes.addLine(u, id, dto);
  }

  @Delete('changes/lines/:lineId')
  @RequirePermissions(Permission.TARIFF_MANAGE)
  removeLine(@CurrentUser() u: AuthUser, @Param('lineId', ParseUUIDPipe) lineId: string) {
    return this.changes.removeLine(u, lineId);
  }

  @Post('changes/:id/submit')
  @HttpCode(200)
  @RequirePermissions(Permission.TARIFF_MANAGE)
  @ApiOperation({ summary: 'Send the draft to the Tariff Committee' })
  submit(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.changes.submit(u, id);
  }

  @Post('changes/:id/withdraw')
  @HttpCode(200)
  @RequirePermissions(Permission.TARIFF_READ)
  withdraw(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NoteDto) {
    return this.changes.withdraw(u, id, dto.note);
  }

  @Post('changes/:id/resend')
  @HttpCode(200)
  @RequirePermissions(Permission.TARIFF_MANAGE)
  @ApiOperation({ summary: 'Send an approved change that CliniTrack refused to it again' })
  resend(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.sync.retry(u, id);
  }

  @Post('changes/:id/decide')
  @HttpCode(200)
  @RequirePermissions(Permission.TARIFF_APPROVE)
  @ApiOperation({ summary: 'A committee member approves or rejects; the last required approval writes the prices and publishes them to CliniTrack' })
  decide(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.changes.decide(u, id, dto.decision, dto.note);
  }

  // ── reviews ──
  @Get('reviews')
  @RequirePermissions(Permission.TARIFF_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'year', required: false })
  listReviews(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('year') year?: string) {
    return this.reviews.list(u, companyId, year);
  }

  @Post('reviews/schedules')
  @RequirePermissions(Permission.TARIFF_MANAGE)
  createSchedule(@CurrentUser() u: AuthUser, @Body() dto: ScheduleDto) {
    return this.reviews.createSchedule(u, dto);
  }

  @Patch('reviews/schedules/:id')
  @RequirePermissions(Permission.TARIFF_MANAGE)
  updateSchedule(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ScheduleUpdateDto) {
    return this.reviews.updateSchedule(u, id, dto);
  }

  @Post('reviews/:id/complete')
  @HttpCode(200)
  @RequirePermissions(Permission.TARIFF_MANAGE)
  completeReview(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReviewCompleteDto) {
    return this.reviews.complete(u, id, dto);
  }

  // ── billed price exceptions ──
  @Get('exceptions')
  @RequirePermissions(Permission.TARIFF_READ)
  @ApiOperation({ summary: 'CliniTrack invoice lines billed at a price that differs from the approved tariff' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false, enum: ['OPEN', 'CORRECTED', 'ACCEPTED'] })
  @ApiQuery({ name: 'result', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'facilityId', required: false })
  exceptions(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string, @Query('result') result?: string, @Query('from') from?: string, @Query('to') to?: string, @Query('facilityId') facilityId?: string) {
    for (const x of [from, to]) if (x && !/^\d{4}-\d{2}-\d{2}$/.test(x)) throw new DomainError('VALIDATION', 'Dates must be YYYY-MM-DD', 400);
    return this.checks.list(u, companyId, { status, result, from, to, facilityId: facilityId || undefined });
  }

  @Post('exceptions/:id/resolve')
  @HttpCode(200)
  @RequirePermissions(Permission.TARIFF_MANAGE)
  resolve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ExceptionResolveDto) {
    return this.checks.resolve(u, id, dto);
  }
}
