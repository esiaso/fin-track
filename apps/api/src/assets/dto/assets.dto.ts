import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min } from 'class-validator';

const AMOUNT = /^\d{1,16}(\.\d{1,4})?$/;
const METHODS = ['STRAIGHT_LINE', 'REDUCING_BALANCE'] as const;

export class AssetCategoryDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: 'BUILDINGS' }) @IsString() @Matches(/^[A-Za-z0-9_-]{2,40}$/) code!: string;
  @ApiProperty({ example: 'Buildings and improvements' }) @IsString() @Length(2, 120) name!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() costAccountId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() accumAccountId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() expenseAccountId!: string;
  @ApiPropertyOptional({ enum: METHODS }) @IsOptional() @IsIn(METHODS) method?: 'STRAIGHT_LINE' | 'REDUCING_BALANCE';
  @ApiProperty({ example: 60 }) @IsInt() @Min(1) @Max(1200) usefulLifeMonths!: number;
  @ApiPropertyOptional({ example: '0.25', description: 'Reducing balance only: annual rate as a fraction' }) @IsOptional() @IsString() annualRate?: string;
}

export class AssetCategoryUpdateDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 120) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(1200) usefulLifeMonths?: number;
  @ApiPropertyOptional({ enum: METHODS }) @IsOptional() @IsIn(METHODS) method?: 'STRAIGHT_LINE' | 'REDUCING_BALANCE';
  @ApiPropertyOptional() @IsOptional() @IsString() annualRate?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class CapitaliseDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() categoryId!: string;
  @ApiProperty({ enum: ['AP_INVOICE', 'RECLASS', 'OPENING'] }) @IsIn(['AP_INVOICE', 'RECLASS', 'OPENING']) source!: 'AP_INVOICE' | 'RECLASS' | 'OPENING';
  @ApiProperty({ example: 'Patient monitor, ICU bay 4' }) @IsString() @Length(2, 300) description!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Defaults to the invoice facility' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiPropertyOptional({ example: 'NBO-ICU-0042' }) @IsOptional() @IsString() @Length(1, 60) tagNo?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 120) serialNo?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() apInvoiceId?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) apInvoiceLineNo?: number;
  @ApiPropertyOptional({ format: 'uuid', description: 'Reclassification: the account the cost is in now (e.g. capital work in progress)' }) @IsOptional() @IsUUID() sourceAccountId?: string;
  @ApiPropertyOptional({ example: '415000.00', description: 'Base currency. Defaults to what is left on the invoice line.' }) @IsOptional() @Matches(AMOUNT) cost?: string;
  @ApiProperty({ example: '2026-12-01' }) @IsDateString() inServiceDate!: string;
  @ApiPropertyOptional({ example: '2026-12-01', description: 'Date of the capitalisation journal' }) @IsOptional() @IsDateString() postingDate?: string;
  @ApiPropertyOptional({ example: '0' }) @IsOptional() @Matches(AMOUNT) residualValue?: string;
  @ApiPropertyOptional({ example: 60 }) @IsOptional() @IsInt() @Min(1) @Max(1200) usefulLifeMonths?: number;
  @ApiPropertyOptional({ example: '0', description: 'Opening assets: accumulated depreciation brought in' }) @IsOptional() @Matches(AMOUNT) openingAccumulated?: string;
  @ApiPropertyOptional({ description: 'Opening assets: cost and accumulated depreciation are already in the ledger' }) @IsOptional() @IsBoolean() openingInLedger?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 500) note?: string;
}

export class AssetRejectDto {
  @ApiProperty({ example: 'Wrong category' }) @IsString() @Length(3, 1000) reason!: string;
}

export class AssetTransferDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() toFacilityId!: string;
  @ApiProperty({ example: '2026-12-15' }) @IsDateString() transferDate!: string;
  @ApiProperty({ example: 'Moved to the Kisumu theatre' }) @IsString() @Length(3, 500) reason!: string;
}

export class AssetDisposalDto {
  @ApiProperty({ example: '2026-12-20' }) @IsDateString() disposalDate!: string;
  @ApiPropertyOptional({ example: '25000.00', description: 'Base currency; 0 for scrapping' }) @IsOptional() @Matches(AMOUNT) proceeds?: string;
  @ApiPropertyOptional({ example: 'BANK:DEFAULT' }) @IsOptional() @Matches(/^BANK:[A-Z0-9_]+$/) bankMappingKey?: string;
  @ApiProperty({ example: 'Sold to staff after replacement' }) @IsString() @Length(3, 500) reason!: string;
}

export class DepreciationPrepareDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() periodId!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 500) note?: string;
}
