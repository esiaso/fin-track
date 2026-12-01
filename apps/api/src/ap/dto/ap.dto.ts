import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsDateString, IsEnum, IsIn, IsOptional, IsString, IsUUID, Length, Matches, ValidateNested } from 'class-validator';

const AMOUNT = /^\d{1,16}(\.\d{1,4})?$/;

export class NoteDto {
  @ApiProperty() @IsString() @Length(3, 500) note!: string;
}

export class ControlDto {
  @ApiProperty({ enum: ['NONE', 'DISPUTED', 'ON_HOLD'] }) @IsIn(['NONE', 'DISPUTED', 'ON_HOLD']) state!: 'NONE' | 'DISPUTED' | 'ON_HOLD';
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}

export class RunItemDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() invoiceId!: string;
  @ApiProperty({ example: '1000.00' }) @Matches(AMOUNT) amount!: string;
}

export class CreateRunDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ example: '2026-11-30' }) @IsDateString({ strict: true }) paymentDate!: string;
  @ApiProperty({ example: 'KES' }) @Length(3, 3) currency!: string;
  @ApiPropertyOptional({ enum: ['BANK_TRANSFER', 'MPESA', 'CHEQUE'] }) @IsOptional() @IsEnum(['BANK_TRANSFER', 'MPESA', 'CHEQUE']) method?: 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE';
  @ApiPropertyOptional({ example: 'BANK:DEFAULT' }) @IsOptional() @Matches(/^BANK:[A-Z0-9_]+$/) bankMappingKey?: string;
  @ApiProperty({ type: [RunItemDto] }) @ValidateNested({ each: true }) @Type(() => RunItemDto) @ArrayMinSize(1) items!: RunItemDto[];
}

export class ItemResultDto {
  @ApiProperty({ enum: ['PAID', 'FAILED'], description: 'FAILED on a PAID item records a bank return and reverses the payment' })
  @IsIn(['PAID', 'FAILED']) status!: 'PAID' | 'FAILED';
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 120) bankReference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 500) reason?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString({ strict: true }) valueDate?: string;
}

export class CreatePrepaymentDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() companyId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() facilityId!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() supplierId!: string;
  @ApiPropertyOptional({ description: 'PO the deposit is for (same supplier and currency)' }) @IsOptional() @IsString() @Length(1, 60) poNumber?: string;
  @ApiProperty({ example: 'KES' }) @Length(3, 3) currency!: string;
  @ApiProperty({ example: '500000.00', description: 'Amount before VAT' }) @Matches(AMOUNT) subtotal!: string;
  @ApiPropertyOptional({ example: '80000.00' }) @IsOptional() @Matches(AMOUNT) taxAmount?: string;
  @ApiProperty({ example: '30% deposit on PO-26-0311 per contract clause 4' }) @IsString() @Length(3, 500) purpose!: string;
  @ApiPropertyOptional({ example: '2026-12-01' }) @IsOptional() @IsDateString({ strict: true }) requestDate?: string;
  @ApiPropertyOptional({ example: '2026-12-05' }) @IsOptional() @IsDateString({ strict: true }) dueDate?: string;
}

export class ApplyPrepaymentDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() invoiceId!: string;
  @ApiProperty({ example: '150000.00' }) @Matches(AMOUNT) amount!: string;
}

export class RetentionReleaseDto {
  @ApiProperty({ example: '25000.00' }) @Matches(AMOUNT) amount!: string;
  @ApiProperty({ example: 'Defects liability period ended 30 Nov 2026' }) @IsString() @Length(3, 500) reason!: string;
}

export class DecisionDto {
  @ApiProperty({ enum: ['APPROVED', 'REJECTED'] }) @IsIn(['APPROVED', 'REJECTED']) decision!: 'APPROVED' | 'REJECTED';
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(3, 500) note?: string;
}
