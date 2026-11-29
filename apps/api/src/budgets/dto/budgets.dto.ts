import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min, ValidateNested } from 'class-validator';

const AMOUNT = /^\d{1,16}(\.\d{1,4})?$/;
const SIGNED = /^-?\d{1,16}(\.\d{1,4})?$/;
const PCT = /^(0(\.\d{1,6})?|1(\.0{1,6})?)$/;

export class VoteHeadDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'VH-DRUGS' }) @Matches(/^[A-Z0-9_.-]{2,40}$/) code!: string;
  @ApiProperty({ example: 'Drugs and medical supplies' }) @IsString() @Length(2, 200) name!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 500) description?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() departmentId?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() parentId?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class MapAccountDto {
  @ApiProperty({ format: 'uuid', description: 'Expense or asset (capital) GL account' }) @IsUUID() accountId!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Facility-specific mapping (wins over the company-wide one)' }) @IsOptional() @IsUUID() facilityId?: string;
}

export class BudgetLineDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() voteHeadId!: string;
  @ApiProperty({ example: '12000000.00' }) @Matches(AMOUNT) amount!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 500) notes?: string;
}

export class BudgetDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 2026 }) @IsInt() @Min(2000) @Max(2100) fiscalYear!: number;
  @ApiProperty({ example: 'FY2026 operating and capital budget' }) @IsString() @Length(2, 200) name!: string;
  @ApiPropertyOptional({ example: '2026-01-01' }) @IsOptional() @IsDateString({ strict: true }) startDate?: string;
  @ApiPropertyOptional({ example: '2026-12-31' }) @IsOptional() @IsDateString({ strict: true }) endDate?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 1000) notes?: string;
  @ApiProperty({ type: [BudgetLineDto] }) @ValidateNested({ each: true }) @Type(() => BudgetLineDto) lines!: BudgetLineDto[];
}

export class BudgetLinesDto {
  @ApiProperty({ type: [BudgetLineDto] }) @ValidateNested({ each: true }) @Type(() => BudgetLineDto) lines!: BudgetLineDto[];
}

export class RevisionLineDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() voteHeadId!: string;
  @ApiProperty({ example: '-250000.00', description: 'Signed change to the appropriation' }) @Matches(SIGNED) amount!: string;
}

export class RevisionDto {
  @ApiProperty({ enum: ['SUPPLEMENTARY', 'VIREMENT', 'REDUCTION'] }) @IsIn(['SUPPLEMENTARY', 'VIREMENT', 'REDUCTION']) kind!: 'SUPPLEMENTARY' | 'VIREMENT' | 'REDUCTION';
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
  @ApiProperty({ example: '2026-11-30' }) @IsDateString({ strict: true }) effectiveDate!: string;
  @ApiProperty({ type: [RevisionLineDto] }) @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => RevisionLineDto) lines!: RevisionLineDto[];
}

export class ReasonDto {
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class NoteDto {
  @ApiProperty() @IsString() @Length(3, 500) note!: string;
}

export class ReleaseDto {
  @ApiProperty({ example: '15000.00' }) @Matches(AMOUNT) amount!: string;
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class FundsCheckDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() voteHeadId?: string;
  @ApiPropertyOptional({ example: 'AP_EXPENSE:MEDICAL_SUPPLIES' }) @IsOptional() @IsString() @Length(2, 120) expenseKey?: string;
  @ApiProperty({ example: '250000.00' }) @Matches(AMOUNT) amount!: string;
  @ApiPropertyOptional({ example: '2026-11-30' }) @IsOptional() @IsDateString({ strict: true }) date?: string;
}

export class RuleDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() voteHeadId!: string;
  @ApiProperty({ example: 'Drugs: 30% of collections' }) @IsString() @Length(2, 200) name!: string;
  @ApiProperty({ enum: ['PERCENTAGE', 'FIXED', 'PRIORITY'] }) @IsIn(['PERCENTAGE', 'FIXED', 'PRIORITY']) method!: 'PERCENTAGE' | 'FIXED' | 'PRIORITY';
  @ApiPropertyOptional({ example: 10, description: 'Lower runs first within its phase' }) @IsOptional() @IsInt() @Min(0) @Max(100000) priority?: number;
  @ApiPropertyOptional({ example: '0.3', description: 'PERCENTAGE' }) @IsOptional() @Matches(PCT) pct?: string;
  @ApiPropertyOptional({ example: '500000.00', description: 'FIXED: amount per run; PRIORITY: optional cap per run' }) @IsOptional() @Matches(AMOUNT) capAmount?: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Payer-restricted: only receipts from this payer' }) @IsOptional() @IsUUID() payerId?: string;
  @ApiPropertyOptional({ example: 'LAB', description: 'Service-line restricted' }) @IsOptional() @Matches(/^[A-Z0-9_]{2,40}$/) serviceLine?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiProperty({ example: '2026-01-01' }) @IsDateString({ strict: true }) effectiveFrom!: string;
  @ApiPropertyOptional({ example: '2026-12-31' }) @IsOptional() @IsDateString({ strict: true }) effectiveTo?: string;
}

export class CompanyDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
}

export class ManualLineDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() voteHeadId!: string;
  @ApiProperty({ example: '12000.00' }) @Matches(AMOUNT) amount!: string;
  @ApiProperty() @IsString() @Length(3, 500) note!: string;
}
