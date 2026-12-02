import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Length, Matches, Min } from 'class-validator';
import { POLICY_RULES } from '@fintrack/shared';

const DEC = /^\d{1,14}(\.\d{1,4})?$/;

export class RuleProposalDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Only for rules a facility may override' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiProperty({ enum: POLICY_RULES.map((r) => r.key) }) @IsIn(POLICY_RULES.map((r) => r.key)) key!: string;
  @ApiProperty({ example: '500000' }) @IsString() @Length(1, 20) value!: string;
  @ApiProperty({ example: '2027-01-01' }) @IsDateString() effectiveFrom!: string;
  @ApiProperty() @IsString() @Length(5, 1000) reason!: string;
}

export class NoteDto {
  @ApiPropertyOptional({ description: 'Required to reject' }) @IsOptional() @IsString() @Length(3, 1000) note?: string;
}

export class RequiredNoteDto {
  @ApiProperty() @IsString() @Length(3, 1000) note!: string;
}

export class FreezeDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ example: '2026-11-23', description: 'A Monday; defaults to this week' }) @IsOptional() @IsDateString() asOf?: string;
}

export class FloatDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() facilityId!: string;
  @ApiProperty({ example: 'PC-NBO-OPD' }) @Matches(/^[A-Z0-9-]{2,30}$/) code!: string;
  @ApiProperty({ example: 'Nairobi outpatient petty cash' }) @IsString() @Length(3, 120) name!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() custodianId!: string;
  @ApiProperty({ example: '30000' }) @Matches(DEC) imprest!: string;
  @ApiProperty({ format: 'uuid', description: 'The petty cash asset account' }) @IsUUID() accountId!: string;
  @ApiPropertyOptional({ example: 'BANK:DEFAULT', description: 'Bank the float is funded and replenished from' }) @IsOptional() @Matches(/^BANK:[A-Z0-9_]+$/) bankMappingKey?: string;
}

export class VoucherDto {
  @ApiProperty({ example: '2026-12-01' }) @IsDateString() voucherDate!: string;
  @ApiProperty() @IsString() @Length(2, 120) payee!: string;
  @ApiProperty() @IsString() @Length(3, 300) description!: string;
  @ApiProperty({ format: 'uuid', description: 'Expense account' }) @IsUUID() accountId!: string;
  @ApiProperty({ example: '1500' }) @Matches(DEC) amount!: string;
}

export class CountDto {
  @ApiProperty({ example: { '1000': 12, '500': 4, '50': 3 }, description: 'Number of each note and coin' }) @IsObject() denominations!: Record<string, number>;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 120) witnessName?: string;
  @ApiPropertyOptional({ description: 'Required when the count differs' }) @IsOptional() @IsString() @Length(3, 1000) note?: string;
}

export class WeeksDto {
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) weeks?: number;
}
