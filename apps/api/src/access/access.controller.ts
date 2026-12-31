import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsIn, IsOptional, IsString, IsUUID, Length, Matches, ValidateIf } from 'class-validator';
import { Permission, USERNAME_PATTERN } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { AccessService } from './access.service';

const USERNAME_MESSAGE = 'username must be 3 to 40 lower-case letters, digits, dots, dashes or underscores, starting with a letter or digit';

export class CreateUserDto {
  @ApiProperty({ example: 'jane.wanjiku@hospital.example' }) @IsEmail() @Length(3, 254) email!: string;
  @ApiProperty({ example: 'Jane Wanjiku' }) @IsString() @Length(2, 120) displayName!: string;
  @ApiPropertyOptional({ example: 'jwanjiku', description: 'For password sign-in; the email works as well' }) @IsOptional() @Matches(USERNAME_PATTERN, { message: USERNAME_MESSAGE }) username?: string;
}
export class UpdateUserDto {
  @ApiPropertyOptional() @IsOptional() @IsEmail() @Length(3, 254) email?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 120) displayName?: string;
  @ApiPropertyOptional({ description: 'Empty: no username, the person signs in with their email' }) @ValidateIf((o: UpdateUserDto) => o.username !== undefined && o.username !== '') @Matches(USERNAME_PATTERN, { message: USERNAME_MESSAGE }) username?: string;
}
export class ReasonDto {
  @ApiProperty() @IsString() @Length(3, 500) reason!: string;
}
export class AccessRequestDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() userId!: string;
  @ApiProperty({ enum: ['GRANT', 'REVOKE', 'ENABLE', 'PASSWORD'] }) @IsIn(['GRANT', 'REVOKE', 'ENABLE', 'PASSWORD']) kind!: 'GRANT' | 'REVOKE' | 'ENABLE' | 'PASSWORD';
  @ApiPropertyOptional({ example: 'AP_OFFICER' }) @IsOptional() @IsString() @Length(2, 60) role?: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Empty: every company' }) @IsOptional() @IsUUID() companyId?: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Empty: every facility of the company' }) @IsOptional() @IsUUID() facilityId?: string;
  @ApiProperty({ example: 'Joins the AP team from 1 December' }) @IsString() @Length(5, 1000) justification!: string;
}
export class DecisionDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(3, 500) note?: string;
}
export class RejectDto {
  @ApiProperty() @IsString() @Length(3, 500) note!: string;
}

@ApiTags('access')
@ApiBearerAuth()
@Controller('access')
export class AccessController {
  constructor(private readonly access: AccessService) {}

  @Get('roles')
  @RequirePermissions(Permission.USER_READ)
  @ApiOperation({ summary: 'Roles that can be granted, their permissions and the separation-of-duties rules' })
  roles() {
    return this.access.catalogue();
  }

  @Get('users')
  @RequirePermissions(Permission.USER_READ)
  @ApiOperation({ summary: 'Users with their roles, sign-in and session state (the access review)' })
  users(@CurrentUser() u: AuthUser, @Query('companyId') companyId?: string, @Query('search') search?: string, @Query('status') status?: 'active' | 'disabled') {
    return this.access.listUsers(u, { companyId: companyId || undefined, search: search || undefined, status: status === 'active' || status === 'disabled' ? status : undefined });
  }

  @Get('users/:id')
  @RequirePermissions(Permission.USER_READ)
  user(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.access.getUser(u, id);
  }

  @Post('users')
  @RequirePermissions(Permission.USER_MANAGE)
  @ApiOperation({ summary: 'Add a user (no roles until a grant is approved)' })
  create(@CurrentUser() u: AuthUser, @Body() dto: CreateUserDto) {
    return this.access.createUser(u, dto);
  }

  @Patch('users/:id')
  @RequirePermissions(Permission.USER_MANAGE)
  update(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateUserDto) {
    return this.access.updateUser(u, id, dto);
  }

  @Post('users/:id/disable')
  @RequirePermissions(Permission.USER_MANAGE)
  @ApiOperation({ summary: 'Disable a user at once and end their sessions' })
  disable(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.access.disable(u, id, dto.reason);
  }

  @Post('users/:id/unlink')
  @RequirePermissions(Permission.USER_MANAGE)
  @ApiOperation({ summary: 'Forget the linked SynergyOne identity; the next sign-in links again by email' })
  unlink(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.access.unlink(u, id, dto.reason);
  }

  @Get('requests')
  @RequirePermissions(Permission.USER_READ)
  requests(@CurrentUser() u: AuthUser, @Query('status') status?: string, @Query('userId') userId?: string) {
    return this.access.listRequests(u, { status: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(status ?? '') ? status : undefined, userId: userId || undefined });
  }

  @Post('requests')
  @RequirePermissions(Permission.USER_MANAGE)
  @ApiOperation({ summary: 'Ask for a role to be granted or removed, a user to be enabled, or a temporary password' })
  request(@CurrentUser() u: AuthUser, @Body() dto: AccessRequestDto) {
    return this.access.request(u, dto);
  }

  @Post('requests/:id/approve')
  @RequirePermissions(Permission.USER_APPROVE)
  @ApiOperation({ summary: 'Approve a request. For a PASSWORD request the answer carries temporaryPassword, shown once' })
  approve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.access.approve(u, id, dto.note);
  }

  @Post('requests/:id/reject')
  @RequirePermissions(Permission.USER_APPROVE)
  reject(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RejectDto) {
    return this.access.reject(u, id, dto.note);
  }

  @Post('requests/:id/cancel')
  @RequirePermissions(Permission.USER_MANAGE)
  cancel(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.access.cancel(u, id);
  }
}
