import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, Length, Matches } from 'class-validator';
import { Request } from 'express';
import { Permission } from '@fintrack/shared';
import { CurrentUser, Public, RequirePermissions } from './decorators';
import { AuthUser } from './auth.types';
import { PasswordsService, passwordLoginAllowed } from './passwords.service';
import { SessionsService } from './sessions.service';

export class SignInDto {
  @ApiProperty({ description: 'Authorization code returned by the identity provider' }) @IsString() @Length(1, 4096) code!: string;
  @ApiProperty({ description: 'PKCE code verifier (RFC 7636)' }) @Matches(/^[A-Za-z0-9\-._~]{43,128}$/) codeVerifier!: string;
  @ApiProperty({ example: 'https://fintrack.example/login/callback' }) @IsString() @Length(8, 2048) redirectUri!: string;
  @ApiProperty({ description: 'The nonce sent with the authorization request' }) @IsString() @Length(16, 256) nonce!: string;
}

export class PasswordSignInDto {
  @ApiProperty({ description: 'Username or work email', example: 'jwanjiku' }) @IsString() @Length(1, 254) username!: string;
  @ApiProperty() @IsString() @Length(1, 200) password!: string;
  @ApiPropertyOptional({ description: 'Needed to replace a temporary password at first sign-in' }) @IsOptional() @IsString() @Length(1, 200) newPassword?: string;
}

export class ChangePasswordDto {
  @ApiPropertyOptional({ description: 'Left out only when setting a first password' }) @IsOptional() @IsString() @Length(1, 200) currentPassword?: string;
  @ApiProperty() @IsString() @Length(1, 200) newPassword!: string;
}

export class RevokeSessionsDto {
  @ApiProperty({ example: 'Left the organisation' }) @IsString() @Length(3, 200) reason!: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly sessions: SessionsService,
    private readonly passwords: PasswordsService,
  ) {}

  @Public()
  @Get('config')
  @ApiOperation({ summary: 'Ways to sign in, for the sign-in page (nothing secret)' })
  async config() {
    return { ...(await this.sessions.config()), passwordLogin: passwordLoginAllowed() };
  }

  @Public()
  @Post('session')
  @ApiOperation({ summary: 'Complete SynergyOne sign-in: exchange the authorization code and open a FinTrack session' })
  signIn(@Body() dto: SignInDto, @Req() req: Request) {
    return this.sessions.signIn(dto, { address: req.ip, userAgent: req.headers['user-agent'] });
  }

  @Public()
  @Post('password-session')
  @HttpCode(200)
  @ApiOperation({ summary: 'Sign in with a username (or email) and password. A temporary password answers passwordChangeRequired until newPassword is sent with it' })
  passwordSignIn(@Body() dto: PasswordSignInDto, @Req() req: Request) {
    return this.passwords.signIn(dto, { address: req.ip, userAgent: req.headers['user-agent'] });
  }

  @ApiBearerAuth()
  @Post('password')
  @HttpCode(200)
  @ApiOperation({ summary: 'Change your own password, or set a first one just after signing in with SynergyOne; ends your other sessions' })
  changePassword(@CurrentUser() u: AuthUser, @Body() dto: ChangePasswordDto) {
    return this.passwords.change(u, dto);
  }

  @ApiBearerAuth()
  @Post('logout')
  @HttpCode(200)
  @ApiOperation({ summary: 'End the current FinTrack session' })
  logout(@CurrentUser() u: AuthUser) {
    return this.sessions.signOut(u);
  }

  @ApiBearerAuth()
  @Get('me')
  @ApiOperation({ summary: 'Who is signed in, with their roles and session' })
  me(@CurrentUser() u: AuthUser) {
    return this.sessions.me(u);
  }

  @ApiBearerAuth()
  @Post('users/:id/revoke-sessions')
  @HttpCode(200)
  @RequirePermissions(Permission.USER_SESSIONS_MANAGE)
  @ApiOperation({ summary: "End all of a user's open sessions" })
  revoke(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RevokeSessionsDto) {
    return this.sessions.revokeAll(u, id, dto.reason);
  }
}
