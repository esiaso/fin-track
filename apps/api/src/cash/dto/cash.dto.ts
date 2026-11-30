import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';

const AMOUNT = /^\d{1,16}(\.\d{1,4})?$/;
const SIGNED = /^-?\d{1,16}(\.\d{1,4})?$/;

export class BankAccountDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid', description: 'GL account of control type BANK' }) @IsUUID() accountId!: string;
  @ApiProperty({ example: 'EQ-OPS' }) @Matches(/^[A-Z0-9_.-]{2,30}$/) code!: string;
  @ApiProperty({ example: 'Equity Bank operating account' }) @IsString() @Length(2, 200) name!: string;
  @ApiPropertyOptional({ enum: ['BANK', 'MPESA', 'CASH', 'CARD'] }) @IsOptional() @IsIn(['BANK', 'MPESA', 'CASH', 'CARD']) kind?: 'BANK' | 'MPESA' | 'CASH' | 'CARD';
  @ApiPropertyOptional({ example: 'Equity Bank Kenya' }) @IsOptional() @IsString() @Length(1, 200) bankName?: string;
  @ApiPropertyOptional({ example: 'Upper Hill' }) @IsOptional() @IsString() @Length(1, 200) branch?: string;
  @ApiPropertyOptional({ example: '9012', description: 'Last four characters of the account number (the full number is not stored)' }) @IsOptional() @Matches(/^[0-9A-Za-z]{1,4}$/) accountNoLast4?: string;
  @ApiPropertyOptional({ example: 'KES' }) @IsOptional() @Matches(/^[A-Z]{3}$/) currency?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiPropertyOptional({ example: 30 }) @IsOptional() @IsInt() @Min(1) @Max(365) staleDays?: number;
}

export class BankAccountUpdateDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 200) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 200) bankName?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 200) branch?: string;
  @ApiPropertyOptional() @IsOptional() @Matches(/^[0-9A-Za-z]{1,4}$/) accountNoLast4?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(365) staleDays?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class RuleDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Omit for all accounts' }) @IsOptional() @IsUUID() bankAccountId?: string;
  @ApiProperty({ example: 'Bank ledger fees' }) @IsString() @Length(2, 120) name!: string;
  @ApiProperty({ enum: ['REFERENCE', 'GROUP', 'AMOUNT_DATE', 'BANK_CHARGE'] }) @IsIn(['REFERENCE', 'GROUP', 'AMOUNT_DATE', 'BANK_CHARGE']) kind!: 'REFERENCE' | 'GROUP' | 'AMOUNT_DATE' | 'BANK_CHARGE';
  @ApiPropertyOptional({ example: 10 }) @IsOptional() @IsInt() @Min(1) @Max(1000) priority?: number;
  @ApiPropertyOptional({ example: 5 }) @IsOptional() @IsInt() @Min(0) @Max(60) dateWindowDays?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() autoConfirm?: boolean;
  @ApiPropertyOptional({ example: 'LEDGER FEE|CHARGES|EXCISE DUTY', description: 'BANK_CHARGE: words separated by |' }) @IsOptional() @IsString() @Length(2, 300) keywords?: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'BANK_CHARGE: account to post against' }) @IsOptional() @IsUUID() offsetAccountId?: string;
}

export class StatementLineDto {
  @ApiProperty({ example: '2026-11-03' }) @IsDateString() date!: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() valueDate?: string;
  @ApiProperty({ example: '-84000.00', description: 'Positive = money in, negative = money out' }) @Matches(SIGNED) amount!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) reference?: string;
  @ApiProperty() @IsString() @Length(1, 500) description!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) counterparty?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) bankTxnId?: string;
  @ApiPropertyOptional() @IsOptional() @Matches(SIGNED) balance?: string;
}

export class ImportStatementDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() bankAccountId!: string;
  @ApiProperty({ enum: ['CSV', 'MPESA_CSV', 'MT940', 'JSON'] }) @IsIn(['CSV', 'MPESA_CSV', 'MT940', 'JSON']) format!: 'CSV' | 'MPESA_CSV' | 'MT940' | 'JSON';
  @ApiPropertyOptional({ description: 'File content (CSV, MPESA_CSV, MT940), at most 5 MB' }) @IsOptional() @IsString() @MaxLength(5_000_000) content?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) fileName?: string;
  @ApiPropertyOptional({ type: [StatementLineDto], description: 'JSON format only' }) @IsOptional() @IsArray() @ArrayMaxSize(20000) @ValidateNested({ each: true }) @Type(() => StatementLineDto) lines?: StatementLineDto[];
  @ApiPropertyOptional({ example: 'EQ-OPS/2026-11' }) @IsOptional() @IsString() @Length(1, 120) statementRef?: string;
  @ApiPropertyOptional({ description: 'Needed when the file has no running balance' }) @IsOptional() @Matches(SIGNED) openingBalance?: string;
  @ApiPropertyOptional() @IsOptional() @Matches(SIGNED) closingBalance?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() periodFrom?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() periodTo?: string;
  @ApiPropertyOptional({ default: true }) @IsOptional() @IsBoolean() autoMatch?: boolean;
}

export class ManualMatchDto {
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMaxSize(500) @IsUUID('all', { each: true }) statementLineIds!: string[];
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMaxSize(500) @IsUUID('all', { each: true }) glLineIds!: string[];
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 500) note?: string;
}

export class OpeningClearanceDto {
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(5000) @IsUUID('all', { each: true }) glLineIds?: string[];
  @ApiPropertyOptional({ description: 'Clear every open GL line dated before the first statement' }) @IsOptional() @IsBoolean() all?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 500) note?: string;
}

export class ReasonDto {
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class BankEntryDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() bankAccountId!: string;
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @IsUUID('all', { each: true }) statementLineIds!: string[];
  @ApiProperty({ format: 'uuid', description: 'Expense, income or suspense account (not a sub-ledger control account)' }) @IsUUID() offsetAccountId!: string;
  @ApiProperty({ example: 'Bank ledger fees November' }) @IsString() @Length(3, 300) description!: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() entryDate?: string;
}

export class TransferDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() fromBankAccountId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() toBankAccountId!: string;
  @ApiProperty({ example: '2026-11-05' }) @IsDateString() transferDate!: string;
  @ApiProperty({ example: '250000.00', description: 'Amount sent, in the sending account currency' }) @Matches(AMOUNT) amount!: string;
  @ApiPropertyOptional({ example: '1935.50', description: 'Amount received, in the receiving account currency (required across currencies)' }) @IsOptional() @Matches(AMOUNT) toAmount?: string;
  @ApiProperty({ example: 'MPESA-SWEEP-1105' }) @IsString() @Length(3, 100) reference!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 300) description?: string;
}

export class PrepareReconDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() bankAccountId!: string;
  @ApiProperty({ example: '2026-11-30', description: 'A statement end date' }) @IsDateString() asOfDate!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 1000) note?: string;
}

export class RefundDto {
  @ApiProperty({ format: 'uuid', description: 'The receipt (remittance) holding the unapplied cash' }) @IsUUID() remittanceId!: string;
  @ApiProperty({ example: '1500.00' }) @Matches(AMOUNT) amount!: string;
  @ApiProperty({ example: 'Overpayment on discharge' }) @IsString() @Length(3, 500) reason!: string;
  @ApiPropertyOptional({ enum: ['BANK_TRANSFER', 'MPESA', 'CASH', 'CHEQUE', 'CARD'] }) @IsOptional() @IsIn(['BANK_TRANSFER', 'MPESA', 'CASH', 'CHEQUE', 'CARD']) method?: 'BANK_TRANSFER' | 'MPESA' | 'CASH' | 'CHEQUE' | 'CARD';
  @ApiPropertyOptional({ example: 'BANK:DEFAULT' }) @IsOptional() @Matches(/^BANK:[A-Z0-9_]+$/) bankMappingKey?: string;
}

export class RefundResultDto {
  @ApiProperty({ enum: ['PAID', 'FAILED', 'RETURNED'] }) @IsIn(['PAID', 'FAILED', 'RETURNED']) result!: 'PAID' | 'FAILED' | 'RETURNED';
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 100) bankReference?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() valueDate?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 500) reason?: string;
}

export class ForecastItemDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: '2026-12-15' }) @IsDateString() expectedOn!: string;
  @ApiProperty({ enum: ['IN', 'OUT'] }) @IsIn(['IN', 'OUT']) direction!: 'IN' | 'OUT';
  @ApiProperty({ example: '2500000.00' }) @Matches(AMOUNT) amount!: string;
  @ApiProperty({ example: 'County capitation grant, Q4' }) @IsString() @Length(3, 300) description!: string;
  @ApiPropertyOptional({ example: 'KES' }) @IsOptional() @Matches(/^[A-Z]{3}$/) currency?: string;
}
