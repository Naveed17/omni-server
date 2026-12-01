import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash } from 'crypto';
import { DatabaseService } from '../database/database.service';
import { CloudSchemaService } from './cloud-schema.service';
import { CloudAuth, CloudRequest, DeviceRole, mapDeviceRow } from './cloud.types';

const ROLES_KEY = 'cloud:roles';
const PENDING_KEY = 'cloud:allowPending';

/** Only devices with one of these roles may call the route. */
export const CloudRoles = (...roles: DeviceRole[]) => SetMetadata(ROLES_KEY, roles);
/** A device still waiting for approval may call the route (e.g. to poll its own status). */
export const AllowPending = () => SetMetadata(PENDING_KEY, true);

/** The authenticated device + tenant, set by DeviceAuthGuard. */
export const Cloud = createParamDecorator((_: unknown, ctx: ExecutionContext): CloudAuth => {
  return ctx.switchToHttp().getRequest<CloudRequest>().cloud!;
});

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const SEEN_EVERY_MS = 60_000;

/**
 * Bearer device token → device + license. The token is looked up on every request, so a
 * revoked device or a disabled / expired license is locked out immediately. The tenant always
 * comes from the token, never from a header, body or query.
 */
@Injectable()
export class DeviceAuthGuard implements CanActivate {
  constructor(
    private readonly db: DatabaseService,
    private readonly schema: CloudSchemaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<CloudRequest>();
    const header = String(req.headers['authorization'] || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) throw new UnauthorizedException({ ok: false, code: 'no_token', error: 'Device token required.' });

    await this.schema.ensure();
    const res = await this.db.query(
      `SELECT d.*, l.is_enabled AS license_enabled, l.expires_at AS license_expires_at, l.user_name AS license_name
         FROM cloud_devices d JOIN licenses l ON l.id = d.license_id
        WHERE d.token_hash = $1`,
      [hashToken(token)],
    );
    const row = res.rows[0];
    if (!row) throw new UnauthorizedException({ ok: false, code: 'invalid_token', error: 'Unknown or replaced device token.' });
    if (row.status === 'revoked') {
      throw new UnauthorizedException({ ok: false, code: 'device_revoked', error: 'This device has been removed from the account.' });
    }
    if (!row.license_enabled) throw new ForbiddenException({ ok: false, code: 'license_disabled', error: 'License is disabled.' });
    if (row.license_expires_at && new Date(row.license_expires_at) < new Date()) {
      throw new ForbiddenException({ ok: false, code: 'license_expired', error: 'License has expired.' });
    }
    const allowPending = this.reflector.getAllAndOverride<boolean>(PENDING_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (row.status === 'pending' && !allowPending) {
      throw new ForbiddenException({ ok: false, code: 'device_pending', error: 'This device is waiting for approval from the admin.' });
    }
    const roles = this.reflector.getAllAndOverride<DeviceRole[]>(ROLES_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (roles?.length && !roles.includes(row.role)) {
      throw new ForbiddenException({ ok: false, code: 'wrong_role', error: `Not allowed for a ${row.role} device.` });
    }

    const device = mapDeviceRow(row);
    req.cloud = { device, licenseId: device.licenseId, licenseName: row.license_name || '' };

    if (!row.last_seen_at || Date.now() - new Date(row.last_seen_at).getTime() > SEEN_EVERY_MS) {
      this.db.query('UPDATE cloud_devices SET last_seen_at = NOW() WHERE id = $1', [device.id]).catch(() => undefined);
    }
    return true;
  }
}
