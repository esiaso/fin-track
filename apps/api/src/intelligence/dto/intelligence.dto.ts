import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min } from 'class-validator';
import { FINDING_CATEGORY_LABEL, FINDING_DOMAINS, FINDING_OUTCOMES, FINDING_RISKS, FindingDomain, FindingOutcome } from '@fintrack/shared';

const STATUSES = ['ACTIVE', 'OPEN', 'ASSIGNED', 'INVESTIGATING', 'AWAITING_REVIEW', 'CLOSED'];

export class RequestRunDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ example: '2026-11-30', description: 'Analyse the records up to this date; today when left out' }) @IsOptional() @IsDateString({ strict: true }) asOf?: string;
}
export class FindingsQuery {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiPropertyOptional({ enum: STATUSES, description: 'ACTIVE: everything not closed' }) @IsOptional() @IsIn(STATUSES) status?: string;
  @ApiPropertyOptional({ enum: FINDING_RISKS }) @IsOptional() @IsIn([...FINDING_RISKS]) risk?: string;
  @ApiPropertyOptional({ enum: FINDING_DOMAINS }) @IsOptional() @IsIn([...FINDING_DOMAINS]) domain?: string;
  @ApiPropertyOptional({ enum: Object.keys(FINDING_CATEGORY_LABEL) }) @IsOptional() @IsIn(Object.keys(FINDING_CATEGORY_LABEL)) category?: string;
  @ApiPropertyOptional({ enum: ['me', 'none'] }) @IsOptional() @IsIn(['me', 'none']) assignedTo?: string;
  @ApiPropertyOptional({ description: 'Part of a finding number, title or transaction reference' }) @IsOptional() @IsString() @MaxLength(100) search?: string;
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10_000) page?: number;
}
export class AssignFindingDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() userId!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) note?: string;
}
export class ConcludeFindingDto {
  @ApiProperty({ enum: FINDING_OUTCOMES }) @IsIn([...FINDING_OUTCOMES]) outcome!: FindingOutcome;
  @ApiProperty({ description: 'What was checked and what was done about it' }) @IsString() @Length(10, 4000) resolution!: string;
}
export class FindingNoteDto {
  @ApiProperty() @IsString() @Length(3, 2000) note!: string;
}
export class DraftJournalDto {
  @ApiPropertyOptional({ example: '2026-12-01', description: 'Date of the correcting journal; today when left out' }) @IsOptional() @IsDateString({ strict: true }) journalDate?: string;
}
export class DomainOfficerDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ enum: FINDING_DOMAINS }) @IsIn([...FINDING_DOMAINS]) domain!: FindingDomain;
  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'Null: new findings start unassigned' }) @IsOptional() @IsUUID() userId?: string | null;
}
