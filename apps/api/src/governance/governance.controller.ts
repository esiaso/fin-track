import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { DOCUMENT_ENTITY_TYPES, DocumentEntityType } from '@fintrack/shared';
import { CurrentUser } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { DocumentsService } from './documents.service';
import { ReconService } from './recon.service';
import { ComplianceService } from './compliance.service';
import {
  DocumentUploadDto, LicenceDto, LicenceUpdateDto, ObligationDto, ObligationUpdateDto, OptionalNoteDto, ReasonDto, ReconItemDto, RegisterEntryDto, RenewalDto, RequiredNoteDto, StandardCalendarDto, SubmissionDto, SupportDto,
} from './dto/governance.dto';

const ISO = /^\d{4}-\d{2}-\d{2}$/;

@ApiTags('governance')
@ApiBearerAuth()
@Controller('governance')
export class GovernanceController {
  constructor(private readonly docs: DocumentsService, private readonly recon: ReconService, private readonly compliance: ComplianceService) {}

  // ── supporting documents ──
  @Get('documents')
  @ApiOperation({ summary: 'Documents attached to a journal, reconciliation, compliance item or licence (removed ones included, marked)' })
  @ApiQuery({ name: 'entityType', enum: DOCUMENT_ENTITY_TYPES })
  @ApiQuery({ name: 'entityId' })
  listDocs(@CurrentUser() u: AuthUser, @Query('entityType') entityType: string, @Query('entityId', ParseUUIDPipe) entityId: string) {
    if (!(DOCUMENT_ENTITY_TYPES as readonly string[]).includes(entityType)) throw new DomainError('VALIDATION', `entityType must be one of ${DOCUMENT_ENTITY_TYPES.join(', ')}`, 400);
    return this.docs.list(u, entityType as DocumentEntityType, entityId);
  }

  @Post('documents')
  @ApiOperation({ summary: 'Attach a document; it is hashed and kept in the document store (MinIO or S3) for the retention period' })
  upload(@CurrentUser() u: AuthUser, @Body() dto: DocumentUploadDto) {
    return this.docs.upload(u, dto);
  }

  @Get('documents/:id/content')
  @ApiProduces('application/octet-stream')
  @ApiOperation({ summary: 'Download a document; its hash is checked against the one taken at upload' })
  async content(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const f = await this.docs.content(u, id);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.fileName.replace(/"/g, '')}"`);
    res.setHeader('Content-Length', String(f.body.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(f.body);
  }

  @Post('documents/:id/remove')
  @HttpCode(200)
  @ApiOperation({ summary: 'Remove (hide) a document, with a reason; the stored file is kept' })
  removeDoc(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.docs.remove(u, id, dto.reason);
  }

  // ── reconciliation register ──
  @Get('recon/register')
  @ApiOperation({ summary: 'Balance sheet accounts with their register entry (preparer, reviewer, frequency) and the people who can be named' })
  @ApiQuery({ name: 'companyId' })
  register(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.recon.register(u, companyId);
  }

  @Post('recon/register')
  @ApiOperation({ summary: 'Add an account to the register or change its entry (finance controller: period:manage)' })
  setEntry(@CurrentUser() u: AuthUser, @Body() dto: RegisterEntryDto) {
    return this.recon.setEntry(u, dto);
  }

  @Get('recon/periods/:periodId')
  @ApiOperation({ summary: 'Every balance sheet account for a period: due or not, reconciliation state, ledger balance and unexplained difference' })
  period(@CurrentUser() u: AuthUser, @Param('periodId', ParseUUIDPipe) periodId: string) {
    return this.recon.period(u, periodId);
  }

  @Post('recon/periods/:periodId/start/:registerId')
  @ApiOperation({ summary: 'Start an account\'s reconciliation for the period (named preparer); control and bank accounts fill in their support' })
  start(@CurrentUser() u: AuthUser, @Param('periodId', ParseUUIDPipe) periodId: string, @Param('registerId', ParseUUIDPipe) registerId: string) {
    return this.recon.start(u, periodId, registerId);
  }

  @Get('recon/:id')
  getRecon(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.recon.get(u, id);
  }

  @Patch('recon/:id/support')
  @ApiOperation({ summary: 'Set the supporting balance and where it comes from (preparer, draft only)' })
  support(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SupportDto) {
    return this.recon.setSupport(u, id, dto);
  }

  @Post('recon/:id/items')
  addItem(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReconItemDto) {
    return this.recon.addItem(u, id, dto);
  }

  @Delete('recon/:id/items/:itemId')
  removeItem(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('itemId', ParseUUIDPipe) itemId: string) {
    return this.recon.removeItem(u, id, itemId);
  }

  @Post('recon/:id/prepare')
  @HttpCode(200)
  @ApiOperation({ summary: 'Submit for review; nothing may be left unexplained' })
  prepare(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.recon.prepare(u, id);
  }

  @Post('recon/:id/review')
  @HttpCode(200)
  @ApiOperation({ summary: 'Sign off as reviewer (the named reviewer, never the preparer)' })
  review(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: OptionalNoteDto) {
    return this.recon.review(u, id, dto.note);
  }

  @Post('recon/:id/return')
  @HttpCode(200)
  sendBack(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RequiredNoteDto) {
    return this.recon.sendBack(u, id, dto.note);
  }

  @Post('recon/:id/reopen')
  @HttpCode(200)
  reopen(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RequiredNoteDto) {
    return this.recon.reopen(u, id, dto.note);
  }

  // ── compliance calendar ──
  @Get('compliance/calendar')
  @ApiOperation({ summary: 'Returns, tax payments and management reports due between two dates, with their state, owner and evidence' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'from' })
  @ApiQuery({ name: 'to' })
  calendar(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('from') from: string, @Query('to') to: string) {
    if (!ISO.test(from ?? '') || !ISO.test(to ?? '')) throw new DomainError('VALIDATION', 'from and to are required (YYYY-MM-DD)', 400);
    return this.compliance.calendar(u, { companyId, from, to });
  }

  @Get('compliance/obligations')
  @ApiQuery({ name: 'companyId' })
  obligations(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.compliance.obligations(u, companyId);
  }

  @Post('compliance/obligations')
  @ApiOperation({ summary: 'Add an obligation to the calendar (compliance:admin); its due items are created a year ahead' })
  createObligation(@CurrentUser() u: AuthUser, @Body() dto: ObligationDto) {
    return this.compliance.createObligation(u, dto);
  }

  @Post('compliance/obligations/standard')
  @ApiOperation({ summary: 'Add the standard calendar (PAYE, SHIF, NSSF, housing levy, withholding tax, VAT, instalment tax, income tax return, management accounts)' })
  standard(@CurrentUser() u: AuthUser, @Body() dto: StandardCalendarDto) {
    return this.compliance.addStandard(u, dto.companyId, dto.firstDueFrom);
  }

  @Patch('compliance/obligations/:id')
  updateObligation(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ObligationUpdateDto) {
    return this.compliance.updateObligation(u, id, dto);
  }

  @Post('compliance/items/:id/submit')
  @HttpCode(200)
  @ApiOperation({ summary: 'Record a submission: date, acknowledgement reference and at least one attached proof' })
  submit(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SubmissionDto) {
    return this.compliance.submit(u, id, dto);
  }

  @Post('compliance/items/:id/not-applicable')
  @HttpCode(200)
  notApplicable(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.compliance.notApplicable(u, id, dto.reason);
  }

  @Get('compliance/licences')
  @ApiQuery({ name: 'companyId' })
  licences(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.compliance.licences(u, companyId);
  }

  @Post('compliance/licences')
  createLicence(@CurrentUser() u: AuthUser, @Body() dto: LicenceDto) {
    return this.compliance.createLicence(u, dto);
  }

  @Patch('compliance/licences/:id')
  updateLicence(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LicenceUpdateDto) {
    return this.compliance.updateLicence(u, id, dto);
  }

  @Post('compliance/licences/:id/renew')
  @HttpCode(200)
  @ApiOperation({ summary: 'Record a renewal with the new expiry date; attach the new certificate first' })
  renew(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RenewalDto) {
    return this.compliance.renew(u, id, dto);
  }
}
