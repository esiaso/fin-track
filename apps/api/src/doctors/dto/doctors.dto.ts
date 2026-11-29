import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsBoolean, IsDateString, IsIn, IsOptional, IsString, IsUUID, Length, Matches, ValidateNested } from 'class-validator';

const AMOUNT = /^\d{1,16}(\.\d{1,4})?$/;
const PCT = /^(0(\.\d{1,6})?|1(\.0{1,6})?)$/;
const MODELS = ['RETENTION_ADVANCE', 'FULL_COLLECTED', 'REVENUE_SHARE', 'GUARANTEED_MINIMUM', 'HYBRID_ADVANCE'] as const;

export class DoctorDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ description: 'CliniTrack doctor_ref', example: 'DR-0042' }) @Matches(/^[A-Za-z0-9_.-]{2,40}$/) code!: string;
  @ApiProperty() @IsString() @Length(2, 200) name!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 120) specialty?: string;
  @ApiPropertyOptional({ example: '0.05', description: 'Withholding tax on professional fees' }) @IsOptional() @Matches(PCT) withholdingRate?: string;
  @ApiPropertyOptional({ enum: ['BANK_TRANSFER', 'MPESA'] }) @IsOptional() @IsIn(['BANK_TRANSFER', 'MPESA']) payeeMethod?: 'BANK_TRANSFER' | 'MPESA';
  @ApiPropertyOptional({ description: 'Bank account or M-PESA number; stored encrypted' }) @IsOptional() @Matches(/^[0-9 +-]{6,34}$/) payeeAccount?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class AdvanceLimitDto {
  @ApiProperty({ example: '100000.00', description: 'Maximum outstanding pre-collection advances (hospital exposure)' }) @Matches(AMOUNT) advanceLimit!: string;
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class ContractRateDto {
  @ApiProperty({ example: 'LAB' }) @Matches(/^[A-Z0-9_]{2,40}$/) serviceLine!: string;
  @ApiProperty({ example: '0.4' }) @Matches(PCT) sharePct!: string;
}

export class ContractDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() doctorId!: string;
  @ApiProperty({ enum: MODELS, description: 'Default REVENUE_SHARE' }) @IsIn(MODELS as unknown as string[]) model!: (typeof MODELS)[number];
  @ApiProperty({ example: '2026-01-01' }) @IsDateString({ strict: true }) effectiveFrom!: string;
  @ApiPropertyOptional({ example: '2026-12-31' }) @IsOptional() @IsDateString({ strict: true }) effectiveTo?: string;
  @ApiPropertyOptional({ example: '0.7' }) @IsOptional() @Matches(PCT) sharePct?: string;
  @ApiPropertyOptional({ example: '0.3' }) @IsOptional() @Matches(PCT) retentionPct?: string;
  @ApiPropertyOptional({ example: '0.5' }) @IsOptional() @Matches(PCT) advancePct?: string;
  @ApiPropertyOptional({ enum: ['SESSION', 'PROCEDURE'] }) @IsOptional() @IsIn(['SESSION', 'PROCEDURE']) guaranteeUnit?: 'SESSION' | 'PROCEDURE';
  @ApiPropertyOptional({ example: '5000.00' }) @IsOptional() @Matches(AMOUNT) guaranteeRate?: string;
  @ApiPropertyOptional({ type: [ContractRateDto] }) @IsOptional() @ValidateNested({ each: true }) @Type(() => ContractRateDto) rates?: ContractRateDto[];
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 500) notes?: string;
}

export class EndContractDto {
  @ApiProperty({ example: '2026-12-31' }) @IsDateString({ strict: true }) effectiveTo!: string;
}

export class SyncDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ example: '2026-11-30' }) @IsOptional() @IsDateString({ strict: true }) journalDate?: string;
}

export class AdvanceDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() doctorId!: string;
  @ApiProperty({ example: '20000.00' }) @Matches(AMOUNT) amount!: string;
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class PayAdvanceDto {
  @ApiProperty({ description: 'Bank / M-PESA reference' }) @IsString() @Length(1, 120) reference!: string;
  @ApiPropertyOptional({ example: '2026-11-28' }) @IsOptional() @IsDateString({ strict: true }) valueDate?: string;
}

export class ReasonDto {
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class SettlementRunDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: '2026-11' }) @Matches(/^\d{4}-(0[1-9]|1[0-2])$/) periodCode!: string;
  @ApiProperty({ example: '2026-11-30' }) @IsDateString({ strict: true }) payDate!: string;
}

export class SettlementResultDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() doctorId!: string;
  @ApiProperty({ enum: ['PAID', 'FAILED'] }) @IsIn(['PAID', 'FAILED']) status!: 'PAID' | 'FAILED';
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 120) reference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 300) reason?: string;
}

export class SettlementResultsDto {
  @ApiPropertyOptional({ example: '2026-11-30' }) @IsOptional() @IsDateString({ strict: true }) valueDate?: string;
  @ApiProperty({ type: [SettlementResultDto] }) @ValidateNested({ each: true }) @Type(() => SettlementResultDto) @ArrayMinSize(1) results!: SettlementResultDto[];
}
