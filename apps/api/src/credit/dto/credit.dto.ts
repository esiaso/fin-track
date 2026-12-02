import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsDateString, IsEmail, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min, ValidateNested } from 'class-validator';

const DEC = /^\d{1,14}(\.\d{1,4})?$/;

export class CompanyDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
}

export class CreditSettingsDto extends CompanyDto {
  @ApiProperty({ example: '90', description: 'Exposure at or above this % of the limit puts the account on watch' }) @Matches(DEC) watchUtilisationPct!: string;
  @ApiProperty({ example: 60 }) @IsInt() @Min(0) @Max(3650) watchOverdueDays!: number;
  @ApiProperty({ example: 90 }) @IsInt() @Min(0) @Max(3650) suspendOverdueDays!: number;
  @ApiProperty({ example: '500000', description: 'Write-offs above this (base currency) need a second approver' }) @Matches(DEC) writeOffSecondApprovalAbove!: string;
}

export class ContactDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 200) contactName?: string;
  @ApiPropertyOptional() @IsOptional() @IsEmail() contactEmail?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 500) postalAddress?: string;
}

export class CreditReviewDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() payerId!: string;
  @ApiProperty({ example: '2000000' }) @Matches(DEC) creditLimit!: string;
  @ApiProperty({ example: '2027-06-30', description: 'Next review date' }) @IsDateString() reviewDate!: string;
  @ApiProperty({ description: 'Credit assessment: payment history, financial standing, contract terms' }) @IsString() @Length(10, 4000) assessment!: string;
}

export class DecisionDto {
  @ApiPropertyOptional({ description: 'Required to reject' }) @IsOptional() @IsString() @Length(3, 1000) note?: string;
}

export class ReasonDto {
  @ApiProperty() @IsString() @Length(3, 1000) reason!: string;
}

export class TemplateVersionDto {
  @ApiProperty() @IsString() @Length(3, 300) subject!: string;
  @ApiProperty({ description: 'Wording; placeholders in {{ }} from the list on GET /credit/templates' }) @IsString() @Length(20, 20000) body!: string;
  @ApiProperty({ description: 'Why the wording changed' }) @IsString() @Length(5, 1000) reason!: string;
}

export class DunningRuleDto {
  @ApiProperty({ example: 1 }) @IsInt() @Min(1) @Max(20) step!: number;
  @ApiProperty({ example: 'STATEMENT' }) @Matches(/^[A-Z0-9_]{2,40}$/) code!: string;
  @ApiProperty({ example: 'Statement of account' }) @IsString() @Length(2, 120) name!: string;
  @ApiProperty({ example: 30 }) @IsInt() @Min(0) @Max(3650) daysOverdue!: number;
  @ApiProperty({ example: 'STATEMENT' }) @Matches(/^[A-Z0-9_]{2,40}$/) templateCode!: string;
  @ApiProperty() @IsBoolean() active!: boolean;
}

export class DunningRulesDto extends CompanyDto {
  @ApiProperty({ type: [DunningRuleDto] }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => DunningRuleDto) rules!: DunningRuleDto[];
}

export class DunningRunDto extends CompanyDto {
  @ApiPropertyOptional({ example: '2026-12-02', description: 'Defaults to today' }) @IsOptional() @IsDateString() asOf?: string;
}

export class LetterIdsDto extends CompanyDto {
  @ApiPropertyOptional({ type: [String], description: 'Omit for every letter waiting (email: queued or failed; print: queued for print)' }) @IsOptional() @IsArray() @ArrayMaxSize(500) @IsUUID('all', { each: true }) ids?: string[];
}

export class InstalmentDto {
  @ApiProperty({ example: '2027-01-15' }) @IsDateString() dueDate!: string;
  @ApiProperty({ example: '50000' }) @Matches(DEC) amount!: string;
}

export class PaymentPlanDto extends CompanyDto {
  @ApiProperty({ enum: ['PAYER', 'PATIENT'] }) @IsIn(['PAYER', 'PATIENT']) party!: 'PAYER' | 'PATIENT';
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() payerId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 80) patientRef?: string;
  @ApiPropertyOptional({ example: 'KES' }) @IsOptional() @Matches(/^[A-Z]{3}$/) currency?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 1000) note?: string;
  @ApiProperty({ type: [InstalmentDto] }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(36) @ValidateNested({ each: true }) @Type(() => InstalmentDto) instalments!: InstalmentDto[];
}
