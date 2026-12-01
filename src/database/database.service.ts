import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { Pool, QueryResult } from 'pg';
import { DEFAULT_ADMIN_PASSWORD, hashPassword } from '../common/password';

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private pool: Pool;

  constructor() {
    // No built-in fallback: the connection string (with its password) lives only in the environment
    const connString = process.env.DATABASE_URL;
    if (!connString) {
      throw new Error('DATABASE_URL is not set. Add it to .env (local) or the Vercel project environment.');
    }

    this.pool = new Pool({
      connectionString: connString,
      ssl: {
        rejectUnauthorized: false,
      },
      max: 10,
      idleTimeoutMillis: 30000,
    });
  }

  async onModuleInit() {
    console.log('[DatabaseService] Initializing Neon PostgreSQL connection and schema...');
    try {
      const res = await this.pool.query('SELECT NOW()');
      console.log(`[DatabaseService] Connected to Neon PostgreSQL at ${res.rows[0].now}`);

      await this.initSchema();
      await this.migrateAdminPasswords();
      console.log('[DatabaseService] Schema verified successfully.');
    } catch (err: any) {
      console.error('[DatabaseService] Failed to connect to Neon PostgreSQL:', err.message);
    }
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  public async query(text: string, params?: any[]): Promise<QueryResult<any>> {
    return await this.pool.query(text, params);
  }

  /** Runs fn inside one transaction on a dedicated connection (rolled back if fn throws). */
  public async transaction<T>(fn: (query: (text: string, params?: any[]) => Promise<QueryResult<any>>) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn((text, params) => client.query(text, params));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * One-time move from plain-text license admin passwords to PBKDF2 hashes. Each row is hashed
   * and its plain text cleared in the same statement; a row with no password gets the default.
   */
  private async migrateAdminPasswords() {
    const res = await this.pool.query(
      `SELECT id, admin_password FROM licenses WHERE admin_password_hash IS NULL OR admin_password IS NOT NULL`,
    );
    for (const row of res.rows) {
      const plain = row.admin_password ? String(row.admin_password) : DEFAULT_ADMIN_PASSWORD;
      await this.pool.query(
        `UPDATE licenses SET admin_password_hash = COALESCE(admin_password_hash, $2), admin_password = NULL WHERE id = $1`,
        [row.id, hashPassword(plain)],
      );
    }
    if (res.rows.length) console.log(`[DatabaseService] Hashed ${res.rows.length} license admin password(s).`);
  }

  private async initSchema() {
    await this.pool.query(`
      -- Clean up non-license tables from Neon PostgreSQL to preserve zero-bandwidth and free tier storage
      DROP TABLE IF EXISTS order_refunds, kitchen_tickets, cash_drawer, stock_movements, expenses, khata_transactions, customer_khatas, orders, categories, products CASCADE;

      -- Pure License & Device Management Schema
      CREATE TABLE IF NOT EXISTS licenses (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        user_name TEXT NOT NULL,
        whatsapp_number TEXT NOT NULL,
        is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        max_devices INT NOT NULL DEFAULT 4,
        license_type TEXT NOT NULL DEFAULT 'annual',
        expires_at TIMESTAMPTZ,
        modules JSONB NOT NULL DEFAULT '{}'::jsonb,
        schema_id TEXT,
        admin_username TEXT DEFAULT 'admin',
        admin_password TEXT,
        admin_password_hash TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE licenses ADD COLUMN IF NOT EXISTS admin_username TEXT DEFAULT 'admin';
      ALTER TABLE licenses ADD COLUMN IF NOT EXISTS admin_password TEXT;
      -- Plain-text admin passwords are replaced by a hash (see migrateAdminPasswords)
      ALTER TABLE licenses ALTER COLUMN admin_password DROP DEFAULT;
      ALTER TABLE licenses ADD COLUMN IF NOT EXISTS admin_password_hash TEXT;
      ALTER TABLE licenses ADD COLUMN IF NOT EXISTS business_profiles JSONB DEFAULT '["standard"]'::jsonb;

      CREATE TABLE IF NOT EXISTS license_devices (
        id TEXT PRIMARY KEY,
        license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
        hwid TEXT NOT NULL,
        device_name TEXT NOT NULL DEFAULT 'Unknown PC',
        activated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (license_id, hwid)
      );

      CREATE TABLE IF NOT EXISTS license_settings (
        id TEXT PRIMARY KEY DEFAULT 'default',
        support_phone TEXT DEFAULT '+92 300 0000000',
        support_email TEXT DEFAULT 'support@omnipos.pk',
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      INSERT INTO license_settings (id, support_phone, support_email)
      VALUES ('default', '+92 300 0000000', 'support@omnipos.pk')
      ON CONFLICT (id) DO NOTHING;

      -- Cloud Backups per License Key (.zip full backup / .db database)
      CREATE TABLE IF NOT EXISTS license_backups (
        id TEXT PRIMARY KEY,
        license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
        license_key TEXT NOT NULL,
        file_name TEXT NOT NULL,
        original_name TEXT NOT NULL,
        file_path TEXT,
        file_data BYTEA,
        file_size BIGINT NOT NULL DEFAULT 0,
        mime_type TEXT DEFAULT 'application/zip',
        format TEXT DEFAULT 'zip', -- 'zip' (Full: DB + Images) or 'db' (Database only)
        device_hwid TEXT,
        device_name TEXT DEFAULT 'POS Terminal',
        backup_type TEXT DEFAULT 'auto', -- 'auto', 'manual', 'eod_closing'
        notes TEXT,
        record_count INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE license_backups ADD COLUMN IF NOT EXISTS file_data BYTEA;
      ALTER TABLE license_backups ALTER COLUMN file_path DROP NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_license_backups_lic_id ON license_backups(license_id);
      CREATE INDEX IF NOT EXISTS idx_license_backups_key ON license_backups(license_key);
      CREATE INDEX IF NOT EXISTS idx_license_backups_created ON license_backups(created_at DESC);
    `);
  }
}
