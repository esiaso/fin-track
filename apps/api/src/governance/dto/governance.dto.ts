import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ObligationFrequency, ObligationKind, ReconFrequency } from '@prisma/client';
import { IsBoolean, IsDateString, IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min } from 'class-validator';
import { DOCUMENT_ENTITY_TYPES, DocumentEntityType } from '@fintrack/shared';

const SIGNED = /^-?\d{1,14}(\.\d{1,4})?$/;
const AMT = /^\d{1,14}(\.\d{1,2})?$/;

export class DocumentUploadDto {
  @ApiProperty({ enum: DOCUMENT_ENTITY_TYPES }) @IsIn(DOCUMENT_ENTITY_TYPES as unknown as string[]) entityType!: DocumentEntityType;
  @ApiProperty({ format: 'uuid' }) @IsUUID() entityId!: string;
  @ApiProperty({ example: 'kra-acknowledgement.pdf' }) @IsString() @Length(1, 200) fileName!: string;
  @ApiProperty({ description: 'The file, base64-encoded (PDF, image, spreadsheet, Word, CSV, text or email; at most 5 MB)' }) @IsString() @Length(1, 7_000_000) content!: string;
}

export class ReasonDto {
  @ApiProperty() @IsString() @Length(3, 1000) reason!: string;
}

export class RegisterEntryDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() accountId!: string;
  @ApiProperty({ enum: ReconFrequency }) @IsEnum(ReconFrequency) frequency!: ReconFrequency;
  @ApiProperty({ format: 'uuid' }) @IsUUID() preparerId!: string;
  @ApiProperty({ format: 'uuid', description: 'Must be a different person from the preparer' }) @IsUUID() reviewerId!: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 500) note?: string;
}

export class SupportDto {
  @ApiProperty({ example: '1250000.00', description: 'Supporting balance, debit positive like the ledger (a liability is negative)' }) @Matches(SIGNED) supportingBalance!: string;
  @ApiProperty({ example: 'Supplier statement, Madison Medical, 30 Nov' }) @IsString() @Length(3, 300) supportingSource!: string;
}

export class ReconItemDto {
  @ApiProperty({ example: 'Cheque 004512 not yet presented' }) @IsString() @Length(3, 300) description!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 100) reference?: string;
  @ApiProperty({ example: '-12500.00', description: '+ where the ledger is above the support, − where it is below' }) @Matches(SIGNED) amount!: string;
  @ApiPropertyOptional({ example: '2026-11-28' }) @IsOptional() @IsDateString() itemDate?: string;
}

export class OptionalNoteDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 1000) note?: string;
}

export class RequiredNoteDto {
  @ApiProperty() @IsString() @Length(3, 1000) note!: string;
}

export class ObligationDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'NHIF-RETURN' }) @Matches(/^[A-Z0-9-]{2,30}$/) code!: string;
  @ApiProperty({ example: 'SHIF contributions' }) @IsString() @Length(3, 120) name!: string;
  @ApiProperty({ enum: ObligationKind }) @IsEnum(ObligationKind) kind!: ObligationKind;
  @ApiProperty({ example: 'KRA' }) @IsString() @Length(2, 80) authority!: string;
  @ApiProperty({ enum: ObligationFrequency }) @IsEnum(ObligationFrequency) frequency!: ObligationFrequency;
  @ApiProperty({ example: 9 }) @IsInt() @Min(1) @Max(31) dueDay!: number;
  @ApiPropertyOptional({ example: 1, description: 'Months after the end of the period covered (ignored for instalment tax)' }) @IsOptional() @IsInt() @Min(0) @Max(12) dueMonthsAfter?: number;
  @ApiPropertyOptional({ example: '4800000', description: 'Instalment tax: the estimated tax for the year' }) @IsOptional() @Matches(AMT) annualAmount?: string;
  @ApiPropertyOptional({ example: 'PAYROLL_MANAGER' }) @IsOptional() @IsString() ownerRole?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() ownerUserId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 500) note?: string;
  @ApiPropertyOptional({ example: '2026-12-01', description: 'Create due items from this date (default today)' }) @IsOptional() @IsDateString() firstDueFrom?: string;
}

export class ObligationUpdateDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(3, 120) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 80) authority?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(31) dueDay?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(12) dueMonthsAfter?: number;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @Matches(AMT) annualAmount?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() ownerRole?: string | null;
  @ApiPropertyOptional({ nullable: true, format: 'uuid' }) @IsOptional() @IsUUID() ownerUserId?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 500) note?: string;
}

export class StandardCalendarDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ example: '2026-12-01' }) @IsOptional() @IsDateString() firstDueFrom?: string;
}

export class SubmissionDto {
  @ApiProperty({ example: '2026-12-08' }) @IsDateString() submittedOn!: string;
  @ApiProperty({ example: 'KRA-ACK-2026-12-0045' }) @IsString() @Length(2, 120) reference!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 1000) note?: string;
}

export class LicenceDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiProperty({ example: 'Hospital operating licence' }) @IsString() @Length(3, 160) name!: string;
  @ApiProperty({ example: 'KMPDC' }) @IsString() @Length(2, 80) authority!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 80) licenceNo?: string;
  @ApiProperty({ example: '2027-01-31' }) @IsDateString() expiryDate!: string;
  @ApiPropertyOptional({ example: 60 }) @IsOptional() @IsInt() @Min(0) @Max(365) reminderDays?: number;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() ownerUserId?: string;
}

export class LicenceUpdateDto {
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(365) reminderDays?: number;
  @ApiPropertyOptional({ format: 'uuid', nullable: true }) @IsOptional() @IsUUID() ownerUserId?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 80) licenceNo?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class RenewalDto {
  @ApiProperty({ example: '2028-01-31' }) @IsDateString() newExpiry!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 120) reference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 80) licenceNo?: string;
}
