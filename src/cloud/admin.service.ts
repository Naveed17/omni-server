import { BadRequestException, Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { CloudAuth, isCommandType, isSyncEntity, STAFF_PERMISSIONS } from './cloud.types';
import { isPasswordHash } from '../common/password';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const clampLimit = (v: unknown, def: number, max: number) => Math.min(Math.max(Number(v) || def, 1), max);

function record(r: any) {
  return { entity: r.entity, id: r.record_id, seq: Number(r.seq), deleted: r.deleted, data: r.data, updatedAt: new Date(r.updated_at).toISOString() };
}

/** A user command shows whether a password was set, never the hash itself. */
function redactPayload(type: string, payload: any) {
  if (type !== 'user.upsert' || !payload?.user) return payload;
  const { passwordHash, ...user } = payload.user;
  return { ...payload, user: { ...user, passwordSet: !!passwordHash } };
}

function command(r: any) {
  return {
    id: r.id,
    seq: Number(r.seq),
    type: r.type,
    payload: redactPayload(r.type, r.payload),
    status: r.status,
    createdBy: r.created_by_name,
    createdByDevice: r.created_by_device,
    createdAt: new Date(r.created_at).toISOString(),
    appliedAt: r.applied_at ? new Date(r.applied_at).toISOString() : null,
    result: r.result ?? null,
    error: r.error ?? null,
  };
}

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Sums the till's daily P&L reports (all their money / count fields are additive). */
function sumReports(reports: any[]) {
  const total: Record<string, any> = {};
  const pay: Record<string, number> = {};
  const items = new Map<string, any>();
  const exp = new Map<string, number>();
  let realCost = reports.length > 0;
  for (const r of reports) {
    for (const [k, v] of Object.entries(r || {})) {
      if (typeof v === 'number') total[k] = round2(num(total[k]) + v);
    }
    for (const [k, v] of Object.entries(r?.paymentBreakdown || {})) pay[k] = round2(num(pay[k]) + num(v));
    for (const it of r?.topSellingItems || []) {
      const cur = items.get(it.key) || { key: it.key, name: it.name, quantity: 0, revenue: 0, cost: 0, profit: 0 };
      cur.quantity += num(it.quantity);
      cur.revenue = round2(cur.revenue + num(it.revenue));
      cur.cost = round2(cur.cost + num(it.cost));
      cur.profit = round2(cur.profit + num(it.profit));
      items.set(it.key, cur);
    }
    for (const e of r?.expensesByCategory || []) exp.set(e.category, round2(num(exp.get(e.category)) + num(e.amount)));
    if (r?.isRealCostUsed === false) realCost = false;
  }
  const all = Array.from(items.values());
  return {
    ...total,
    isRealCostUsed: realCost,
    paymentBreakdown: pay,
    topSellingItems: [...all].sort((a, b) => b.quantity - a.quantity).slice(0, 10),
    topProfitItems: [...all].sort((a, b) => b.profit - a.profit).slice(0, 10),
    expensesByCategory: Array.from(exp, ([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount),
  };
}

@Injectable()
export class AdminService {
  constructor(private readonly db: DatabaseService) {}

  /** Incremental mirror feed by server sequence, for an admin app's own offline copy. */
  async records(auth: CloudAuth, entity: string | undefined, after: unknown, limit: unknown) {
    if (entity && !isSyncEntity(entity)) throw new BadRequestException({ ok: false, code: 'bad_entity', error: 'Unknown entity.' });
    const res = await this.db.query(
      `SELECT * FROM cloud_records WHERE license_id = $1 AND ($2::text IS NULL OR entity = $2) AND seq > $3
        ORDER BY seq ASC LIMIT $4`,
      [auth.licenseId, entity || null, Math.max(0, Number(after) || 0), clampLimit(limit, 500, 1000)],
    );
    const rows = res.rows.map(record);
    return { ok: true, records: rows, cursor: rows.length ? rows[rows.length - 1].seq : Math.max(0, Number(after) || 0) };
  }

  async products(auth: CloudAuth, q: string | undefined, limit: unknown, offset: unknown) {
    const res = await this.db.query(
      `SELECT data, updated_at FROM cloud_records
        WHERE license_id = $1 AND entity = 'product' AND NOT deleted AND (data->>'archivedAt') IS NULL
          AND ($2::text IS NULL OR data->>'name' ILIKE '%' || $2 || '%' OR data->>'barcode' = $2 OR data->>'skuCode' = $2)
        ORDER BY data->>'name' ASC LIMIT $3 OFFSET $4`,
      [auth.licenseId, q?.trim() || null, clampLimit(limit, 100, 500), Math.max(0, Number(offset) || 0)],
    );
    return { ok: true, products: res.rows.map((r) => r.data) };
  }

  /** The day as the till reported it (same P&L math as the till's Reports screen) + live counters. */
  async daily(auth: CloudAuth, date: string | undefined) {
    const day = date && DATE_RE.test(date) ? date : null;
    if (!day) throw new BadRequestException({ ok: false, code: 'bad_date', error: 'date must be YYYY-MM-DD.' });
    const [report, till, alerts, pending] = await Promise.all([
      this.db.query(`SELECT data, updated_at FROM cloud_records WHERE license_id = $1 AND entity = 'daily_report' AND record_id = $2`, [auth.licenseId, day]),
      this.db.query(`SELECT name, last_push_at, last_seen_at FROM cloud_devices WHERE license_id = $1 AND role = 'cashier-desktop' AND status = 'active'`, [
        auth.licenseId,
      ]),
      this.db.query(
        `SELECT data FROM cloud_records WHERE license_id = $1 AND entity = 'stock_alert' AND NOT deleted AND data->>'status' = 'open'
          ORDER BY data->>'level' DESC, data->>'productName' ASC LIMIT 50`,
        [auth.licenseId],
      ),
      this.db.query(`SELECT COUNT(*)::int AS n FROM cloud_commands WHERE license_id = $1 AND status = 'pending'`, [auth.licenseId]),
    ]);
    const t = till.rows[0];
    return {
      ok: true,
      date: day,
      report: report.rows[0]?.data?.report ?? null,
      drawer: report.rows[0]?.data?.drawer ?? null,
      reportUpdatedAt: report.rows[0] ? new Date(report.rows[0].updated_at).toISOString() : null,
      till: t ? { name: t.name, lastPushAt: t.last_push_at ? new Date(t.last_push_at).toISOString() : null } : null,
      stockAlerts: alerts.rows.map((r) => r.data),
      pendingCommands: pending.rows[0]?.n ?? 0,
    };
  }

  async range(auth: CloudAuth, from: string | undefined, to: string | undefined) {
    if (!from || !to || !DATE_RE.test(from) || !DATE_RE.test(to) || from > to) {
      throw new BadRequestException({ ok: false, code: 'bad_date', error: 'from and to must be YYYY-MM-DD, from <= to.' });
    }
    const res = await this.db.query(
      `SELECT record_id, data FROM cloud_records WHERE license_id = $1 AND entity = 'daily_report' AND NOT deleted
          AND record_id BETWEEN $2 AND $3 ORDER BY record_id ASC LIMIT 400`,
      [auth.licenseId, from, to],
    );
    const days = res.rows.map((r) => ({ date: r.record_id, report: r.data?.report ?? null }));
    return { ok: true, from, to, days: days.map((d) => ({ date: d.date, netSales: d.report?.netSales ?? 0, netProfit: d.report?.netProfit ?? 0, orders: d.report?.totalOrdersCount ?? 0 })), total: sumReports(days.map((d) => d.report).filter(Boolean)) };
  }

  /** Activity log feed: newest first, or everything after a cursor. */
  async activity(auth: CloudAuth, after: unknown, limit: unknown) {
    const cursor = Number(after) || 0;
    const res = await this.db.query(
      cursor > 0
        ? `SELECT * FROM cloud_records WHERE license_id = $1 AND entity = 'activity_log' AND seq > $2 ORDER BY seq ASC LIMIT $3`
        : `SELECT * FROM cloud_records WHERE license_id = $1 AND entity = 'activity_log' AND $2::bigint = 0 ORDER BY data->>'at' DESC LIMIT $3`,
      [auth.licenseId, cursor, clampLimit(limit, 100, 500)],
    );
    return { ok: true, entries: res.rows.map(record) };
  }

  async createCommand(auth: CloudAuth, body: { id?: string; type?: string; payload?: any }) {
    const id = typeof body?.id === 'string' ? body.id.trim() : '';
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(id)) throw new BadRequestException({ ok: false, code: 'bad_id', error: 'id must be 8-80 chars [A-Za-z0-9_-].' });
    if (!isCommandType(body.type)) throw new BadRequestException({ ok: false, code: 'bad_type', error: 'Unknown command type.' });
    const p = body.payload;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new BadRequestException({ ok: false, code: 'bad_payload', error: 'payload must be an object.' });
    const bad = (error: string) => new BadRequestException({ ok: false, code: 'bad_payload', error });
    switch (body.type) {
      case 'product.update':
        if (!p.productId || !p.patch || typeof p.patch !== 'object') throw bad('product.update needs productId and patch.');
        if ('openingStock' in p.patch) throw bad('Stock is changed with a stock.movement command, not a product edit.');
        break;
      case 'product.create':
        if (!p.product?.id || !p.product?.name || !(Number(p.product?.price) >= 0)) throw bad('product.create needs product.id, name and price.');
        break;
      case 'category.upsert':
        if (!p.category?.name) throw bad('category.upsert needs category.name.');
        break;
      case 'stock.movement':
        if (!p.productId || !['in', 'out'].includes(p.type) || !(Number(p.quantity) > 0)) throw bad('stock.movement needs productId, type in|out and quantity > 0.');
        break;
      case 'api.call': {
        if (!['POST', 'PUT', 'DELETE'].includes(String(p.method))) throw bad('api.call method must be POST, PUT or DELETE.');
        if (typeof p.path !== 'string' || !/^\/api\/[A-Za-z0-9/_\-.%]+$/.test(p.path) || p.path.includes('..')) throw bad('api.call path must be a local /api/ path.');
        break;
      }
      case 'change.decide':
        if (typeof p.requestId !== 'string' || !['approve', 'reject'].includes(p.decision)) throw bad('change.decide needs requestId and decision approve|reject.');
        break;
      case 'user.upsert': {
        const u = p.user;
        if (!u || typeof u !== 'object') throw bad('user.upsert needs user.');
        // Passwords travel only as the hash made on the admin device; the cloud never sees one
        if ('password' in u) throw bad('Send passwordHash, never a password.');
        if (u.passwordHash !== undefined && !isPasswordHash(u.passwordHash)) throw bad('passwordHash is not a valid hash.');
        if (u.deleted !== undefined && u.deleted !== true) throw bad('deleted must be true when given.');
        if (u.deleted === true && !u.id) throw bad('Removing a user needs its id.');
        if (!u.id && !u.passwordHash) throw bad('A new user needs a password.');
        if (u.id !== undefined && !/^[A-Za-z0-9_-]{3,80}$/.test(String(u.id))) throw bad('Bad user id.');
        if (!u.id && (!/^[a-z0-9._-]{2,40}$/i.test(String(u.username || '')) || !String(u.name || '').trim())) throw bad('A new user needs a username (2-40 letters/digits) and a name.');
        if (u.username !== undefined && !/^[a-z0-9._-]{2,40}$/i.test(String(u.username))) throw bad('Username: 2-40 letters, digits, . _ -');
        if (u.role !== undefined && !['admin', 'cashier'].includes(u.role)) throw bad('role must be admin or cashier.');
        if (u.permissions !== undefined && (!Array.isArray(u.permissions) || u.permissions.some((k: unknown) => !(STAFF_PERMISSIONS as readonly unknown[]).includes(k)))) {
          throw bad('Unknown permission.');
        }
        if (u.isActive !== undefined && typeof u.isActive !== 'boolean') throw bad('isActive must be true or false.');
        break;
      }
    }
    const json = JSON.stringify(p);
    if (json.length > 512 * 1024) throw bad('payload too large.');
    const by = `Admin (${auth.device.name})`;
    const ins = await this.db.query(
      `INSERT INTO cloud_commands (license_id, id, type, payload, created_by_device, created_by_name)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6) ON CONFLICT (license_id, id) DO NOTHING RETURNING *`,
      [auth.licenseId, id, body.type, json, auth.device.id, by],
    );
    const row = ins.rows[0] || (await this.db.query(`SELECT * FROM cloud_commands WHERE license_id = $1 AND id = $2`, [auth.licenseId, id])).rows[0];
    return { ok: true, command: command(row) };
  }

  async commands(auth: CloudAuth, status: string | undefined, limit: unknown) {
    const st = ['pending', 'applied', 'failed'].includes(String(status)) ? status : null;
    const res = await this.db.query(
      `SELECT * FROM cloud_commands WHERE license_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY seq DESC LIMIT $3`,
      [auth.licenseId, st, clampLimit(limit, 100, 500)],
    );
    return { ok: true, commands: res.rows.map(command) };
  }
}
