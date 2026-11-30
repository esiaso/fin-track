import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Permission, permissionsFor } from '@fintrack/shared';
import { IS_PUBLIC, PERMISSIONS } from './decorators';
import { AuthUser, RoleGrant } from './auth.types';
import { directTokensAllowed, SessionsService } from './sessions.service';

/**
 * Global guard: verifies a Bearer JWT (a FinTrack session opened by SynergyOne sign-in, or in development a seeded token)
 * and checks route permissions. Facility/company scoping is checked in services via ScopeService.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly sessions: SessionsService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers['authorization'];
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException('Missing bearer token');
    let payload: { sub: string; sid?: string; exp?: number; email?: string; roles?: RoleGrant[] };
    try {
      payload = await this.jwt.verifyAsync(header.slice(7));
    } catch {
      throw new UnauthorizedException('Invalid token');
    }
    // Tokens must say who they are for and when they stop working; a token without an expiry never would.
    if (typeof payload.sub !== 'string' || !payload.sub || typeof payload.exp !== 'number') throw new UnauthorizedException('Invalid token');
    if (!Array.isArray(payload.roles ?? [])) throw new UnauthorizedException('Invalid token');
    if (payload.sid !== undefined && typeof payload.sid !== 'string') throw new UnauthorizedException('Invalid token');
    // A single sign-on session must still be open; any token is refused once its user is disabled.
    if (!payload.sid && !directTokensAllowed()) throw new UnauthorizedException('Sign in through SynergyOne');
    if (!(await this.sessions.isCurrent(payload.sub, payload.sid))) throw new UnauthorizedException('Session ended');
    const roles = payload.roles ?? [];
    const user: AuthUser = {
      id: payload.sub,
      email: payload.email,
      sessionId: payload.sid,
      roles,
      permissions: permissionsFor(roles.map((r) => r.role)),
    };
    req.user = user;

    const required = this.reflector.getAllAndOverride<Permission[]>(PERMISSIONS, [ctx.getHandler(), ctx.getClass()]) ?? [];
    const missing = required.filter((p) => !user.permissions.has(p));
    if (missing.length) throw new ForbiddenException(`Missing permission(s): ${missing.join(', ')}`);
    return true;
  }
}
