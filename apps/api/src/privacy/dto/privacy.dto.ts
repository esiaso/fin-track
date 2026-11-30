import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, Min } from 'class-validator';
import { DATA_REQUEST_KINDS, DataRequestKind, RETENTION_CLASSES, SUBJECT_TYPES, SubjectType } from '@fintrack/shared';

const CLASSES = RETENTION_CLASSES.map((c) => c.code);

export class RetentionPolicyDto {
  @ApiProperty({ example: 365, description: 'Days to keep; not below the class minimum' }) @IsInt() @Min(30) @Max(36500) retainDays!: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
  @ApiProperty({ description: 'Why the policy changed (minuted)' }) @IsString() @Length(5, 500) note!: string;
}

export class LegalHoldDto {
  @ApiPropertyOptional({ description: 'Limit the hold to one company; omit for all' }) @IsOptional() @IsUUID() companyId?: string;
  @ApiPropertyOptional({ enum: CLASSES, description: 'Limit the hold to one record class; omit for all' }) @IsOptional() @IsIn(CLASSES) recordClass?: string;
  @ApiProperty({ example: 'KRA audit 2026, notice ref 1234' }) @IsString() @Length(5, 500) reason!: string;
}

export class ReleaseHoldDto {
  @ApiProperty() @IsString() @Length(5, 500) note!: string;
}

export class DataRequestDto {
  @ApiProperty() @IsUUID() companyId!: string;
  @ApiProperty({ enum: SUBJECT_TYPES }) @IsIn(SUBJECT_TYPES) subjectType!: SubjectType;
  @ApiProperty({ description: 'Pseudonymous patient or employee reference, or doctor code', example: 'PT-REF-0001' }) @IsString() @Length(1, 120) subjectRef!: string;
  @ApiProperty({ enum: DATA_REQUEST_KINDS }) @IsIn(DATA_REQUEST_KINDS) kind!: DataRequestKind;
  @ApiPropertyOptional({ description: 'Date received (defaults to today)' }) @IsOptional() @IsDateString() receivedOn?: string;
  @ApiPropertyOptional({ example: 'Email to dpo@' }) @IsOptional() @IsString() @Length(1, 120) channel?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 2000) details?: string;
}

export class CloseRequestDto {
  @ApiProperty({ enum: ['FULFILLED', 'REJECTED'] }) @IsIn(['FULFILLED', 'REJECTED']) outcome!: 'FULFILLED' | 'REJECTED';
  @ApiProperty({ description: 'Response given to the person, or the legal ground for refusing (e.g. records kept under tax law)' }) @IsString() @Length(10, 2000) note!: string;
}
