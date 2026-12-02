import { BadRequestException, Injectable } from '@nestjs/common';
import { isPasswordHash } from '../common/password';
import { DatabaseService } from '../database/database.service';
import { CloudAuth, isSyncEntity } from './cloud.types';

export const MAX_PUSH_CHANGES = 500;
const MAX_RECORD_BYTES = 256 * 1024;

export interface PushChange {
  entity?: string;
  id?: string;
  data?: unknown;
  deleted?: boolean;
}

export interface AckResult {
  id?: string;
  status?: string;
  error?: string;
  result?: unknown;
}

@Injectable()
export class SyncService {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Upsert the till's rows into the mirror. The till is the only writer of these rows, so the
   * pushed copy always wins. A row whose data did not change keeps its sequence number, so
   * admin feeds are not flooded by re-pushes.
   */
  async push(auth: CloudAuth, changes: PushChange[]) {
    if (!Array.isArray(changes)) throw new BadRequestException({ ok: false, code: 'bad_request', error: 'changes must be an array.' });
    if (changes.length > MAX_PUSH_CHANGES) {
      throw new BadRequestException({ ok: false, code: 'too_many', error: `At most ${MAX_PUSH_CHANGES} changes per push.` });
    }

    const rejected: { entity?: string; id?: string; error: string }[] = [];
    // Last change of a row in the batch wins (one row cannot be upserted twice in one statement)
    const rows = new Map<string, { entity: string; id: string; data: string; deleted: boolean }>();
    for (let c of changes) {
      const id = typeof c?.id === 'string' ? c.id.trim() : '';
      if (!isSyncEntity(c?.entity)) {
        rejected.push({ entity: c?.entity, id, error: 'unknown entity' });
        continue;
      }
      if (!id || id.length > 200) {
        rejected.push({ entity: c.entity, id, error: 'bad id' });
        continue;
      }
      const deleted = c.deleted === true;
      if (c.entity === 'staff_user' && c.data && typeof c.data === 'object') {
        // A plain password is never stored. The salted PBKDF2 hash is kept, so the owner's PC
        // can sign in with the same staff logins as the till.
        const { password: _p, passwordHash, ...safe } = c.data as Record<string, unknown>;
        c = { ...c, data: isPasswordHash(passwordHash) ? { ...safe, passwordHash } : safe };
      }
      const data = deleted ? '{}' : JSON.stringify(c.data ?? {});
      if (!deleted && (typeof c.data !== 'object' || c.data === null || Array.isArray(c.data))) {
        rejected.push({ entity: c.entity, id, error: 'data must be an object' });
        continue;
      }
      if (data.length > MAX_RECORD_BYTES) {
        rejected.push({ entity: c.entity, id, error: 'record too large' });
        continue;
      }
      rows.set(`${c.entity}\u0000${id}`, { entity: c.entity, id, data, deleted });
    }

    const list = Array.from(rows.values());
    if (list.length) {
      await this.db.query(
        `INSERT INTO cloud_records (license_id, entity, record_id, data, deleted, source_device_id)
         SELECT $1, t.entity, t.record_id, t.data::jsonb, t.deleted, $2
           FROM unnest($3::text[], $4::text[], $5::text[], $6::boolean[]) AS t(entity, record_id, data, deleted)
         ON CONFLICT (license_id, entity, record_id) DO UPDATE
           SET data = EXCLUDED.data,
               deleted = EXCLUDED.deleted,
               source_device_id = EXCLUDED.source_device_id,
               seq = nextval('cloud_records_seq'),
               updated_at = NOW()
         WHERE cloud_records.data IS DISTINCT FROM EXCLUDED.data OR cloud_records.deleted IS DISTINCT FROM EXCLUDED.deleted`,
        [
          auth.licenseId,
          auth.device.id,
          list.map((r) => r.entity),
          list.map((r) => r.id),
          list.map((r) => r.data),
          list.map((r) => r.deleted),
        ],
      );
    }
    await this.db.query('UPDATE cloud_devices SET last_push_at = NOW() WHERE id = $1', [auth.device.id]);
    return { ok: true, accepted: list.length, rejected };
  }

  /** Admin commands waiting for the till, oldest first. */
  async pendingCommands(auth: CloudAuth, limit: number) {
    const res = await this.db.query(
      `SELECT id, seq, type, payload, created_by_name, created_at FROM cloud_commands
        WHERE license_id = $1 AND status = 'pending' ORDER BY seq ASC LIMIT $2`,
      [auth.licenseId, Math.min(Math.max(Number(limit) || 50, 1), 200)],
    );
    // The till asks the owner to approve its stock, product and settings changes only when an
    // owner device is connected (otherwise they would wait for nobody)
    const owner = await this.db.query(
      `SELECT 1 FROM cloud_devices WHERE license_id = $1 AND status = 'active' AND role IN ('admin-desktop', 'admin-mobile') LIMIT 1`,
      [auth.licenseId],
    );
    return {
      ok: true,
      ownerConnected: owner.rows.length > 0,
      commands: res.rows.map((r) => ({
        id: r.id,
        seq: Number(r.seq),
        type: r.type,
        payload: r.payload,
        createdBy: r.created_by_name,
        createdAt: new Date(r.created_at).toISOString(),
      })),
    };
  }

  /** The till reports what happened to each command. Only pending commands change. */
  async ack(auth: CloudAuth, results: AckResult[]) {
    if (!Array.isArray(results)) throw new BadRequestException({ ok: false, code: 'bad_request', error: 'results must be an array.' });
    let updated = 0;
    for (const r of results.slice(0, 200)) {
      const id = typeof r?.id === 'string' ? r.id : '';
      const status = r?.status === 'applied' ? 'applied' : r?.status === 'failed' ? 'failed' : null;
      if (!id || !status) continue;
      const res = await this.db.query(
        `UPDATE cloud_commands SET status = $3, applied_at = NOW(), error = $4, result = $5::jsonb
          WHERE license_id = $1 AND id = $2 AND status = 'pending'`,
        [auth.licenseId, id, status, status === 'failed' ? String(r.error || 'Failed on the till').slice(0, 1000) : null, JSON.stringify(r.result ?? null)],
      );
      updated += res.rowCount ?? 0;
    }
    return { ok: true, updated };
  }
}
