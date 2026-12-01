import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { AssetsService } from './assets.service';
import { DepreciationService } from './depreciation.service';
import { AssetCategoryDto, AssetCategoryUpdateDto, AssetDisposalDto, AssetRejectDto, AssetTransferDto, CapitaliseDto, DepreciationPrepareDto } from './dto/assets.dto';

const date = (v: string | undefined, name: string) => {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new DomainError('VALIDATION', `${name} must be YYYY-MM-DD`);
  return v;
};

@ApiTags('assets')
@ApiBearerAuth()
@Controller('assets')
export class AssetsController {
  constructor(private readonly assets: AssetsService, private readonly depreciation: DepreciationService) {}

  // ── categories ──
  @Get('categories')
  @RequirePermissions(Permission.ASSET_READ)
  @ApiQuery({ name: 'companyId' })
  categories(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.assets.categories(u, companyId);
  }

  @Post('categories')
  @HttpCode(201)
  @RequirePermissions(Permission.ASSET_APPROVE)
  @ApiOperation({ summary: 'Create an asset category with its cost, accumulated depreciation and expense accounts' })
  createCategory(@CurrentUser() u: AuthUser, @Body() dto: AssetCategoryDto) {
    return this.assets.createCategory(u, dto);
  }

  @Patch('categories/:id')
  @RequirePermissions(Permission.ASSET_APPROVE)
  @ApiOperation({ summary: 'Change a category name, default life or method (new assets only); accounts never change' })
  updateCategory(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AssetCategoryUpdateDto) {
    return this.assets.updateCategory(u, id, dto);
  }

  // ── register ──
  @Get('candidates')
  @RequirePermissions(Permission.ASSET_READ)
  @ApiOperation({ summary: 'Posted supplier invoice lines on asset accounts not yet fully on the register' })
  @ApiQuery({ name: 'companyId' })
  candidates(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.assets.candidates(u, companyId);
  }

  @Get('register')
  @RequirePermissions(Permission.ASSET_READ)
  @ApiOperation({ summary: 'Asset register at a date: cost, accumulated depreciation and net book value' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf' })
  @ApiQuery({ name: 'facilityId', required: false })
  @ApiQuery({ name: 'categoryId', required: false })
  register(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf: string, @Query('facilityId') facilityId?: string, @Query('categoryId') categoryId?: string) {
    return this.assets.register(u, { companyId, asOf: date(asOf, 'asOf'), facilityId: facilityId || undefined, categoryId: categoryId || undefined });
  }

  @Get('reconciliation')
  @RequirePermissions(Permission.ASSET_READ)
  @ApiOperation({ summary: 'Cost and accumulated depreciation accounts in the ledger against the register' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'asOf' })
  reconciliation(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('asOf') asOf: string) {
    return this.assets.reconciliation(u, companyId, date(asOf, 'asOf'));
  }

  // ── depreciation ──
  @Get('depreciation/preview')
  @RequirePermissions(Permission.ASSET_READ)
  @ApiOperation({ summary: 'Depreciation due to the period end, one line per asset' })
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'periodId' })
  depreciationPreview(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('periodId', ParseUUIDPipe) periodId: string) {
    return this.depreciation.preview(u, companyId, periodId);
  }

  @Get('depreciation')
  @RequirePermissions(Permission.ASSET_READ)
  @ApiQuery({ name: 'companyId' })
  depreciationRuns(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.depreciation.list(u, companyId);
  }

  @Get('depreciation/:id')
  @RequirePermissions(Permission.ASSET_READ)
  depreciationRun(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.depreciation.get(u, id);
  }

  @Post('depreciation')
  @HttpCode(201)
  @RequirePermissions(Permission.ASSET_MANAGE)
  @ApiOperation({ summary: 'Prepare the depreciation run for a period (one live run per period)' })
  prepareDepreciation(@CurrentUser() u: AuthUser, @Body() dto: DepreciationPrepareDto) {
    return this.depreciation.prepare(u, dto);
  }

  @Post('depreciation/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.ASSET_APPROVE)
  @ApiOperation({ summary: 'Approve (not the preparer): re-checks the figures and posts at the period end' })
  approveDepreciation(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.depreciation.approve(u, id);
  }

  @Post('depreciation/:id/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject (approver) or cancel (preparer) a waiting depreciation run' })
  rejectDepreciation(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AssetRejectDto) {
    return this.depreciation.reject(u, id, dto.reason);
  }

  // ── disposals ──
  @Get('disposals')
  @RequirePermissions(Permission.ASSET_READ)
  @ApiQuery({ name: 'companyId' })
  disposals(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.assets.disposals(u, companyId);
  }

  @Post('disposals/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.ASSET_APPROVE)
  @ApiOperation({ summary: 'Approve a disposal (not the requester): posts cost, accumulated depreciation, proceeds and the gain or loss' })
  approveDisposal(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.assets.approveDisposal(u, id);
  }

  @Post('disposals/:id/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject (approver) or cancel (requester) a waiting disposal' })
  rejectDisposal(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AssetRejectDto) {
    return this.assets.rejectDisposal(u, id, dto.reason);
  }

  // ── assets ──
  @Get()
  @RequirePermissions(Permission.ASSET_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'facilityId', required: false })
  @ApiQuery({ name: 'categoryId', required: false })
  list(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string, @Query('facilityId') facilityId?: string, @Query('categoryId') categoryId?: string) {
    return this.assets.list(u, { companyId, status: status || undefined, facilityId: facilityId || undefined, categoryId: categoryId || undefined });
  }

  @Post()
  @HttpCode(201)
  @RequirePermissions(Permission.ASSET_MANAGE)
  @ApiOperation({ summary: 'Capitalise an asset (draft) from a supplier invoice line, work in progress or as an opening balance' })
  capitalise(@CurrentUser() u: AuthUser, @Body() dto: CapitaliseDto) {
    return this.assets.capitalise(u, dto);
  }

  @Get(':id')
  @RequirePermissions(Permission.ASSET_READ)
  get(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.assets.get(u, id);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.ASSET_APPROVE)
  @ApiOperation({ summary: 'Approve a capitalisation (not the requester): checks again and posts the capitalisation journal' })
  approve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.assets.approve(u, id);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject (approver) or cancel (requester) a draft asset' })
  reject(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AssetRejectDto) {
    return this.assets.reject(u, id, dto.reason);
  }

  @Post(':id/transfer')
  @HttpCode(201)
  @RequirePermissions(Permission.ASSET_APPROVE)
  @ApiOperation({ summary: 'Transfer an asset to another facility; cost and accumulated depreciation move with it' })
  transfer(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AssetTransferDto) {
    return this.assets.transfer(u, id, dto);
  }

  @Post(':id/disposals')
  @HttpCode(201)
  @RequirePermissions(Permission.ASSET_MANAGE)
  @ApiOperation({ summary: 'Ask to dispose of an asset (sale or scrapping); another person approves' })
  requestDisposal(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AssetDisposalDto) {
    return this.assets.requestDisposal(u, id, dto);
  }
}
