import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsIn, IsString, Length } from 'class-validator';
import { Permission, UNBILLED_ROOT_CAUSES } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { BillingFeedService } from './billing-feed.service';
import { TimeBarService } from './time-bar.service';
import { StockOutsService } from './stock-outs.service';

export class UnbilledNoteDto {
  @ApiProperty({ enum: UNBILLED_ROOT_CAUSES }) @IsIn(UNBILLED_ROOT_CAUSES) rootCause!: string;
  @ApiProperty({ example: 'Theatre notes not signed; ward clerk following up with the surgeon' }) @IsString() @Length(5, 1000) note!: string;
}

/** Increment 26: reports built on the CliniTrack and SupplyTrack data feeds. */
@ApiTags('feeds')
@ApiBearerAuth()
@Controller('feeds')
export class FeedsController {
  constructor(private readonly billing: BillingFeedService, private readonly timeBar: TimeBarService, private readonly stockOuts: StockOutsService) {}

  @Get('unbilled')
  @RequirePermissions(Permission.AR_READ)
  @ApiOperation({ summary: 'Unbilled services and revenue leakage: rendered versus billed per department, and the services still unbilled' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'from', required: false, description: 'YYYY-MM-DD; default the first of the month' })
  @ApiQuery({ name: 'to', required: false, description: 'YYYY-MM-DD; default today' })
  @ApiQuery({ name: 'facilityId', required: false })
  @ApiQuery({ name: 'status', required: false, enum: ['OPEN', 'CLEARED', 'ALL'] })
  unbilled(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('from') from?: string, @Query('to') to?: string, @Query('facilityId') facilityId?: string, @Query('status') status?: string) {
    return this.billing.report(u, companyId, { from, to, facilityId: facilityId || undefined, status });
  }

  @Post('unbilled/:id/note')
  @RequirePermissions(Permission.AR_MANAGE)
  @ApiOperation({ summary: 'Record why a service was not billed (root cause and note)' })
  note(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UnbilledNoteDto) {
    return this.billing.note(u, id, dto);
  }

  @Get('time-bar')
  @RequirePermissions(Permission.AR_READ)
  @ApiOperation({ summary: 'Claims time bar: unclaimed payer invoices nearing or past the payer\'s submission deadline' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf', required: false })
  @ApiQuery({ name: 'facilityId', required: false })
  @ApiQuery({ name: 'all', required: false, enum: ['true', 'false'], description: 'true lists unclaimed invoices not yet near the deadline too' })
  timeBarList(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf?: string, @Query('facilityId') facilityId?: string, @Query('all') all?: string) {
    return this.timeBar.worklist(u, companyId, { asOf, facilityId: facilityId || undefined, all: all === 'true' });
  }

  @Get('stock-outs')
  @RequirePermissions(Permission.BUDGET_READ)
  @ApiOperation({ summary: 'SupplyTrack monthly stock-out counts for essential items' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'year', required: false })
  @ApiQuery({ name: 'facilityId', required: false })
  stockOutList(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('year') year?: string, @Query('facilityId') facilityId?: string) {
    return this.stockOuts.list(u, companyId, year, facilityId || undefined);
  }
}
