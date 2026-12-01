import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min } from 'class-validator';
import { REPORT_FORMATS, REPORT_SECTION_CODES } from '@fintrack/shared';

export class PackRunDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ enum: REPORT_SECTION_CODES, isArray: true }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @IsIn(REPORT_SECTION_CODES, { each: true }) sections!: string[];
  @ApiProperty({ enum: REPORT_FORMATS }) @IsIn([...REPORT_FORMATS]) format!: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiPropertyOptional({ example: '2026-11-30', description: 'Defaults to today (Africa/Nairobi)' }) @IsOptional() @IsDateString() asOf?: string;
  @ApiPropertyOptional({ example: '2026-11-01', description: 'Defaults to the first of the as-of month' }) @IsOptional() @IsDateString() from?: string;
  @ApiPropertyOptional({ example: '2026-11-30', description: 'Defaults to the as-of date' }) @IsOptional() @IsDateString() to?: string;
  @ApiPropertyOptional({ example: 'November management pack' }) @IsOptional() @IsString() @Length(2, 120) name?: string;
}

export class ScheduleDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'Weekly cash & collections pack' }) @IsString() @Length(2, 120) name!: string;
  @ApiProperty({ enum: REPORT_SECTION_CODES, isArray: true }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @IsIn(REPORT_SECTION_CODES, { each: true }) sections!: string[];
  @ApiProperty({ enum: REPORT_FORMATS, isArray: true }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(2) @IsIn(REPORT_FORMATS, { each: true }) formats!: string[];
  @ApiProperty({ enum: ['DAILY', 'WEEKLY', 'MONTHLY'] }) @IsIn(['DAILY', 'WEEKLY', 'MONTHLY']) frequency!: 'DAILY' | 'WEEKLY' | 'MONTHLY';
  @ApiPropertyOptional({ example: '07:00' }) @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) timeOfDay?: string;
  @ApiPropertyOptional({ example: 'Africa/Nairobi' }) @IsOptional() @IsString() @Length(3, 60) timezone?: string;
  @ApiPropertyOptional({ example: 1, description: 'WEEKLY: 1 = Monday … 7 = Sunday' }) @IsOptional() @IsInt() @Min(1) @Max(7) dayOfWeek?: number;
  @ApiPropertyOptional({ example: 1, description: 'MONTHLY: 1–28' }) @IsOptional() @IsInt() @Min(1) @Max(28) dayOfMonth?: number;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiPropertyOptional({ type: [String], description: 'User ids who may open the generated files (they must hold report:read)' }) @IsOptional() @IsArray() @ArrayMaxSize(50) @IsUUID('all', { each: true }) recipients?: string[];
}

export class ScheduleUpdateDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 120) name?: string;
  @ApiPropertyOptional({ enum: REPORT_SECTION_CODES, isArray: true }) @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @IsIn(REPORT_SECTION_CODES, { each: true }) sections?: string[];
  @ApiPropertyOptional({ enum: REPORT_FORMATS, isArray: true }) @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(2) @IsIn(REPORT_FORMATS, { each: true }) formats?: string[];
  @ApiPropertyOptional({ enum: ['DAILY', 'WEEKLY', 'MONTHLY'] }) @IsOptional() @IsIn(['DAILY', 'WEEKLY', 'MONTHLY']) frequency?: 'DAILY' | 'WEEKLY' | 'MONTHLY';
  @ApiPropertyOptional() @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) timeOfDay?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(3, 60) timezone?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(7) dayOfWeek?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(28) dayOfMonth?: number;
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(50) @IsUUID('all', { each: true }) recipients?: string[];
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

// ── month-end close (Increment 18) ──

export class CloseSignoffDto {
  @ApiProperty({ example: 'AP_WAITING', description: 'Checklist item code' }) @IsString() @Length(3, 40) itemCode!: string;
  @ApiProperty({ example: 'Two disputed invoices; supplier credit notes expected in December' }) @IsString() @Length(3, 1000) reason!: string;
}

export class CloseRevokeDto {
  @ApiPropertyOptional({ example: 'Signed off in error' }) @IsOptional() @IsString() @Length(0, 1000) reason?: string;
}

export class AccrualPrepareDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid', description: 'The period to accrue at its end date' }) @IsUUID() periodId!: string;
  @ApiPropertyOptional({ example: 'November GRNI' }) @IsOptional() @IsString() @Length(0, 500) note?: string;
}

export class AccrualRejectDto {
  @ApiProperty({ example: 'Two GRNs are being corrected in SupplyTrack' }) @IsString() @Length(3, 1000) reason!: string;
}
