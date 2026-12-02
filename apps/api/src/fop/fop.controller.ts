import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { FopService } from './fop.service';
import { FopCompanyDto, FopDecisionDto, FopDefaultsDto, FopEndOwnerDto, FopOwnerDto, FopTargetDto } from './dto/fop.dto';

const optUuid = (v?: string) => (v ? v : undefined);

@ApiTags('fop')
@ApiBearerAuth()
@Controller('fop')
export class FopController {
  constructor(private readonly fop: FopService) {}

  @Get('catalogue')
  @RequirePermissions(Permission.FOP_READ)
  @ApiOperation({ summary: 'The 24 finance operations KPIs: formula, numerator, denominator, exclusions, frequency, default target and owner role' })
  catalogue() {
    return this.fop.catalogue();
  }

  @Get('register')
  @RequirePermissions(Permission.FOP_READ)
  @ApiOperation({ summary: 'One line per KPI the caller may see: current and last period, red/amber/green, owner and trend' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'facilityId', required: false })
  register(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('facilityId') facilityId?: string) {
    return this.fop.register(u, { companyId, facilityId: optUuid(facilityId) });
  }

  @Get('kpis/:code')
  @RequirePermissions(Permission.FOP_READ)
  @ApiOperation({ summary: 'One KPI for a period with the records behind it, 24-period history, owners and targets' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'facilityId', required: false })
  @ApiQuery({ name: 'frequency', required: false })
  @ApiQuery({ name: 'period', required: false, description: 'Period key, e.g. 2026-11, 2026-W48, 2026-Q4' })
  detail(
    @CurrentUser() u: AuthUser,
    @Param('code') code: string,
    @Query('companyId', ParseUUIDPipe) companyId: string,
    @Query('facilityId') facilityId?: string,
    @Query('frequency') frequency?: string,
    @Query('period') period?: string,
  ) {
    return this.fop.detail(u, code, { companyId, facilityId: optUuid(facilityId), frequency, period });
  }

  // ── owners ──
  @Get('owners')
  @RequirePermissions(Permission.FOP_READ)
  @ApiQuery({ name: 'companyId' })
  owners(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.fop.listOwners(u, companyId);
  }

  @Get('owner-candidates')
  @RequirePermissions(Permission.FOP_MANAGE)
  @ApiOperation({ summary: 'Active users holding the KPI owner role' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'kpiCode' })
  ownerCandidates(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('kpiCode') kpiCode: string) {
    return this.fop.ownerCandidates(u, companyId, kpiCode);
  }

  @Post('owners')
  @RequirePermissions(Permission.FOP_MANAGE)
  @ApiOperation({ summary: 'Name the owner of a KPI from a date; the previous owner ends the day before' })
  assignOwner(@CurrentUser() u: AuthUser, @Body() dto: FopOwnerDto) {
    return this.fop.assignOwner(u, dto);
  }

  @Post('owners/:id/end')
  @HttpCode(200)
  @RequirePermissions(Permission.FOP_MANAGE)
  endOwner(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FopEndOwnerDto) {
    return this.fop.endOwner(u, id, dto.effectiveTo);
  }

  // ── targets ──
  @Get('targets')
  @RequirePermissions(Permission.FOP_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  targets(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string) {
    return this.fop.listTargets(u, companyId, status);
  }

  @Post('targets')
  @RequirePermissions(Permission.FOP_MANAGE)
  @ApiOperation({ summary: 'Propose a target and amber band; it applies only once approved by someone else' })
  proposeTarget(@CurrentUser() u: AuthUser, @Body() dto: FopTargetDto) {
    return this.fop.proposeTarget(u, dto);
  }

  @Post('targets/defaults')
  @RequirePermissions(Permission.FOP_MANAGE)
  @ApiOperation({ summary: 'Propose the framework default target for every KPI that has none' })
  proposeDefaults(@CurrentUser() u: AuthUser, @Body() dto: FopDefaultsDto) {
    return this.fop.proposeDefaults(u, dto.companyId, dto.effectiveFrom);
  }

  @Post('targets/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.FOP_APPROVE)
  approveTarget(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FopDecisionDto) {
    return this.fop.decideTarget(u, id, true, dto.note);
  }

  @Post('targets/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.FOP_APPROVE)
  rejectTarget(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FopDecisionDto) {
    return this.fop.decideTarget(u, id, false, dto.note);
  }

  // ── freezing ──
  @Post('freeze')
  @HttpCode(200)
  @RequirePermissions(Permission.FOP_MANAGE)
  @ApiOperation({ summary: 'Freeze results for periods past their grace days now (the worker also does this daily)' })
  freeze(@CurrentUser() u: AuthUser, @Body() dto: FopCompanyDto) {
    return this.fop.freeze(u, dto.companyId);
  }
}
