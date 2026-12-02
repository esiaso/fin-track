import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';

const DEC = /^\d{1,14}(\.\d{1,4})?$/;
const CODE = /^[A-Z0-9_]{3,40}$/;

export class FopOwnerDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Omit for company-wide; only for KPIs measured per facility' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiProperty({ example: 'CREDIT_DSO' }) @Matches(CODE) kpiCode!: string;
  @ApiProperty({ format: 'uuid', description: 'Must hold the KPI owner role' }) @IsUUID() userId!: string;
  @ApiProperty({ example: '2026-12-01' }) @IsDateString() effectiveFrom!: string;
}

export class FopEndOwnerDto {
  @ApiProperty({ example: '2026-12-31' }) @IsDateString() effectiveTo!: string;
}

export class FopTargetDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Omit for company-wide' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiProperty({ example: 'CREDIT_DSO' }) @Matches(CODE) kpiCode!: string;
  @ApiProperty({ example: '45', description: 'In the KPI unit (percent, hours, days)' }) @Matches(DEC) target!: string;
  @ApiProperty({ example: '10', description: 'Amber band: how far past the target still counts as amber' }) @Matches(DEC) amber!: string;
  @ApiProperty({ example: '2026-12-01' }) @IsDateString() effectiveFrom!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 1000) note?: string;
}

export class FopDefaultsDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: '2026-12-01' }) @IsDateString() effectiveFrom!: string;
}

export class FopDecisionDto {
  @ApiPropertyOptional({ description: 'Required to reject' }) @IsOptional() @IsString() @Length(3, 1000) note?: string;
}

export class FopCompanyDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
}
