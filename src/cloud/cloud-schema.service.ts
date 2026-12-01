import { Injectable, OnModuleInit } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

/**
 * Online (cloud sync) tables. All are prefixed `cloud_`: DatabaseService.initSchema drops a list
 * of un-prefixed legacy tables (orders, products, …) on every start, and must never touch these.
 */
@Injectable()
export class CloudSchemaService implements OnModuleInit {
  private ready: Promise<void> | null = null;

  constructor(private readonly db: DatabaseService) {}

  async onModuleInit() {
    try {
      await this.ensure();
    } catch (err: any) {
      console.error('[CloudSchema] init failed:', err?.message || err);
    }
  }

  ensure(): Promise<void> {
    if (!this.ready) {
      this.ready = this.create().catch((err) => {
        this.ready = null;
        throw err;
      });
    }
    return this.ready;
  }

  private async create() {
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS cloud_devices (
        id TEXT PRIMARY KEY,
        license_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('cashier-desktop', 'admin-desktop', 'admin-mobile')),
        fingerprint TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT 'Device',
        platform TEXT,
        app_version TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('active', 'pending', 'revoked')),
        token_hash TEXT UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        approved_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ,
        last_seen_at TIMESTAMPTZ,
        last_push_at TIMESTAMPTZ
      );
      -- The 3-device limit: one active device per role per license, enforced by the database
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cloud_devices_active_role
        ON cloud_devices (license_id, role) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS idx_cloud_devices_license ON cloud_devices (license_id);

      CREATE SEQUENCE IF NOT EXISTS cloud_records_seq;
      CREATE TABLE IF NOT EXISTS cloud_records (
        license_id TEXT NOT NULL,
        entity TEXT NOT NULL,
        record_id TEXT NOT NULL,
        data JSONB NOT NULL DEFAULT '{}'::jsonb,
        deleted BOOLEAN NOT NULL DEFAULT FALSE,
        seq BIGINT NOT NULL DEFAULT nextval('cloud_records_seq'),
        source_device_id TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (license_id, entity, record_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cloud_records_seq ON cloud_records (license_id, seq);
      CREATE INDEX IF NOT EXISTS idx_cloud_records_entity_seq ON cloud_records (license_id, entity, seq);

      CREATE TABLE IF NOT EXISTS cloud_commands (
        license_id TEXT NOT NULL,
        id TEXT NOT NULL,
        seq BIGSERIAL UNIQUE,
        type TEXT NOT NULL,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'failed')),
        created_by_device TEXT,
        created_by_name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        applied_at TIMESTAMPTZ,
        result JSONB,
        error TEXT,
        PRIMARY KEY (license_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_cloud_commands_pending ON cloud_commands (license_id, status, seq);
    `);
  }
}
