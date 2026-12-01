import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  HttpCode,
  Injectable,
  Module,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type { Request } from 'express';

/**
 * Login for the support portal (/api/admin/*). One portal password from the environment:
 *   PORTAL_ADMIN_PASSWORD   the password support types on the portal login page
 *   PORTAL_SESSION_SECRET   random string (32+ chars) that signs the session tokens
 * A login returns a signed token valid for SESSION_HOURS. Without both variables every admin
 * route answers 503 (closed, never open). Changing PORTAL_SESSION_SECRET signs everyone out.
 */
const SESSION_HOURS = 12;
const FAILED_LOGIN_DELAY_MS = 600;

function config(): { password: string; secret: string } | null {
  const password = process.env.PORTAL_ADMIN_PASSWORD || '';
  const secret = process.env.PORTAL_SESSION_SECRET || '';
  if (password.length < 8 || secret.length < 32) return null;
  return { password, secret };
}

function notConfigured() {
  return new ServiceUnavailableException({
    ok: false,
    code: 'portal_auth_not_configured',
    error: 'Portal login is not set up: add PORTAL_ADMIN_PASSWORD (8+ chars) and PORTAL_SESSION_SECRET (32+ chars) to the server environment.',
  });
}

const sign = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('base64url');

function sameText(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

export function issuePortalToken(secret: string, now = Date.now()): { token: string; expiresAt: string } {
  const exp = now + SESSION_HOURS * 3_600_000;
  const body = `v1.${exp}.${randomBytes(9).toString('base64url')}`;
  return { token: `${body}.${sign(secret, body)}`, expiresAt: new Date(exp).toISOString() };
}

export function verifyPortalToken(secret: string, token: string, now = Date.now()): boolean {
  const parts = String(token || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return false;
  const body = parts.slice(0, 3).join('.');
  if (!sameText(parts[3], sign(secret, body))) return false;
  return Number(parts[1]) > now;
}

@Injectable()
export class PortalAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const cfg = config();
    if (!cfg) throw notConfigured();
    const req = ctx.switchToHttp().getRequest<Request>();
    const header = String(req.headers['authorization'] || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token || !verifyPortalToken(cfg.secret, token)) {
      throw new UnauthorizedException({ ok: false, code: 'portal_login_required', error: 'Sign in to the portal.' });
    }
    return true;
  }
}

@Controller('api/portal-auth')
export class PortalAuthController {
  @Post('login')
  @HttpCode(200)
  async login(@Body('password') password?: string) {
    const cfg = config();
    if (!cfg) throw notConfigured();
    if (!password || !sameText(String(password), cfg.password)) {
      // Slows password guessing (the serverless functions keep no per-IP state)
      await new Promise((r) => setTimeout(r, FAILED_LOGIN_DELAY_MS));
      throw new UnauthorizedException({ ok: false, code: 'bad_password', error: 'Wrong portal password.' });
    }
    return { ok: true, ...issuePortalToken(cfg.secret) };
  }

  @Get('me')
  @UseGuards(PortalAuthGuard)
  me() {
    return { ok: true };
  }
}

@Module({
  controllers: [PortalAuthController],
  providers: [PortalAuthGuard],
  exports: [PortalAuthGuard],
})
export class PortalAuthModule {}
