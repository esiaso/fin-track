import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsDateString, IsIn, IsOptional, IsString, IsUUID, Length, Matches, ValidateNested } from 'class-validator';
import { COST_KINDS, REVIEW_FREQUENCIES, SERVICE_CATEGORIES } from '@fintrack/shared';

const CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const AMOUNT = /^\d{1,16}(\.\d{1,4})?$/;
const QTY = /^\d{1,12}(\.\d{1,4})?$/;

export class ComponentDto {
  @ApiProperty({ example: 'LAB-FBC' }) @Matches(CODE) serviceCode!: string;
  @ApiProperty({ example: '1' }) @Matches(QTY) quantity!: string;
}

export class ServiceDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'CONS-GP' }) @Matches(CODE) code!: string;
  @ApiProperty({ example: 'General practitioner consultation' }) @IsString() @Length(2, 200) name!: string;
  @ApiProperty({ enum: SERVICE_CATEGORIES }) @IsIn(SERVICE_CATEGORIES as unknown as string[]) category!: string;
  @ApiPropertyOptional({ example: 'OPD' }) @IsOptional() @IsString() @Length(0, 40) departmentCode?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
  @ApiPropertyOptional({ type: [ComponentDto], description: 'Packages only: the services included and how many of each' })
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => ComponentDto) components?: ComponentDto[];
}

export class TariffImportDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ enum: ['SERVICES', 'ITEM_COSTS'] }) @IsIn(['SERVICES', 'ITEM_COSTS']) kind!: 'SERVICES' | 'ITEM_COSTS';
  @ApiProperty({ example: 'chargemaster.xlsx' }) @IsString() @Length(1, 200) fileName!: string;
  @ApiProperty({ description: 'The file, base64-encoded (CSV or .xlsx, at most 5 MB)' }) @IsString() @Length(1, 7_000_000) content!: string;
}

export class ItemCostDto {
  @ApiProperty({ example: 'GLOVE-STERILE' }) @Matches(CODE) itemCode!: string;
  @ApiProperty({ example: 'Sterile gloves' }) @IsString() @Length(1, 200) name!: string;
  @ApiProperty({ example: 'pair' }) @IsString() @Length(1, 40) unit!: string;
  @ApiProperty({ example: '45.00' }) @Matches(AMOUNT) unitCost!: string;
  @ApiPropertyOptional({ example: '2026-12-01' }) @IsOptional() @IsDateString() effectiveFrom?: string;
}

export class ItemCostsDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ type: [ItemCostDto] }) @IsArray() @ArrayMaxSize(5000) @ValidateNested({ each: true }) @Type(() => ItemCostDto) rows!: ItemCostDto[];
}

export class StaffRateDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'NURSE_RN' }) @Matches(/^[A-Z0-9_]{2,40}$/) cadre!: string;
  @ApiProperty({ example: 'Registered nurse' }) @IsString() @Length(2, 120) name!: string;
  @ApiProperty({ example: '850.00', description: 'Cost per hour, salary plus on-costs' }) @Matches(AMOUNT) hourlyRate!: string;
  @ApiProperty({ example: '2026-12-02' }) @IsDateString() effectiveFrom!: string;
}

export class ChangeRequestDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'Laboratory prices 2027' }) @IsString() @Length(3, 200) title!: string;
  @ApiProperty({ example: 'Reagent costs rose 12% in the new supply contract' }) @IsString() @Length(3, 2000) reason!: string;
  @ApiProperty({ example: '2027-01-01' }) @IsDateString() effectiveFrom!: string;
  @ApiPropertyOptional({ example: 'KES' }) @IsOptional() @Matches(/^[A-Za-z]{3}$/) currency?: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'The departmental review this request comes from' }) @IsOptional() @IsUUID() reviewId?: string | null;
}

export class CostDto {
  @ApiProperty({ enum: COST_KINDS }) @IsIn(COST_KINDS as unknown as string[]) kind!: (typeof COST_KINDS)[number];
  @ApiProperty({ example: 'GLOVE-STERILE', description: 'ITEM: item code; STAFF: cadre; OTHER: any label' }) @IsString() @Length(1, 60) ref!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 200) description?: string;
  @ApiProperty({ example: '2', description: 'ITEM and OTHER: units; STAFF: minutes' }) @Matches(QTY) quantity!: string;
  @ApiPropertyOptional({ example: '45.00', description: 'Leave out for ITEM and STAFF to use the cost list in force on the effective date' }) @IsOptional() @Matches(AMOUNT) unitCost?: string;
}

export class ChangeLineDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() serviceId!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Leave out for the cash price' }) @IsOptional() @IsUUID() payerId?: string | null;
  @ApiPropertyOptional({ example: 'SHA-INPATIENT' }) @IsOptional() @IsString() @Length(0, 40) schemeCode?: string | null;
  @ApiProperty({ example: '1500.00' }) @Matches(AMOUNT) proposedPrice!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 500) note?: string;
  @ApiPropertyOptional({ type: [CostDto] }) @IsOptional() @IsArray() @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => CostDto) costs?: CostDto[];
}

export class DecisionDto {
  @ApiProperty({ enum: ['APPROVE', 'REJECT'] }) @IsIn(['APPROVE', 'REJECT']) decision!: 'APPROVE' | 'REJECT';
  @ApiPropertyOptional({ description: 'Required when rejecting' }) @IsOptional() @IsString() @Length(0, 1000) note?: string;
}

export class NoteDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 1000) note?: string;
}

export class ScheduleDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'LAB' }) @IsString() @Length(1, 40) departmentCode!: string;
  @ApiProperty({ example: 'Laboratory' }) @IsString() @Length(0, 120) name!: string;
  @ApiProperty({ enum: REVIEW_FREQUENCIES }) @IsIn(REVIEW_FREQUENCIES as unknown as string[]) frequency!: string;
  @ApiProperty({ example: '2027-03-31' }) @IsDateString() firstDue!: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() ownerUserId?: string | null;
}

export class ScheduleUpdateDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 120) name?: string;
  @ApiPropertyOptional({ enum: REVIEW_FREQUENCIES }) @IsOptional() @IsIn(REVIEW_FREQUENCIES as unknown as string[]) frequency?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() firstDue?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() ownerUserId?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class ReviewCompleteDto {
  @ApiPropertyOptional({ example: '2026-12-02' }) @IsOptional() @IsDateString() completedOn?: string;
  @ApiProperty({ enum: ['NO_CHANGE', 'CHANGE_REQUESTED'] }) @IsIn(['NO_CHANGE', 'CHANGE_REQUESTED']) outcome!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 2000) notes?: string;
}

export class ExceptionResolveDto {
  @ApiProperty({ enum: ['CORRECTED', 'ACCEPTED'] }) @IsIn(['CORRECTED', 'ACCEPTED']) status!: string;
  @ApiProperty({ example: 'Credit note CN-1022 issued in CliniTrack' }) @IsString() @Length(3, 1000) resolution!: string;
}
