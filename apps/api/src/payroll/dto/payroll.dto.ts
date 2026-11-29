import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min, ValidateNested } from 'class-validator';

const AMOUNT = /^\d{1,16}(\.\d{1,4})?$/;

export class ReasonDto {
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class PeriodLockDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: '2026-11' }) @Matches(/^\d{4}-(0[1-9]|1[0-2])$/) periodCode!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(3, 500) reason?: string;
}

export class CreditorDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'KRA_PAYE' }) @Matches(/^[A-Z0-9_-]{2,40}$/) code!: string;
  @ApiProperty() @IsString() @Length(2, 200) name!: string;
  @ApiProperty({ enum: ['STATUTORY', 'THIRD_PARTY'] }) @IsIn(['STATUTORY', 'THIRD_PARTY']) kind!: 'STATUTORY' | 'THIRD_PARTY';
  @ApiProperty({ example: 'PAYROLL_LIAB:PAYE' }) @Matches(/^[A-Z0-9_:]{3,80}$/) mappingKey!: string;
  @ApiPropertyOptional({ example: 9 }) @IsOptional() @IsInt() @Min(1) @Max(28) dueDay?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 120) payeeRef?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class SettingsDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ description: 'Allow paying part of an employee net pay (A-PAY-01, default false)' }) @IsOptional() @IsBoolean() allowPartialNetPay?: boolean;
  @ApiPropertyOptional({ example: 9 }) @IsOptional() @IsInt() @Min(1) @Max(28) statutoryDueDay?: number;
}

export class PayRunItemDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() lineId!: string;
  @ApiPropertyOptional({ example: '45000.00' }) @IsOptional() @Matches(AMOUNT) amount?: string;
}

export class CreatePayRunDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: '2026-11-28' }) @IsDateString({ strict: true }) payDate!: string;
  @ApiProperty({ enum: ['BANK_TRANSFER', 'MPESA'] }) @IsIn(['BANK_TRANSFER', 'MPESA']) method!: 'BANK_TRANSFER' | 'MPESA';
  @ApiPropertyOptional({ example: 'BANK:DEFAULT' }) @IsOptional() @Matches(/^BANK:[A-Z0-9_]+$/) bankMappingKey?: string;
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @IsUUID('all', { each: true }) batchIds?: string[];
  @ApiPropertyOptional({ type: [PayRunItemDto] }) @IsOptional() @ValidateNested({ each: true }) @Type(() => PayRunItemDto) items?: PayRunItemDto[];
}

export class PayResultDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() itemId!: string;
  @ApiProperty({ enum: ['PAID', 'FAILED'] }) @IsIn(['PAID', 'FAILED']) status!: 'PAID' | 'FAILED';
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 120) reference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 300) reason?: string;
}

export class PayResultsDto {
  @ApiProperty({ description: 'Bank / M-PESA result file reference; a repeated file is ignored' }) @IsString() @Length(1, 120) fileRef!: string;
  @ApiPropertyOptional({ example: '2026-11-28' }) @IsOptional() @IsDateString({ strict: true }) valueDate?: string;
  @ApiProperty({ type: [PayResultDto] }) @ValidateNested({ each: true }) @Type(() => PayResultDto) @ArrayMinSize(1) results!: PayResultDto[];
}

export class CreatePayrollRemittanceDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() creditorId!: string;
  @ApiProperty({ description: 'Creditor payment reference (e.g. KRA PRN)' }) @IsString() @Length(1, 80) reference!: string;
  @ApiProperty({ example: '2026-12-05' }) @IsDateString({ strict: true }) payDate!: string;
  @ApiPropertyOptional({ example: '125000.00' }) @IsOptional() @Matches(AMOUNT) amount?: string;
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @IsUUID('all', { each: true }) liabilityIds?: string[];
  @ApiPropertyOptional({ enum: ['BANK_TRANSFER', 'MPESA', 'CHEQUE'] }) @IsOptional() @IsIn(['BANK_TRANSFER', 'MPESA', 'CHEQUE']) method?: 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE';
  @ApiPropertyOptional({ example: 'BANK:DEFAULT' }) @IsOptional() @Matches(/^BANK:[A-Z0-9_]+$/) bankMappingKey?: string;
}

export class RemittanceResultDto {
  @ApiProperty({ enum: ['PAID', 'FAILED'] }) @IsIn(['PAID', 'FAILED']) status!: 'PAID' | 'FAILED';
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 120) bankReference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 300) reason?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString({ strict: true }) valueDate?: string;
}
