import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Length, Matches, Max, Min, ValidateNested } from 'class-validator';
import { DebtorType } from '@prisma/client';
import { KPI_ROLES, KpiRole } from '@fintrack/shared';

const DEBTOR_TYPES = ['SHA', 'PRIVATE_INSURER', 'CORPORATE', 'GOVERNMENT', 'DONOR', 'STAFF'] as DebtorType[];
const DEC = /^\d{1,14}(\.\d{1,4})?$/;

export class AssignmentDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() userId!: string;
  @ApiProperty({ enum: ['DEBT_OFFICER', 'CLAIMS_OFFICER'] }) @IsIn(['DEBT_OFFICER', 'CLAIMS_OFFICER']) role!: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Exactly one of payerId, debtorType, patients' }) @IsOptional() @IsUUID() payerId?: string;
  @ApiPropertyOptional({ enum: DEBTOR_TYPES }) @IsOptional() @IsIn(DEBTOR_TYPES) debtorType?: DebtorType;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() patients?: boolean;
  @ApiProperty({ example: '2026-11-01' }) @IsDateString() effectiveFrom!: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() effectiveTo?: string;
}

export class EndAssignmentDto {
  @ApiProperty({ example: '2026-11-30' }) @IsDateString() effectiveTo!: string;
}

export class TargetDto {
  @ApiProperty({ example: 'DM_CEI' }) @Matches(/^[A-Z_]{3,40}$/) kpiCode!: string;
  @ApiProperty({ example: '85' }) @Matches(DEC) target!: string;
  @ApiProperty({ example: 20 }) @IsInt() @Min(0) @Max(100) weight!: number;
  @ApiPropertyOptional({ example: '120' }) @IsOptional() @Matches(DEC) cap?: string;
}

export class TargetSetDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ enum: KPI_ROLES }) @IsIn([...KPI_ROLES]) role!: KpiRole;
  @ApiPropertyOptional({ format: 'uuid', description: 'Omit for company-wide' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiProperty({ example: '2026-11-01' }) @IsDateString() periodFrom!: string;
  @ApiProperty({ example: '2026-11-30' }) @IsDateString() periodTo!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 200) name?: string;
  @ApiPropertyOptional({ description: 'SLA days and score cap; see /kpis/catalogue for defaults' }) @IsOptional() @IsObject() params?: Record<string, number>;
  @ApiPropertyOptional({ type: [TargetDto], description: 'Omit to start from the proposed defaults' }) @IsOptional() @IsArray() @ArrayMaxSize(40) @ValidateNested({ each: true }) @Type(() => TargetDto) targets?: TargetDto[];
}

export class TargetSetUpdateDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 200) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsObject() params?: Record<string, number>;
  @ApiProperty({ type: [TargetDto] }) @IsArray() @ArrayMaxSize(40) @ValidateNested({ each: true }) @Type(() => TargetDto) targets!: TargetDto[];
}

export class DecisionNoteDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(3, 1000) note?: string;
}

export class GenerateDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ enum: KPI_ROLES }) @IsIn([...KPI_ROLES]) role!: KpiRole;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiProperty({ example: '2026-11-01' }) @IsDateString() periodFrom!: string;
  @ApiProperty({ example: '2026-11-30' }) @IsDateString() periodTo!: string;
}

export class ManualScoreDto {
  @ApiProperty({ example: 'DO_DOCUMENTATION' }) @Matches(/^[A-Z_]{3,40}$/) kpiCode!: string;
  @ApiProperty({ example: '92', description: 'Reviewer score 0–100' }) @Matches(DEC) actual!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 1000) note?: string;
}

export class ReviewDto {
  @ApiPropertyOptional({ type: [ManualScoreDto] }) @IsOptional() @IsArray() @ArrayMaxSize(40) @ValidateNested({ each: true }) @Type(() => ManualScoreDto) manual?: ManualScoreDto[];
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 2000) reviewNote?: string;
}

export class AppealDto {
  @ApiProperty({ example: 'DO_FOLLOW_UP_SLA' }) @Matches(/^[A-Z_]{3,40}$/) kpiCode!: string;
  @ApiProperty({ example: 'Two debtors were reassigned to me mid-month' }) @IsString() @Length(10, 2000) reason!: string;
  @ApiPropertyOptional({ example: '92' }) @IsOptional() @Matches(DEC) proposedActual?: string;
}

export class AppealDecisionDto {
  @ApiProperty() @IsBoolean() accept!: boolean;
  @ApiProperty() @IsString() @Length(3, 2000) note!: string;
  @ApiPropertyOptional({ example: '92', description: 'Corrected actual when accepting (defaults to the proposed one)' }) @IsOptional() @Matches(DEC) actual?: string;
}
