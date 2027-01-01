import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { AuthGuard } from './auth.guard';
import { AuthController } from './auth.controller';
import { OidcService } from './oidc.service';
import { PasswordsService } from './passwords.service';
import { SessionsService } from './sessions.service';

const issuer = process.env.JWT_ISSUER ?? 'fintrack';
const audience = process.env.JWT_AUDIENCE || undefined;
// Pin the algorithm so a token cannot choose its own (no "none", no key confusion).
const algorithm = (process.env.JWT_ALGORITHM ?? 'HS256') as 'HS256' | 'HS384' | 'HS512';

@Global()
@Module({
  imports: [
    JwtModule.register({
      secret: process.env.JWT_SECRET ?? 'change-me-dev-only',
      verifyOptions: { issuer, audience, algorithms: [algorithm], clockTolerance: 30 },
      signOptions: { issuer, algorithm, expiresIn: '8h', ...(audience ? { audience } : {}) },
    }),
  ],
  controllers: [AuthController],
  providers: [OidcService, SessionsService, PasswordsService, { provide: APP_GUARD, useClass: AuthGuard }],
  exports: [JwtModule, SessionsService],
})
export class AuthModule {}
