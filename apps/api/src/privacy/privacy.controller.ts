import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { PrivacyService } from './privacy.service';
import { CloseRequestDto, DataRequestDto, LegalHoldDto, ReleaseHoldDto, RetentionPolicyDto } from './dto/privacy.dto';
import { paging } from '../common/paging';

@ApiTags('privacy')
@ApiBearerAuth()
@Controller('privacy')
export class PrivacyController {
  constructor(private readonly privacy: PrivacyService) {}

  @Get('inventory')
  @RequirePermissions(Permission.PRIVACY_READ)
  @ApiOperation({ summary: 'Record of processing: personal data held, where, why and how it is protected; retention classes; request deadlines' })
  inventory() {
    return this.privacy.inventory();
  }

  // ── retention ──
  @Get('retention/policies')
  @RequirePermissions(Permission.PRIVACY_READ)
  policies() {
    return this.privacy.policies();
  }

  @Patch('retention/policies/:recordClass')
  @RequirePermissions(Permission.PRIVACY_MANAGE)
  @ApiOperation({ summary: 'Change a retention period (not below the class minimum; audited)' })
  updatePolicy(@CurrentUser() u: AuthUser, @Param('recordClass') recordClass: string, @Body() dto: RetentionPolicyDto) {
    return this.privacy.updatePolicy(u, recordClass, dto);
  }

  @Get('retention/runs')
  @RequirePermissions(Permission.PRIVACY_READ)
  runs(@CurrentUser() u: AuthUser) {
    return this.privacy.runs(u);
  }

  @Post('retention/preview')
  @HttpCode(200)
  @RequirePermissions(Permission.PRIVACY_READ)
  @ApiOperation({ summary: 'Dry run: what the retention sweep would redact, purge or flag today' })
  preview(@CurrentUser() u: AuthUser) {
    return this.privacy.preview(u);
  }

  @Post('retention/run')
  @HttpCode(200)
  @RequirePermissions(Permission.PRIVACY_MANAGE)
  @ApiOperation({ summary: 'Run the retention sweep now (the worker also runs it daily)' })
  run(@CurrentUser() u: AuthUser) {
    return this.privacy.run(u);
  }

  @Get('holds')
  @RequirePermissions(Permission.PRIVACY_READ)
  holds(@CurrentUser() u: AuthUser) {
    return this.privacy.holds(u);
  }

  @Post('holds')
  @RequirePermissions(Permission.PRIVACY_MANAGE)
  @ApiOperation({ summary: 'Suspend retention (e.g. litigation, tax audit) for a class and/or company' })
  placeHold(@CurrentUser() u: AuthUser, @Body() dto: LegalHoldDto) {
    return this.privacy.placeHold(u, dto);
  }

  @Post('holds/:id/release')
  @HttpCode(200)
  @RequirePermissions(Permission.PRIVACY_MANAGE)
  @ApiOperation({ summary: 'Release a legal hold (someone other than the person who placed it)' })
  releaseHold(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReleaseHoldDto) {
    return this.privacy.releaseHold(u, id, dto.note);
  }

  // ── access log ──
  @Get('access-log')
  @RequirePermissions(Permission.PRIVACY_READ)
  @ApiOperation({ summary: 'Who viewed, exported or decrypted patient, employee or doctor data' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'subjectType', required: false, enum: ['PATIENT', 'EMPLOYEE', 'DOCTOR'] })
  @ApiQuery({ name: 'subjectRef', required: false })
  @ApiQuery({ name: 'actorId', required: false })
  @ApiQuery({ name: 'action', required: false, enum: ['VIEW', 'EXPORT', 'DECRYPT'] })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'take', required: false, description: 'Rows per page, at most 200' })
  @ApiQuery({ name: 'skip', required: false, description: 'Rows to pass over' })
  accessLog(
    @CurrentUser() u: AuthUser,
    @Query('companyId', ParseUUIDPipe) companyId: string,
    @Query('subjectType') subjectType?: string,
    @Query('subjectRef') subjectRef?: string,
    @Query('actorId') actorId?: string,
    @Query('action') action?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    for (const [k, v] of Object.entries({ from, to })) if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new DomainError('VALIDATION', `${k} must be YYYY-MM-DD`, 400);
    return this.privacy.accessLog(u, { companyId, subjectType, subjectRef, actorId, action, from, to, ...paging(take, skip) });
  }

  // ── data subject requests ──
  @Get('requests')
  @RequirePermissions(Permission.PRIVACY_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false, enum: ['OPEN', 'FULFILLED', 'REJECTED'] })
  requests(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string) {
    return this.privacy.requests(u, companyId, status);
  }

  @Post('requests')
  @RequirePermissions(Permission.PRIVACY_MANAGE)
  @ApiOperation({ summary: 'Log a data subject request; the due date follows the request type' })
  createRequest(@CurrentUser() u: AuthUser, @Body() dto: DataRequestDto) {
    return this.privacy.createRequest(u, dto);
  }

  @Get('requests/:id')
  @RequirePermissions(Permission.PRIVACY_READ)
  getRequest(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.privacy.getRequest(u, id);
  }

  @Get('requests/:id/export')
  @RequirePermissions(Permission.PRIVACY_MANAGE)
  @ApiOperation({ summary: 'Download everything held about the subject (JSON or Excel); logged' })
  @ApiQuery({ name: 'format', required: false, enum: ['json', 'xlsx'] })
  async export(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response, @Query('format') format = 'xlsx') {
    if (format !== 'json' && format !== 'xlsx') throw new DomainError('BAD_FORMAT', 'format must be json or xlsx', 400);
    const f = await this.privacy.exportRequest(u, id, format);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.fileName}"`);
    res.setHeader('Content-Length', String(f.content.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(f.content);
  }

  @Post('requests/:id/close')
  @HttpCode(200)
  @RequirePermissions(Permission.PRIVACY_MANAGE)
  @ApiOperation({ summary: 'Record the response: fulfilled (an access request needs an export first) or rejected with the legal ground' })
  close(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CloseRequestDto) {
    return this.privacy.closeRequest(u, id, dto);
  }
}
