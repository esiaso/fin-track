import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { PayerImportsService } from './payer-imports.service';
import { PayerFileUploadDto, ReasonDto } from './dto/ar.dto';

const kindOf = (k?: string) => {
  if (k === undefined) return undefined;
  if (k !== 'REMITTANCE' && k !== 'CLAIM_STATUS') throw new DomainError('VALIDATION', 'kind must be REMITTANCE or CLAIM_STATUS', 400);
  return k;
};

/** Remittance advices and claim status files from SHA and insurers: templates, upload with preview, apply by a second person. */
@ApiTags('receivables')
@ApiBearerAuth()
@Controller('ar/imports')
export class PayerImportsController {
  constructor(private readonly imports: PayerImportsService) {}

  @Get('template')
  @RequirePermissions(Permission.AR_READ)
  @ApiOperation({ summary: 'Download the upload template (CSV or Excel) for remittances or claim statuses' })
  @ApiQuery({ name: 'kind', enum: ['REMITTANCE', 'CLAIM_STATUS'] })
  @ApiQuery({ name: 'format', enum: ['CSV', 'XLSX'], required: false })
  async template(@Query('kind') kind: string, @Query('format') format: string | undefined, @Res() res: Response) {
    const fmt = (format ?? 'XLSX').toUpperCase();
    if (fmt !== 'CSV' && fmt !== 'XLSX') throw new DomainError('VALIDATION', 'format must be CSV or XLSX', 400);
    const f = await this.imports.template(kindOf(kind) ?? 'REMITTANCE', fmt);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.fileName}"`);
    res.setHeader('Content-Length', String(f.content.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(f.content);
  }

  @Get()
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'kind', required: false, enum: ['REMITTANCE', 'CLAIM_STATUS'] })
  @ApiQuery({ name: 'status', required: false, enum: ['DRAFT', 'APPLIED', 'REJECTED', 'CANCELLED'] })
  list(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('kind') kind?: string, @Query('status') status?: string) {
    return this.imports.list(u, { companyId, kind: kindOf(kind), status });
  }

  @Post()
  @RequirePermissions(Permission.AR_READ)
  @ApiOperation({ summary: 'Upload a payer file; it is checked and previewed, nothing posts (ar:manage for remittances, claims:manage for claim statuses)' })
  upload(@CurrentUser() u: AuthUser, @Body() dto: PayerFileUploadDto) {
    return this.imports.upload(u, dto);
  }

  @Get(':id')
  @RequirePermissions(Permission.AR_READ)
  get(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.imports.get(u, id);
  }

  @Post(':id/apply')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_READ)
  @ApiOperation({ summary: 'Apply an uploaded file (a different person from the uploader): records claim decisions and remittances' })
  apply(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.imports.apply(u, id);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_READ)
  reject(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.imports.reject(u, id, dto.reason);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_READ)
  cancel(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.imports.cancel(u, id);
  }
}
