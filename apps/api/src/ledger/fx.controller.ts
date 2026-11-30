import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsString, IsUUID, Length, Matches } from 'class-validator';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { FxRatesService } from './fx-rates.service';
import { FxRevaluationService } from './fx-revaluation.service';

export class CreateFxRateDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'USD' }) @Matches(/^[A-Za-z]{3}$/) currency!: string;
  @ApiProperty({ example: '2026-11-30' }) @IsDateString({ strict: true }) rateDate!: string;
  @ApiProperty({ example: '129.2500', description: 'Base-currency units for one unit of the currency' }) @Matches(/^\d{1,10}(\.\d{1,10})?$/) rate!: string;
}

export class ImportFxRatesDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ description: 'CSV with a date, a currency and a rate (or mean) column, e.g. the CBK indicative rates download' }) @IsString() @Length(10, 2_000_000) csv!: string;
}

export class ApproveFxRatesDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID('all', { each: true }) ids!: string[];
}

export class ReasonDto {
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class PrepareRevaluationDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: '2026-11-30' }) @IsDateString({ strict: true }) asOfDate!: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

@ApiTags('fx')
@ApiBearerAuth()
@Controller('fx')
export class FxController {
  constructor(
    private readonly rates: FxRatesService,
    private readonly reval: FxRevaluationService,
  ) {}

  @Get('rates')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'currency', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  listRates(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('currency') currency?: string, @Query('status') status?: string, @Query('from') from?: string, @Query('to') to?: string) {
    return this.rates.list(u, { companyId, currency, status, from, to });
  }

  @Get('rates/latest')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiQuery({ name: 'companyId' })
  latest(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.rates.latest(u, companyId);
  }

  @Get('rates/lookup')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiOperation({ summary: 'The rate a posting in this currency on this date would use' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'currency' })
  @ApiQuery({ name: 'date' })
  async lookup(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('currency') currency: string, @Query('date') date: string) {
    if (!DATE.test(date ?? '') || !/^[A-Za-z]{3}$/.test(currency ?? '')) throw new DomainError('VALIDATION', 'currency (ISO code) and date (YYYY-MM-DD) are required', 400);
    return this.rates.lookup(u, companyId, currency, date);
  }

  @Post('rates')
  @RequirePermissions(Permission.FX_MANAGE)
  createRate(@CurrentUser() u: AuthUser, @Body() dto: CreateFxRateDto) {
    return this.rates.create(u, dto);
  }

  @Post('rates/import')
  @RequirePermissions(Permission.FX_MANAGE)
  importRates(@CurrentUser() u: AuthUser, @Body() dto: ImportFxRatesDto) {
    return this.rates.importCsv(u, dto);
  }

  @Post('rates/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.FX_APPROVE)
  approveRates(@CurrentUser() u: AuthUser, @Body() dto: ApproveFxRatesDto) {
    return this.rates.approve(u, dto.companyId, dto.ids);
  }

  @Post('rates/:id/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject (approver) or withdraw (whoever entered it) a pending rate' })
  rejectRate(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.rates.reject(u, id, dto.reason);
  }

  @Get('exposure')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiOperation({ summary: 'Foreign-currency monetary balances at a date and their unrealised difference at the closing rate' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf' })
  exposure(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf: string) {
    if (!DATE.test(asOf ?? '')) throw new DomainError('VALIDATION', 'asOf (YYYY-MM-DD) is required', 400);
    return this.reval.exposure(u, companyId, asOf);
  }

  @Get('revaluations')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiQuery({ name: 'companyId' })
  listRevaluations(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.reval.list(u, companyId);
  }

  @Get('revaluations/:id')
  @RequirePermissions(Permission.LEDGER_READ)
  getRevaluation(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.reval.get(u, id);
  }

  @Post('revaluations')
  @RequirePermissions(Permission.FX_MANAGE)
  prepare(@CurrentUser() u: AuthUser, @Body() dto: PrepareRevaluationDto) {
    return this.reval.prepare(u, dto);
  }

  @Post('revaluations/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.FX_APPROVE)
  approveRevaluation(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.reval.approve(u, id);
  }

  @Post('revaluations/:id/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject (approver) or cancel (preparer) a draft revaluation' })
  rejectRevaluation(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.reval.reject(u, id, dto.reason);
  }
}
