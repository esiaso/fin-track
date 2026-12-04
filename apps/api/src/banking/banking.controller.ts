import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsObject, IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';
import { Request } from 'express';
import { BANK_ENVIRONMENTS, BANK_PROVIDERS, BankEnvironment, BankProvider, Permission } from '@fintrack/shared';
import { CurrentUser, Public, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { BankingService } from './banking.service';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class ConnectionUpdateDto {
  @ApiPropertyOptional({ enum: BANK_ENVIRONMENTS }) @IsOptional() @IsIn(BANK_ENVIRONMENTS) environment?: BankEnvironment;
  @ApiPropertyOptional({ example: '600981', description: 'M-PESA B2C short code; Equity: bank code' }) @IsOptional() @IsString() @Length(0, 20) shortCode?: string;
  @ApiPropertyOptional({ example: 'fintrack_api', description: 'Daraja B2C initiator name' }) @IsOptional() @IsString() @Length(0, 60) initiatorName?: string;
  @ApiPropertyOptional({ example: '600984', description: 'Paybill or till that collects (C2B), if not the B2C short code' }) @IsOptional() @IsString() @Length(0, 20) c2bShortCode?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
  @ApiPropertyOptional({ description: 'Credentials; write-only. Daraja: consumerKey, consumerSecret, securityCredential. An empty value removes one.', example: { consumerKey: '…', consumerSecret: '…' } })
  @IsOptional() @IsObject() secrets?: Record<string, string>;
}

export class ConnectionDto extends ConnectionUpdateDto {
  @ApiProperty() @IsUUID() companyId!: string;
  @ApiProperty() @IsUUID() bankAccountId!: string;
  @ApiProperty({ enum: BANK_PROVIDERS }) @IsIn(BANK_PROVIDERS) provider!: BankProvider;
}

export class SendRunDto {
  @ApiProperty({ enum: ['AP', 'PAYROLL'] }) @IsIn(['AP', 'PAYROLL']) runType!: 'AP' | 'PAYROLL';
  @ApiProperty() @IsUUID() runId!: string;
}

export class ResolveTransferDto {
  @ApiProperty({ enum: ['PAID', 'FAILED'] }) @IsIn(['PAID', 'FAILED']) status!: 'PAID' | 'FAILED';
  @ApiPropertyOptional({ example: 'SL21ABC123' }) @IsOptional() @IsString() @Length(1, 60) receipt?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 500) reason?: string;
  @ApiPropertyOptional({ example: '2026-12-02' }) @IsOptional() @Matches(DATE) valueDate?: string;
}

export class PullStatementDto {
  @ApiPropertyOptional({ example: '2026-12-01' }) @IsOptional() @Matches(DATE) from?: string;
  @ApiPropertyOptional({ example: '2026-12-02' }) @IsOptional() @Matches(DATE) to?: string;
}

/** Increment 27: bank and M-PESA connections, transfers sent through them, statements and paybill collections. */
@ApiTags('banking')
@Controller('banking')
export class BankingController {
  constructor(private readonly banking: BankingService) {}

  @Get('connections')
  @ApiBearerAuth()
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiOperation({ summary: 'Bank and M-PESA connections (credentials are never returned)' })
  connections(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.banking.listConnections(u, companyId);
  }

  @Post('connections')
  @ApiBearerAuth()
  @RequirePermissions(Permission.CASH_APPROVE)
  @ApiOperation({ summary: 'Connect a bank account to Equity Bank (stub) or M-PESA (Daraja)' })
  create(@CurrentUser() u: AuthUser, @Body() dto: ConnectionDto) {
    return this.banking.createConnection(u, dto);
  }

  @Patch('connections/:id')
  @ApiBearerAuth()
  @RequirePermissions(Permission.CASH_APPROVE)
  @ApiOperation({ summary: 'Change a connection: environment, codes, credentials, on or off' })
  update(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ConnectionUpdateDto) {
    return this.banking.updateConnection(u, id, dto);
  }

  @Get('connections/:id/readiness')
  @ApiBearerAuth()
  @RequirePermissions(Permission.CASH_READ)
  @ApiOperation({ summary: 'Go-live checks for a connection: credentials, short codes, callback address, endpoint (settings only)' })
  readiness(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.banking.readiness(u, id);
  }

  @Post('connections/:id/readiness-test')
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Go-live checks plus a live test: signs in to Daraja (no money moves) and calls FinTrack through its public address' })
  readinessTest(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.banking.readiness(u, id, true);
  }

  @Post('connections/:id/register-c2b')
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePermissions(Permission.CASH_APPROVE)
  @ApiOperation({ summary: 'Register the paybill confirmation and validation URLs with Daraja' })
  registerC2b(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.banking.registerCollections(u, id);
  }

  @Post('connections/:id/poll')
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Ask the bank for the status of transfers still out, and apply the results' })
  poll(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.banking.poll(u, id);
  }

  @Post('connections/:id/statement')
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePermissions(Permission.CASH_MANAGE)
  @ApiOperation({ summary: 'Fetch the next statement from the bank and import it (default: from the day after the last statement to today)' })
  pull(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PullStatementDto) {
    return this.banking.pullStatement(u, id, dto);
  }

  @Post('send')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Send the pending items of a released supplier or salary run to its bank connection (needs ap:pay-execute or payroll:pay-execute)' })
  send(@CurrentUser() u: AuthUser, @Body() dto: SendRunDto) {
    return this.banking.send(u, dto);
  }

  @Get('transfers')
  @ApiBearerAuth()
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'runId', required: false })
  @ApiQuery({ name: 'status', required: false, enum: ['SUBMITTED', 'PAID', 'FAILED', 'ATTENTION'] })
  @ApiOperation({ summary: 'Payments sent to the bank or M-PESA and their results' })
  transfers(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('runId') runId?: string, @Query('status') status?: string) {
    return this.banking.listTransfers(u, { companyId, runId: runId || undefined, status: status || undefined });
  }

  @Post('transfers/:id/resolve')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Mark a transfer the provider gave no clear answer for as paid (with receipt) or failed' })
  resolve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ResolveTransferDto) {
    return this.banking.resolve(u, id, dto);
  }

  @Get('collections')
  @ApiBearerAuth()
  @RequirePermissions(Permission.CASH_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'unmatched', required: false, type: Boolean })
  @ApiOperation({ summary: 'M-PESA paybill payments (C2B) and the FinTrack receipt each one matches' })
  collections(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('from') from?: string, @Query('to') to?: string, @Query('unmatched') unmatched?: string) {
    return this.banking.collections(u, { companyId, from: from || undefined, to: to || undefined, unmatched: unmatched === 'true' });
  }

  // ── Daraja callbacks: no sign-in; the secret token in the URL (and DARAJA_CALLBACK_IPS, when set) authenticates them ──

  @Post('daraja/:token/b2c/result')
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'Daraja B2C result callback' })
  b2cResult(@Param('token') token: string, @Req() req: Request, @Body() body: unknown) {
    return this.banking.b2cResult(token, req.ip, body);
  }

  @Post('daraja/:token/b2c/timeout')
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'Daraja B2C queue time-out callback' })
  b2cTimeout(@Param('token') token: string, @Req() req: Request, @Body() body: unknown) {
    return this.banking.b2cTimeout(token, req.ip, body);
  }

  @Post('daraja/:token/c2b/validation')
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'Daraja C2B validation callback' })
  c2bValidation(@Param('token') token: string, @Req() req: Request, @Body() body: unknown) {
    return this.banking.c2bValidation(token, req.ip, body);
  }

  @Post('daraja/:token/c2b/confirmation')
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'Daraja C2B confirmation callback' })
  c2bConfirmation(@Param('token') token: string, @Req() req: Request, @Body() body: unknown) {
    return this.banking.c2bConfirmation(token, req.ip, body);
  }
}
