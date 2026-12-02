import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min, ValidateNested } from 'class-validator';

const AMOUNT = /^\d{1,16}(\.\d{1,4})?$/;
const PARTIES = ['PAYER', 'PATIENT'] as const;
const PAYER_TYPES = ['SHA', 'PRIVATE_INSURER', 'CORPORATE', 'GOVERNMENT', 'DONOR', 'STAFF'] as const;

export class PayerDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'AAR' }) @Matches(/^[A-Z0-9_-]{2,40}$/) code!: string;
  @ApiProperty() @IsString() @Length(2, 200) name!: string;
  @ApiProperty({ enum: PAYER_TYPES }) @IsIn(PAYER_TYPES) type!: (typeof PAYER_TYPES)[number];
  @ApiProperty({ example: 30 }) @IsInt() @Min(0) @Max(365) creditTermsDays!: number;
  @ApiPropertyOptional({ example: 90, nullable: true, description: 'Claims time bar: days from the invoice date within which this payer accepts a claim; null for no limit (Increment 26)' }) @IsOptional() @IsInt() @Min(1) @Max(1095) submissionWindowDays?: number | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class RemittanceLineDto {
  @ApiProperty() @IsString() @Length(1, 60) invoiceNumber!: string;
  @ApiPropertyOptional({ description: 'CliniTrack invoice line id, for line-level advice' }) @IsOptional() @IsString() @Length(1, 120) sourceLineId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 60) claimNumber?: string;
  @ApiProperty({ example: '1500.00' }) @Matches(AMOUNT) amount!: string;
}

export class CreateRemittanceDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() payerId!: string;
  @ApiProperty({ description: 'Bank reference / EFT number; unique per company' }) @IsString() @Length(1, 80) reference!: string;
  @ApiProperty({ example: '2026-11-28' }) @IsDateString({ strict: true }) receivedDate!: string;
  @ApiProperty({ example: 'KES' }) @Length(3, 3) currency!: string;
  @ApiProperty({ example: '250000.00' }) @Matches(AMOUNT) amount!: string;
  @ApiPropertyOptional({ enum: ['BANK_TRANSFER', 'MPESA', 'CHEQUE'] }) @IsOptional() @IsIn(['BANK_TRANSFER', 'MPESA', 'CHEQUE']) method?: 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE';
  @ApiPropertyOptional({ example: 'BANK:DEFAULT' }) @IsOptional() @Matches(/^BANK:[A-Z0-9_]+$/) bankMappingKey?: string;
  @ApiPropertyOptional({ default: true }) @IsOptional() @IsBoolean() autoMatch?: boolean;
  @ApiProperty({ type: [RemittanceLineDto] }) @ValidateNested({ each: true }) @Type(() => RemittanceLineDto) lines!: RemittanceLineDto[];
}

export class AllocationDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() itemId!: string;
  @ApiProperty({ example: '1000.00' }) @Matches(AMOUNT) amount!: string;
}

export class AllocateDto {
  @ApiProperty({ type: [AllocationDto] }) @ValidateNested({ each: true }) @Type(() => AllocationDto) @ArrayMinSize(1) allocations!: AllocationDto[];
}

export class ReasonDto {
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class TransferDto {
  @ApiProperty({ example: '500.00' }) @Matches(AMOUNT) amount!: string;
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 80) patientRef?: string;
}

export class DisputeDto {
  @ApiProperty({ enum: PARTIES }) @IsIn(PARTIES) party!: 'PAYER' | 'PATIENT';
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
  @ApiProperty({ example: '1200.00' }) @Matches(AMOUNT) amount!: string;
}

export class ResolveDto {
  @ApiProperty() @IsString() @Length(3, 500) resolution!: string;
}

export class WriteOffDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() itemId!: string;
  @ApiProperty({ example: '350.00' }) @Matches(AMOUNT) amount!: string;
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class DecisionDto {
  @ApiProperty() @IsBoolean() approve!: boolean;
  @ApiProperty() @IsString() @Length(3, 500) note!: string;
}

class DebtorFields {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ enum: PARTIES }) @IsIn(PARTIES) party!: 'PAYER' | 'PATIENT';
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() payerId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 80) patientRef?: string;
}

export class PromiseDto extends DebtorFields {
  @ApiProperty({ example: '50000.00' }) @Matches(AMOUNT) amount!: string;
  @ApiProperty({ example: '2026-12-15' }) @IsDateString({ strict: true }) promisedDate!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 500) note?: string;
}

const ACTIVITY_TYPES = ['CALL', 'EMAIL', 'SMS', 'LETTER', 'VISIT', 'STATEMENT_SENT', 'ESCALATION'] as const;
export class ActivityDto extends DebtorFields {
  @ApiProperty({ enum: ACTIVITY_TYPES }) @IsIn(ACTIVITY_TYPES) type!: (typeof ACTIVITY_TYPES)[number];
  @ApiProperty() @IsString() @Length(3, 1000) note!: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString({ strict: true }) nextActionDate?: string;
}

export class ProvisionRunDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: '2026-11-30' }) @IsDateString({ strict: true }) asOf!: string;
}

const IMPORT_KINDS = ['REMITTANCE', 'CLAIM_STATUS'] as const;

export class PayerFileUploadDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid', description: 'The payer the file is from (SHA, an insurer...)' }) @IsUUID() payerId!: string;
  @ApiProperty({ enum: IMPORT_KINDS }) @IsIn(IMPORT_KINDS) kind!: (typeof IMPORT_KINDS)[number];
  @ApiProperty({ example: 'sha-remittance-nov.xlsx' }) @IsString() @Length(1, 200) fileName!: string;
  @ApiProperty({ description: 'The file, base64-encoded (CSV or .xlsx, at most 5 MB)' }) @IsString() @Length(1, 7_000_000) content!: string;
  @ApiPropertyOptional({ description: 'Remittance files: bank account mapping to receive into (default BANK:DEFAULT, or BANK:<currency> for foreign currency)' })
  @IsOptional() @Matches(/^BANK:[A-Z0-9_]{2,30}$/) bankMappingKey?: string;
}
