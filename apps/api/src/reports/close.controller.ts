import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { AccrualsService } from '../ap/accruals.service';
import { CloseService } from './close.service';
import { AccrualPrepareDto, AccrualRejectDto, CloseRevokeDto, CloseSignoffDto } from './dto/reports.dto';

@ApiTags('close')
@ApiBearerAuth()
@Controller('close')
export class CloseController {
  constructor(private readonly close: CloseService, private readonly accruals: AccrualsService) {}

  @Get('periods/:id/checklist')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiOperation({ summary: 'Month-end close checklist for a period, measured live; soft-close and lock need every item to pass or be signed off' })
  checklist(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.close.checklist(u, id);
  }

  @Post('periods/:id/signoffs')
  @HttpCode(201)
  @RequirePermissions(Permission.PERIOD_MANAGE)
  @ApiOperation({ summary: "Finance controller signs off a checklist item's current exception with a reason; lapses if the figures change" })
  signOff(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CloseSignoffDto) {
    return this.close.signOff(u, id, dto);
  }

  @Post('signoffs/:id/revoke')
  @HttpCode(200)
  @RequirePermissions(Permission.PERIOD_MANAGE)
  @ApiOperation({ summary: 'Withdraw a sign-off' })
  revoke(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CloseRevokeDto) {
    return this.close.revoke(u, id, dto.reason);
  }

  // ── received-not-invoiced accruals ──

  @Get('accruals/preview')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiOperation({ summary: 'PO lines received (net of returns) but not invoiced at the period end, valued at the PO price net of VAT' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'periodId' })
  preview(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('periodId', ParseUUIDPipe) periodId: string) {
    return this.accruals.preview(u, companyId, periodId);
  }

  @Get('accruals')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiQuery({ name: 'companyId' })
  list(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.accruals.list(u, companyId);
  }

  @Get('accruals/:id')
  @RequirePermissions(Permission.LEDGER_READ)
  get(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.accruals.get(u, id);
  }

  @Post('accruals')
  @HttpCode(201)
  @RequirePermissions(Permission.JOURNAL_CREATE)
  @ApiOperation({ summary: 'Prepare the received-not-invoiced accrual for a period (one live run per period)' })
  prepare(@CurrentUser() u: AuthUser, @Body() dto: AccrualPrepareDto) {
    return this.accruals.prepare(u, dto);
  }

  @Post('accruals/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.JOURNAL_APPROVE)
  @ApiOperation({ summary: 'Approve (not the preparer): re-checks the figures, posts at the period end and reverses the next day' })
  approve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.accruals.approve(u, id);
  }

  @Post('accruals/:id/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject (approver) or cancel (preparer) a waiting accrual' })
  reject(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AccrualRejectDto) {
    return this.accruals.reject(u, id, dto.reason);
  }
}
