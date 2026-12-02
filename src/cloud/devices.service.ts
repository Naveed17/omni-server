import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { DatabaseService } from '../database/database.service';
import { LicenseRepository } from '../license/license.repository';
import { LicenseService } from '../license/license.service';
import { CloudSchemaService } from './cloud-schema.service';
import { hashToken } from './device-auth.guard';
import { CloudAuth, isDeviceRole, mapDeviceRow, publicDevice } from './cloud.types';

export interface RegisterBody {
  licenseKey?: string;
  role?: string;
  fingerprint?: string;
  name?: string;
  platform?: string;
  appVersion?: string;
  adminUsername?: string;
  adminPassword?: string;
}

const clip = (v: unknown, max: number): string => String(v ?? '').trim().slice(0, max);

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(5).toString('hex')}`;
}

@Injectable()
export class DevicesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly schema: CloudSchemaService,
    private readonly licenses: LicenseRepository,
    private readonly licenseService: LicenseService,
  ) {}

  /**
   * Register (or re-register) a device for one role. One active device per role per license:
   * a free role slot makes the device active, a taken slot leaves it pending until an admin
   * device approves it (which replaces the old one). The token is returned once.
   */
  async register(body: RegisterBody) {
    await this.schema.ensure();
    const key = clip(body.licenseKey, 64).toUpperCase();
    const role = body.role;
    const fingerprint = clip(body.fingerprint, 200);
    if (!key || !fingerprint) throw new BadRequestException({ ok: false, code: 'bad_request', error: 'licenseKey and fingerprint are required.' });
    if (!isDeviceRole(role)) throw new BadRequestException({ ok: false, code: 'bad_role', error: 'role must be cashier-desktop, admin-desktop or admin-mobile.' });

    const license = await this.licenses.findByKey(key);
    if (!license) throw new ForbiddenException({ ok: false, code: 'license_not_found', error: 'License key not found.' });
    if (!license.isEnabled) throw new ForbiddenException({ ok: false, code: 'license_disabled', error: 'License is disabled.' });
    if (license.expiresAt && new Date(license.expiresAt) < new Date()) {
      throw new ForbiddenException({ ok: false, code: 'license_expired', error: 'License has expired.' });
    }

    if (role === 'cashier-desktop') {
      // The till must already be an activated terminal of this license
      if (!license.activeDevices.some((d) => d.hwid === fingerprint)) {
        throw new ForbiddenException({ ok: false, code: 'not_activated', error: 'Activate this PC with the license key first.' });
      }
    } else {
      const user = clip(body.adminUsername, 100);
      const pass = String(body.adminPassword ?? '');
      if (!user || !pass || !(await this.licenseService.checkAdminCredentials(license.id, user, pass))) {
        throw new ForbiddenException({ ok: false, code: 'bad_credentials', error: 'Admin username or password is wrong.' });
      }
    }

    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const givenName = clip(body.name, 80);
    const name = givenName || (role === 'admin-mobile' ? 'Admin phone' : 'Omnipos PC');
    const platform = clip(body.platform, 40) || null;
    const appVersion = clip(body.appVersion, 40) || null;

    const device = await this.db.transaction(async (q) => {
      // Serialise registrations of one license so two devices cannot race for the same slot
      await q('SELECT pg_advisory_xact_lock(hashtext($1))', [license.id]);
      const existing = await q(
        `SELECT * FROM cloud_devices WHERE license_id = $1 AND role = $2 AND fingerprint = $3 AND status <> 'revoked'
          ORDER BY (status = 'active') DESC, created_at DESC LIMIT 1`,
        [license.id, role, fingerprint],
      );
      if (existing.rows[0]) {
        // Same device again (reinstall, lost token): new token, the old one stops working
        const upd = await q(
          `UPDATE cloud_devices SET token_hash = $2, name = COALESCE($3, name), platform = COALESCE($4, platform), app_version = COALESCE($5, app_version)
            WHERE id = $1 RETURNING *`,
          [existing.rows[0].id, tokenHash, givenName || null, platform, appVersion],
        );
        return mapDeviceRow(upd.rows[0]);
      }
      const holder = await q(`SELECT id FROM cloud_devices WHERE license_id = $1 AND role = $2 AND status = 'active'`, [license.id, role]);
      // A device the admin removed cannot simply come back: it needs approval again
      const wasRevoked = await q(
        `SELECT 1 FROM cloud_devices WHERE license_id = $1 AND role = $2 AND fingerprint = $3 AND status = 'revoked' AND approved_at IS NOT NULL LIMIT 1`,
        [license.id, role, fingerprint],
      );
      const status = holder.rows.length || wasRevoked.rows.length ? 'pending' : 'active';
      if (status === 'pending') {
        // Only one waiting request per role: a newer request replaces an older one
        await q(`UPDATE cloud_devices SET status = 'revoked', revoked_at = NOW(), token_hash = NULL WHERE license_id = $1 AND role = $2 AND status = 'pending'`, [
          license.id,
          role,
        ]);
      }
      const ins = await q(
        `INSERT INTO cloud_devices (id, license_id, role, fingerprint, name, platform, app_version, status, token_hash, approved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $8 = 'active' THEN NOW() END) RETURNING *`,
        [newId('cdev'), license.id, role, fingerprint, name, platform, appVersion, status, tokenHash],
      );
      return mapDeviceRow(ins.rows[0]);
    });

    return {
      ok: true,
      token,
      device: publicDevice(device),
      license: { id: license.id, name: license.userName },
      message:
        device.status === 'active'
          ? 'Device registered.'
          : `Another ${role} device is already active. Ask the admin to approve this one (it will replace the old device).`,
    };
  }

  /**
   * Before a PC turns sync on: which role this PC already has for the license (if any) and
   * whether the shop's cashier PC is connected, so the app can pick the role on its own.
   */
  async lookup(body: { licenseKey?: string; fingerprint?: string }) {
    await this.schema.ensure();
    const key = clip(body.licenseKey, 64).toUpperCase();
    const fingerprint = clip(body.fingerprint, 200);
    if (!key || !fingerprint) throw new BadRequestException({ ok: false, code: 'bad_request', error: 'licenseKey and fingerprint are required.' });
    const license = await this.licenses.findByKey(key);
    if (!license) throw new ForbiddenException({ ok: false, code: 'license_not_found', error: 'License key not found.' });
    if (!license.isEnabled) throw new ForbiddenException({ ok: false, code: 'license_disabled', error: 'License is disabled.' });
    const mine = await this.db.query(
      `SELECT role FROM cloud_devices WHERE license_id = $1 AND fingerprint = $2 AND status = 'active' AND role IN ('cashier-desktop', 'admin-desktop')
        ORDER BY created_at DESC LIMIT 1`,
      [license.id, fingerprint],
    );
    const cashier = await this.db.query(
      `SELECT 1 FROM cloud_devices WHERE license_id = $1 AND role = 'cashier-desktop' AND status = 'active' AND fingerprint <> $2 LIMIT 1`,
      [license.id, fingerprint],
    );
    return { ok: true, thisPc: (mine.rows[0]?.role as string | undefined) ?? null, cashierConnected: cashier.rows.length > 0 };
  }

  me(auth: CloudAuth) {
    return { ok: true, device: publicDevice(auth.device), license: { id: auth.licenseId, name: auth.licenseName } };
  }

  async list(auth: CloudAuth) {
    const res = await this.db.query(
      `SELECT * FROM cloud_devices WHERE license_id = $1 AND (status <> 'revoked' OR revoked_at > NOW() - INTERVAL '30 days')
        ORDER BY status, role, created_at DESC`,
      [auth.licenseId],
    );
    return { ok: true, limit: 3, devices: res.rows.map((r) => publicDevice(mapDeviceRow(r))) };
  }

  /** Approve a pending device: it takes over its role, the device that held the role is revoked. */
  async approve(auth: CloudAuth, id: string) {
    const device = await this.db.transaction(async (q) => {
      await q('SELECT pg_advisory_xact_lock(hashtext($1))', [auth.licenseId]);
      const target = (await q(`SELECT * FROM cloud_devices WHERE id = $1 AND license_id = $2 FOR UPDATE`, [id, auth.licenseId])).rows[0];
      if (!target) throw new NotFoundException({ ok: false, code: 'not_found', error: 'Device not found.' });
      if (target.status === 'active') return mapDeviceRow(target);
      if (target.status !== 'pending') throw new ConflictException({ ok: false, code: 'not_pending', error: 'This device was removed; register it again.' });
      await q(
        `UPDATE cloud_devices SET status = 'revoked', revoked_at = NOW(), token_hash = NULL WHERE license_id = $1 AND role = $2 AND status = 'active'`,
        [auth.licenseId, target.role],
      );
      const upd = await q(`UPDATE cloud_devices SET status = 'active', approved_at = NOW() WHERE id = $1 RETURNING *`, [id]);
      return mapDeviceRow(upd.rows[0]);
    });
    return { ok: true, device: publicDevice(device) };
  }

  async revoke(auth: CloudAuth, id: string) {
    if (id === auth.device.id) throw new BadRequestException({ ok: false, code: 'self_revoke', error: 'A device cannot remove itself.' });
    const res = await this.db.query(
      `UPDATE cloud_devices SET status = 'revoked', revoked_at = NOW(), token_hash = NULL
        WHERE id = $1 AND license_id = $2 AND status <> 'revoked' RETURNING *`,
      [id, auth.licenseId],
    );
    if (!res.rows[0]) throw new NotFoundException({ ok: false, code: 'not_found', error: 'Device not found.' });
    return { ok: true, device: publicDevice(mapDeviceRow(res.rows[0])) };
  }
}
