import type { Request } from 'express';

/** The three device roles a license may have, at most one active device each. */
export const DEVICE_ROLES = ['cashier-desktop', 'admin-desktop', 'admin-mobile'] as const;
export type DeviceRole = (typeof DEVICE_ROLES)[number];
export const ADMIN_ROLES: DeviceRole[] = ['admin-desktop', 'admin-mobile'];

export type DeviceStatus = 'active' | 'pending' | 'revoked';

export function isDeviceRole(v: unknown): v is DeviceRole {
  return typeof v === 'string' && (DEVICE_ROLES as readonly string[]).includes(v);
}

/** Entities the till may push. Anything else is rejected. */
export const SYNC_ENTITIES = [
  'order',
  'order_refund',
  'stock_movement',
  'stock_alert',
  'expense',
  'khata_customer',
  'khata_transaction',
  'activity_log',
  'product',
  'category',
  'cash_drawer',
  'vendor',
  'vendor_transaction',
  'purchase_bill',
  'daily_report',
  // Till staff accounts (never with a password or password hash)
  'staff_user',
  // Full copy of the shop for the owner's PC (same Omnipos, same screens)
  'stock_batch',
  'batch_allocation',
  'quotation',
  'kitchen_ticket',
  'app_setting',
  // Changes made on the cashier PC that wait for the owner's approval
  'change_request',
] as const;
export type SyncEntity = (typeof SYNC_ENTITIES)[number];

export function isSyncEntity(v: unknown): v is SyncEntity {
  return typeof v === 'string' && (SYNC_ENTITIES as readonly string[]).includes(v);
}

/** Admin → till commands. The till applies each through its own REST routes. */
export const COMMAND_TYPES = [
  'product.update',
  'product.create',
  'category.upsert',
  'stock.movement',
  'user.upsert',
  // A change made on the owner's PC (same Omnipos): replayed on the till's own local API
  'api.call',
  // The owner approves or rejects a change waiting on the till
  'change.decide',
] as const;

/** Permission keys a till user can hold (Omnipos userStorage UserPermissionKey). */
export const STAFF_PERMISSIONS = [
  'pos_fastfood', 'pos_omnimart', 'kitchen', 'catalog', 'inventory', 'stock_adjust',
  'khata', 'refunds', 'expenses', 'reports', 'admin',
] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];

export function isCommandType(v: unknown): v is CommandType {
  return typeof v === 'string' && (COMMAND_TYPES as readonly string[]).includes(v);
}

export interface CloudDevice {
  id: string;
  licenseId: string;
  role: DeviceRole;
  fingerprint: string;
  name: string;
  platform: string | null;
  appVersion: string | null;
  status: DeviceStatus;
  createdAt: string;
  approvedAt: string | null;
  revokedAt: string | null;
  lastSeenAt: string | null;
  lastPushAt: string | null;
}

/** Set on the request by DeviceAuthGuard. */
export interface CloudAuth {
  device: CloudDevice;
  licenseId: string;
  licenseName: string;
}

export type CloudRequest = Request & { cloud?: CloudAuth };

const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

export function mapDeviceRow(r: Record<string, any>): CloudDevice {
  return {
    id: r.id,
    licenseId: r.license_id,
    role: r.role,
    fingerprint: r.fingerprint,
    name: r.name,
    platform: r.platform ?? null,
    appVersion: r.app_version ?? null,
    status: r.status,
    createdAt: iso(r.created_at)!,
    approvedAt: iso(r.approved_at),
    revokedAt: iso(r.revoked_at),
    lastSeenAt: iso(r.last_seen_at),
    lastPushAt: iso(r.last_push_at),
  };
}

/** Public view of a device: the fingerprint (HWID) is shortened. */
export function publicDevice(d: CloudDevice) {
  const { fingerprint, ...rest } = d;
  return { ...rest, fingerprint: fingerprint.length > 8 ? `…${fingerprint.slice(-6)}` : fingerprint };
}
