/**
 * Database Layer for Super Admin Panel
 * 
 * Supports:
 * 1. PostgreSQL connection via DATABASE_URL if available
 * 2. Standalone file-backed storage (cafes_db.json) fallback when PostgreSQL is not configured
 * 
 * Schema:
 * - id: integer (auto-incrementing primary key)
 * - cafe_name: text
 * - owner_name: text
 * - email: text
 * - api_key: text (32-character unique random string)
 * - status: text ("active" | "suspended", default "active")
 * - created_at: timestamp with time zone (default CURRENT_TIMESTAMP)
 */

import pg from 'pg';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { buildCafePublicDetails } from './membership-plans.js';

export interface Cafe {
  id: number;
  cafe_name: string;
  owner_name: string;
  email: string;
  api_key: string;
  status: 'active' | 'suspended';
  created_at: string;
  slug?: string;
  categories?: any[];
  public_metadata?: any;
  website_overrides?: any;
  updated_at?: string;
  captured_at?: string;
  availability?: any[];
  configurations?: {
    devices?: any[];
    pricing?: any[];
    happyHours?: any[];
    happyHoursPricing?: any[];
  };
}

// In-memory / file-based storage path for fallback mode
const DATA_FILE = path.join(process.cwd(), 'cafes_data.json');
const TEMPORARY_PASSWORD_FILE = path.join(process.cwd(), 'cafe_temporary_password_resets.json');
const HEARTBEAT_TIMEOUT_MS = 3 * 60 * 1000;
const TEMPORARY_IMAGE_MAX_BYTES = 64 * 1024 * 1024;
const TEMPORARY_IMAGE_MAX_AGE_MS = 3 * 60 * 1000;
const temporaryGalleryImages = new Map<string, { data: Buffer; mimeType: string; updatedAt: number }>();
let temporaryImageBytes = 0;

function isHeartbeatFresh(value: unknown): boolean {
  if (!value) return false;
  const timestamp = value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
  return Number.isFinite(timestamp) && Date.now() - timestamp <= HEARTBEAT_TIMEOUT_MS;
}

// PostgreSQL Pool instance (if configured)
let pgPool: pg.Pool | null = null;
let usePostgres = false;

export function getDatabasePoolMetrics() {
  if (!usePostgres || !pgPool) {
    return {
      provider: 'file fallback' as const,
      configured: false,
      total: 0,
      idle: 0,
      waiting: 0,
      max: 0,
      utilizationPercent: 0,
    };
  }
  const pool = pgPool as pg.Pool & { totalCount?: number; idleCount?: number; waitingCount?: number; options?: { max?: number } };
  const max = Number(pool.options?.max || process.env.PG_POOL_MAX || 20);
  const total = Number(pool.totalCount || 0);
  const idle = Number(pool.idleCount || 0);
  const waiting = Number(pool.waitingCount || 0);
  return {
    provider: 'PostgreSQL' as const,
    configured: true,
    total,
    idle,
    active: Math.max(0, total - idle),
    waiting,
    max,
    utilizationPercent: max > 0 ? Math.min(100, Math.round((Math.max(0, total - idle) / max) * 100)) : 0,
  };
}

export async function getStorageUsage() {
  let databaseBytes: number | null = null;
  let databaseName: string | null = null;
  if (usePostgres && pgPool) {
    try {
      const result = await pgPool.query(`SELECT current_database() AS name, pg_database_size(current_database()) AS bytes`);
      databaseName = result.rows[0]?.name ?? null;
      databaseBytes = Number(result.rows[0]?.bytes ?? 0);
    } catch {
      databaseBytes = null;
    }
  }
  let fallbackBytes = 0;
  try { fallbackBytes = fs.statSync(DATA_FILE).size; } catch { /* file may not exist */ }
  let temporaryImageBytes = 0;
  let temporaryImageCount = 0;
  const now = Date.now();
  for (const [slug, image] of temporaryGalleryImages) {
    if (now - image.updatedAt > TEMPORARY_IMAGE_MAX_AGE_MS || !(await isCafeOnline(slug))) {
      temporaryGalleryImages.delete(slug);
      temporaryImageBytes -= image.data.byteLength;
    } else { temporaryImageCount += 1; temporaryImageBytes += image.data.byteLength; }
  }
  return {
    database: { provider: usePostgres ? 'PostgreSQL' : 'file fallback', name: databaseName, bytes: databaseBytes, megabytes: databaseBytes === null ? null : Number((databaseBytes / 1024 / 1024).toFixed(2)) },
    fallbackFile: { path: DATA_FILE, bytes: fallbackBytes, megabytes: Number((fallbackBytes / 1024 / 1024).toFixed(2)) },
    temporaryGallery: { count: temporaryImageCount, bytes: temporaryImageBytes, kilobytes: Number((temporaryImageBytes / 1024).toFixed(2)), policy: 'temporary memory only; max 64 MB, max 3 minutes, evicted automatically' },
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Initialize Database connection and tables
 */
export async function initDatabase(): Promise<{cafeUpserted: boolean, heartbeatUpserted: boolean}> {
  const databaseUrl = process.env.DATABASE_URL;

  if (databaseUrl && databaseUrl.startsWith('postgres')) {
    try {
      console.log('Connecting to PostgreSQL database...');
      pgPool = new pg.Pool({
        connectionString: databaseUrl,
        max: Number(process.env.PG_POOL_MAX || 20),
        min: 0,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
        allowExitOnIdle: true,
        ssl: process.env.NODE_ENV === 'production' && !databaseUrl.includes('localhost')
          ? { rejectUnauthorized: false }
          : false,
      });

      // Test connection
      const client = await pgPool.connect();
      
      // Create 'cafes' table if it does not exist
      await client.query(`
        CREATE TABLE IF NOT EXISTS cafes (
          id SERIAL PRIMARY KEY,
          cafe_name TEXT NOT NULL,
          owner_name TEXT NOT NULL,
          email TEXT NOT NULL,
          api_key VARCHAR(64) UNIQUE NOT NULL,
          status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        );
      `);

      
      // Add new columns to cafes if they don't exist
      await client.query(`
        ALTER TABLE cafes 
        ADD COLUMN IF NOT EXISTS slug VARCHAR(255) UNIQUE,
        ADD COLUMN IF NOT EXISTS public_metadata JSONB,
        ADD COLUMN IF NOT EXISTS website_overrides JSONB DEFAULT '{}'::jsonb,
        ADD COLUMN IF NOT EXISTS categories JSONB,
        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;
      `);

      // Gallery images are temporary while the POS is online; remove the old persistent table.
      await client.query('DROP TABLE IF EXISTS cafe_gallery_images');

      await client.query(`
        CREATE TABLE IF NOT EXISTS heartbeats (
          id SERIAL PRIMARY KEY,
          cafe_slug VARCHAR(255),
          captured_at TIMESTAMPTZ,
          availability JSONB,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(cafe_slug)
        );
      `);

      await client.query(`
        CREATE TABLE IF NOT EXISTS cafe_device_configs (
          id SERIAL PRIMARY KEY,
          cafe_id VARCHAR(255),
          category VARCHAR(255),
          name VARCHAR(255),
          seat_name VARCHAR(255),
          count INTEGER,
          status VARCHAR(255),
          start_time VARCHAR(255),
          end_time VARCHAR(255),
          enabled BOOLEAN,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(cafe_id, category, seat_name)
        );
      `);

      await client.query(`
        CREATE TABLE IF NOT EXISTS cafe_pricing_configs (
          id SERIAL PRIMARY KEY,
          cafe_id VARCHAR(255),
          category VARCHAR(255),
          duration INTEGER,
          price NUMERIC,
          person_count INTEGER,
          pricing_type VARCHAR(255),
          website_visible BOOLEAN DEFAULT TRUE,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(cafe_id, category, duration, person_count)
        );
      `);
      await client.query(`ALTER TABLE cafe_pricing_configs ADD COLUMN IF NOT EXISTS website_visible BOOLEAN DEFAULT TRUE`);

      await client.query(`
        CREATE TABLE IF NOT EXISTS cafe_happy_hours (
          id SERIAL PRIMARY KEY,
          cafe_id VARCHAR(255),
          category VARCHAR(255),
          start_time VARCHAR(255),
          end_time VARCHAR(255),
          enabled BOOLEAN,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(cafe_id, category)
        );
      `);

      await client.query(`
        CREATE TABLE IF NOT EXISTS cafe_happy_hours_pricing (
          id SERIAL PRIMARY KEY,
          cafe_id VARCHAR(255),
          category VARCHAR(255),
          duration INTEGER,
          price NUMERIC,
          person_count INTEGER,
          website_visible BOOLEAN DEFAULT TRUE,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(cafe_id, category, duration, person_count)
        );
      `);
      await client.query(`ALTER TABLE cafe_happy_hours_pricing ADD COLUMN IF NOT EXISTS website_visible BOOLEAN DEFAULT TRUE`);

      await client.query(`
        CREATE TABLE IF NOT EXISTS cafe_temporary_password_resets (
          cafe_id INTEGER PRIMARY KEY REFERENCES cafes(id) ON DELETE CASCADE,
          password_hash TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          consumed_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // These indexes keep slug lookups, freshness checks, and admin sorting fast as the directory grows.
      await client.query(`CREATE INDEX IF NOT EXISTS idx_cafes_slug_lower ON cafes (lower(slug))`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_cafes_status ON cafes (status)`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_cafes_updated_at ON cafes (updated_at DESC)`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_heartbeats_cafe_slug ON heartbeats (lower(cafe_slug))`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_heartbeats_captured_at ON heartbeats (captured_at DESC)`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_device_configs_cafe_id ON cafe_device_configs (cafe_id)`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_pricing_configs_cafe_id ON cafe_pricing_configs (cafe_id)`);

      client.release();
      usePostgres = true;
      console.log('PostgreSQL database initialized and table verified.');

      // Check if we should seed default data
      // (Removed default cafe seeding to keep DB empty by default)
      return;
    } catch (err) {
      console.warn('PostgreSQL connection failed or not available, using persistent file database:', (err as Error).message);
      usePostgres = false;
      pgPool = null;
    }
  }

  // Fallback to local persistent JSON store
  console.log('Using persistent local database storage (cafes_data.json).');
  if (!fs.existsSync(DATA_FILE)) {
    const initialData: Cafe[] = [];
    fs.writeFileSync(DATA_FILE, JSON.stringify(initialData, null, 2), 'utf-8');
  }
}


/**
 * Generate a 32-character cryptographically random unique API key
 */
export function generateApiKey(): string {
  return crypto.randomBytes(16).toString('hex'); // 16 bytes = 32 hex characters
}

/**
 * Helper to read cafes from file store
 */
function readLocalCafes(): Cafe[] {
  try {
    if (!fs.existsSync(DATA_FILE)) return [];
    const content = fs.readFileSync(DATA_FILE, 'utf-8');
    return JSON.parse(content);
  } catch (err) {
    console.error('Error reading local cafes data:', err);
    return [];
  }
}

/**
 * Helper to write cafes to file store
 */
function writeLocalCafes(cafes: Cafe[]): void {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(cafes, null, 2), 'utf-8');
  } catch (err) {
    console.error('Error writing local cafes data:', err);
  }
}

interface CafeTemporaryPasswordReset {
  passwordHash: string;
  expiresAt: string;
  consumedAt: string | null;
}

function readLocalTemporaryPasswordResets(): Record<string, CafeTemporaryPasswordReset> {
  try {
    if (!fs.existsSync(TEMPORARY_PASSWORD_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(TEMPORARY_PASSWORD_FILE, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, CafeTemporaryPasswordReset>
      : {};
  } catch (error) {
    console.error('Error reading temporary password reset store:', error);
    return {};
  }
}

function writeLocalTemporaryPasswordResets(resets: Record<string, CafeTemporaryPasswordReset>): void {
  const temporaryFile = `${TEMPORARY_PASSWORD_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.mkdirSync(path.dirname(TEMPORARY_PASSWORD_FILE), { recursive: true });
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(resets, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(temporaryFile, TEMPORARY_PASSWORD_FILE);
  } catch (error) {
    if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
    throw error;
  }
}

async function deriveTemporaryPasswordKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (error, key) => {
      if (error) reject(error);
      else resolve(key as Buffer);
    });
  });
}

export async function hashCafeTemporaryPassword(password: string): Promise<string> {
  if (!password || password.length > 128) throw new Error('Invalid temporary password length.');
  const salt = crypto.randomBytes(16);
  const key = await deriveTemporaryPasswordKey(password, salt);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

async function verifyCafeTemporaryPassword(password: string, storedHash: string): Promise<boolean> {
  const [saltHex, keyHex, extra] = String(storedHash || '').split(':');
  if (extra !== undefined || !/^[a-f0-9]{32}$/i.test(saltHex || '') || !/^[a-f0-9]{128}$/i.test(keyHex || '')) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(keyHex, 'hex');
  const actual = await deriveTemporaryPasswordKey(password, salt);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export async function issueCafeTemporaryPasswordReset(cafeId: number, passwordHash: string, expiresAt: string): Promise<void> {
  if (!Number.isInteger(cafeId) || cafeId <= 0 || !Number.isFinite(Date.parse(expiresAt))) {
    throw new Error('Invalid temporary password reset parameters.');
  }
  if (usePostgres && pgPool) {
    await pgPool.query(`
      INSERT INTO cafe_temporary_password_resets (cafe_id, password_hash, expires_at, consumed_at, created_at)
      VALUES ($1, $2, $3, NULL, CURRENT_TIMESTAMP)
      ON CONFLICT (cafe_id) DO UPDATE SET
        password_hash = EXCLUDED.password_hash,
        expires_at = EXCLUDED.expires_at,
        consumed_at = NULL,
        created_at = CURRENT_TIMESTAMP
    `, [cafeId, passwordHash, expiresAt]);
    return;
  }
  const resets = readLocalTemporaryPasswordResets();
  resets[String(cafeId)] = { passwordHash, expiresAt, consumedAt: null };
  writeLocalTemporaryPasswordResets(resets);
}

export async function consumeCafeTemporaryPasswordReset(cafeId: number, password: string): Promise<boolean> {
  if (!password || password.length > 128) return false;
  if (usePostgres && pgPool) {
    const result = await pgPool.query(
      'SELECT password_hash, expires_at, consumed_at FROM cafe_temporary_password_resets WHERE cafe_id = $1',
      [cafeId],
    );
    const row = result.rows[0];
    if (!row || row.consumed_at || new Date(row.expires_at).getTime() <= Date.now()) return false;
    if (!(await verifyCafeTemporaryPassword(password, String(row.password_hash)))) return false;
    const consumed = await pgPool.query(`
      UPDATE cafe_temporary_password_resets
      SET consumed_at = CURRENT_TIMESTAMP
      WHERE cafe_id = $1 AND password_hash = $2 AND consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP
      RETURNING cafe_id
    `, [cafeId, row.password_hash]);
    return consumed.rows.length === 1;
  }

  const resets = readLocalTemporaryPasswordResets();
  const row = resets[String(cafeId)];
  const expiry = row ? Date.parse(row.expiresAt) : Number.NaN;
  if (!row || row.consumedAt || !Number.isFinite(expiry) || expiry <= Date.now()) return false;
  if (!(await verifyCafeTemporaryPassword(password, row.passwordHash))) return false;
  const latest = readLocalTemporaryPasswordResets();
  const current = latest[String(cafeId)];
  if (!current || current.consumedAt || current.passwordHash !== row.passwordHash || Date.parse(current.expiresAt) <= Date.now()) return false;
  current.consumedAt = new Date().toISOString();
  writeLocalTemporaryPasswordResets(latest);
  return true;
}

export async function revokeCafeTemporaryPasswordReset(cafeId: number): Promise<void> {
  if (usePostgres && pgPool) {
    await pgPool.query('DELETE FROM cafe_temporary_password_resets WHERE cafe_id = $1', [cafeId]);
    return;
  }
  const resets = readLocalTemporaryPasswordResets();
  if (delete resets[String(cafeId)]) writeLocalTemporaryPasswordResets(resets);
}

export interface CafeTemporaryPasswordResetStatus {
  enabled: boolean;
  expiresAt: string;
}

export async function getCafeTemporaryPasswordResetStatuses(): Promise<Record<number, CafeTemporaryPasswordResetStatus>> {
  const statuses: Record<number, CafeTemporaryPasswordResetStatus> = {};
  if (usePostgres && pgPool) {
    const result = await pgPool.query('SELECT cafe_id, expires_at, consumed_at FROM cafe_temporary_password_resets');
    for (const row of result.rows) {
      const expiresAt = new Date(row.expires_at).toISOString();
      statuses[Number(row.cafe_id)] = {
        enabled: !row.consumed_at && Date.parse(expiresAt) > Date.now(),
        expiresAt,
      };
    }
    return statuses;
  }

  for (const [cafeId, row] of Object.entries(readLocalTemporaryPasswordResets())) {
    const expiry = Date.parse(row.expiresAt);
    if (!Number.isInteger(Number(cafeId)) || !Number.isFinite(expiry)) continue;
    statuses[Number(cafeId)] = {
      enabled: !row.consumedAt && expiry > Date.now(),
      expiresAt: row.expiresAt,
    };
  }
  return statuses;
}

/**
 * Get all cafes ordered by creation date descending
 */
export interface CafePage {
  cafes: Cafe[];
  total: number;
  active: number;
  suspended: number;
}

export async function getCafePage(options: { page?: number; pageSize?: number; search?: string; status?: string } = {}): Promise<CafePage> {
  const page = Math.max(1, Math.floor(options.page || 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize || 50)));
  const search = String(options.search || '').trim().toLowerCase();
  const status = options.status === 'active' || options.status === 'suspended' ? options.status : '';
  const offset = (page - 1) * pageSize;
  if (usePostgres && pgPool) {
    const values: unknown[] = [];
    const where: string[] = [];
    if (search) {
      values.push(`%${search}%`);
      where.push(`(lower(cafe_name) LIKE $${values.length} OR lower(owner_name) LIKE $${values.length} OR lower(email) LIKE $${values.length} OR lower(coalesce(slug, '')) LIKE $${values.length} OR cast(id AS text) LIKE $${values.length})`);
    }
    const searchClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const stats = await pgPool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'active')::int AS active, count(*) FILTER (WHERE status = 'suspended')::int AS suspended FROM cafes ${searchClause}`, values);
    if (status) { values.push(status); where.push(`status = $${values.length}`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const filteredCount = await pgPool.query(`SELECT count(*)::int AS total FROM cafes ${clause}`, values);
    values.push(pageSize, offset);
    const rows = await pgPool.query(`SELECT id, cafe_name, owner_name, email, api_key, status, created_at, slug FROM cafes ${clause} ORDER BY id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`, values);
    return { cafes: rows.rows.map((row) => ({ ...row, created_at: new Date(row.created_at).toISOString() })), total: filteredCount.rows[0].total, active: stats.rows[0].active, suspended: stats.rows[0].suspended };
  }
  const matching = readLocalCafes().filter((cafe) => !search || [cafe.cafe_name, cafe.owner_name, cafe.email, cafe.slug, cafe.id].some((value) => String(value ?? '').toLowerCase().includes(search)));
  const all = matching.filter((cafe) => !status || cafe.status === status).sort((a, b) => b.id - a.id);
  return { cafes: all.slice(offset, offset + pageSize), total: all.length, active: matching.filter((cafe) => cafe.status === 'active').length, suspended: matching.filter((cafe) => cafe.status === 'suspended').length };
}

export async function getAllCafes(): Promise<Cafe[]> {
  return (await getCafePage({ page: 1, pageSize: 100 })).cafes;
}

/**
 * Find cafe by the public POS slug.
 * Used by the heartbeat endpoint so an already-running POS learns about suspension.
 */
export async function findCafeBySlug(slug: string): Promise<Cafe | null> {
  const normalizedSlug = slug.trim().toLowerCase();
  if (!normalizedSlug) return null;
  if (usePostgres && pgPool) {
    const res = await pgPool.query('SELECT * FROM cafes WHERE lower(slug) = $1', [normalizedSlug]);
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      cafe_name: row.cafe_name,
      owner_name: row.owner_name,
      email: row.email,
      api_key: row.api_key,
      status: row.status,
      created_at: new Date(row.created_at).toISOString(),
      slug: row.slug || undefined,
      public_metadata: row.public_metadata || {},
    };
  }
  const cafes = readLocalCafes();
  return cafes.find((c) => String(c.slug || '').trim().toLowerCase() === normalizedSlug) || null;
}

export async function saveCafeGalleryImage(apiKey: string, slugHint: string, data: Buffer, mimeType: string): Promise<string | null> {
  const cafe = usePostgres && pgPool
    ? (await pgPool.query('SELECT slug FROM cafes WHERE ($1 <> \'\' AND api_key = $1) OR ($2 <> \'\' AND lower(slug) = lower($2)) LIMIT 1', [apiKey, slugHint])).rows[0]
    : readLocalCafes().find((item) => item.api_key === apiKey || String(item.slug || '').toLowerCase() === slugHint.toLowerCase());
  const resolvedSlug = String(cafe?.slug || slugHint || '').trim().toLowerCase();
  if (!resolvedSlug) return null;
  const previous = temporaryGalleryImages.get(resolvedSlug);
  if (previous) temporaryImageBytes -= previous.data.byteLength;
  temporaryGalleryImages.set(resolvedSlug, { data, mimeType, updatedAt: Date.now() });
  temporaryImageBytes += data.byteLength;
  while (temporaryImageBytes > TEMPORARY_IMAGE_MAX_BYTES && temporaryGalleryImages.size > 0) {
    const oldest = [...temporaryGalleryImages.entries()].sort(([, left], [, right]) => left.updatedAt - right.updatedAt)[0];
    if (!oldest) break;
    temporaryImageBytes -= oldest[1].data.byteLength;
    temporaryGalleryImages.delete(oldest[0]);
  }
  return resolvedSlug;
}

async function isCafeOnline(slug: string): Promise<boolean> {
  const normalizedSlug = String(slug || '').trim().toLowerCase();
  if (!normalizedSlug) return false;
  if (usePostgres && pgPool) {
    const result = await pgPool.query(`
      SELECT c.status, h.created_at AS heartbeat_received_at, h.captured_at
      FROM cafes c LEFT JOIN heartbeats h ON h.cafe_slug = c.slug
      WHERE lower(c.slug) = $1 LIMIT 1
    `, [normalizedSlug]);
    const row = result.rows[0];
    return Boolean(row && row.status === 'active' && isHeartbeatFresh(row.heartbeat_received_at || row.captured_at));
  }
  const cafe = readLocalCafes().find((item) => String(item.slug || '').trim().toLowerCase() === normalizedSlug);
  return Boolean(cafe && cafe.status === 'active' && isHeartbeatFresh(cafe.updated_at || cafe.captured_at));
}

export async function getCafeGalleryImage(slug: string): Promise<{ data: Buffer; mimeType: string } | null> {
  const image = temporaryGalleryImages.get(slug);
  if (!image || Date.now() - image.updatedAt > TEMPORARY_IMAGE_MAX_AGE_MS || !(await isCafeOnline(slug))) {
    if (image) temporaryImageBytes -= image.data.byteLength;
    temporaryGalleryImages.delete(slug);
    return null;
  }
  return { data: image.data, mimeType: image.mimeType };
}

export function refreshCafeGalleryImage(slug: string): void {
  const image = temporaryGalleryImages.get(String(slug || '').trim().toLowerCase());
  if (image) image.updatedAt = Date.now();
}

export async function removeDuplicateCafeSlug(slug: string, ownerApiKey: string): Promise<void> {
  if (!slug || !ownerApiKey) return;
  if (usePostgres && pgPool) {
    const result = await pgPool.query('SELECT api_key FROM cafes WHERE lower(slug) = $1 LIMIT 1', [slug.toLowerCase()]);
    if (result.rows[0] && result.rows[0].api_key !== ownerApiKey) {
      await pgPool.query('DELETE FROM heartbeats WHERE cafe_slug = $1', [slug]);
      await pgPool.query('DELETE FROM cafes WHERE lower(slug) = $1 AND api_key <> $2', [slug.toLowerCase(), ownerApiKey]);
    }
    return;
  }
  const cafes = readLocalCafes();
  const duplicate = cafes.find((cafe) => String(cafe.slug || '').toLowerCase() === slug.toLowerCase());
  if (duplicate && duplicate.api_key !== ownerApiKey) {
    writeLocalCafes(cafes.filter((cafe) => cafe !== duplicate));
      const removed = temporaryGalleryImages.get(slug);
      if (removed) temporaryImageBytes -= removed.data.byteLength;
      temporaryGalleryImages.delete(slug);
  }
}

/**
 * Find cafe by ID
 */
export async function getCafeById(id: number): Promise<Cafe | null> {
  if (usePostgres && pgPool) {
    const res = await pgPool.query('SELECT * FROM cafes WHERE id = $1', [id]);
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      cafe_name: row.cafe_name,
      owner_name: row.owner_name,
      email: row.email,
      api_key: row.api_key,
      status: row.status,
      created_at: new Date(row.created_at).toISOString(),
    };
  }

  const cafes = readLocalCafes();
  return cafes.find((c) => c.id === id) || null;
}

/**
 * Find cafe by ID and API Key (Used by POS verification)
 */
export async function findCafeByIdAndApiKey(id: number, apiKey: string): Promise<Cafe | null> {
  if (usePostgres && pgPool) {
    const res = await pgPool.query(
      'SELECT * FROM cafes WHERE id = $1 AND api_key = $2',
      [id, apiKey]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      cafe_name: row.cafe_name,
      owner_name: row.owner_name,
      email: row.email,
      api_key: row.api_key,
      status: row.status,
      created_at: new Date(row.created_at).toISOString(),
    };
  }

  const cafes = readLocalCafes();
  return cafes.find((c) => c.id === id && c.api_key === apiKey) || null;
}

/**
 * Create a new cafe with auto-generated 32-char API key and active status
 */
export async function createCafe(params: {
  cafe_name: string;
  owner_name: string;
  email: string;
}): Promise<Cafe> {
  const apiKey = generateApiKey();
  const status: 'active' = 'active';

  if (usePostgres && pgPool) {
    const res = await pgPool.query(
      `INSERT INTO cafes (cafe_name, owner_name, email, api_key, status)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [params.cafe_name.trim(), params.owner_name.trim(), params.email.trim(), apiKey, status]
    );
    const row = res.rows[0];
    return {
      id: row.id,
      cafe_name: row.cafe_name,
      owner_name: row.owner_name,
      email: row.email,
      api_key: row.api_key,
      status: row.status,
      created_at: new Date(row.created_at).toISOString(),
    };
  }

  const cafes = readLocalCafes();
  const nextId = cafes.length > 0 ? Math.max(...cafes.map((c) => c.id)) + 1 : 1;
  const newCafe: Cafe = {
    id: nextId,
    cafe_name: params.cafe_name.trim(),
    owner_name: params.owner_name.trim(),
    email: params.email.trim(),
    api_key: apiKey,
    status: 'active',
    created_at: new Date().toISOString(),
  };

  cafes.push(newCafe);
  writeLocalCafes(cafes);
  return newCafe;
}

/**
 * Update cafe status (active or suspended)
 */
export async function updateCafeStatus(id: number, status: 'active' | 'suspended'): Promise<Cafe | null> {
  if (usePostgres && pgPool) {
    const res = await pgPool.query(
      'UPDATE cafes SET status = $1 WHERE id = $2 RETURNING *',
      [status, id]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      cafe_name: row.cafe_name,
      owner_name: row.owner_name,
      email: row.email,
      api_key: row.api_key,
      status: row.status,
      created_at: new Date(row.created_at).toISOString(),
    };
  }

  const cafes = readLocalCafes();
  const index = cafes.findIndex((c) => c.id === id);
  if (index === -1) return null;

  cafes[index].status = status;
  writeLocalCafes(cafes);
  return cafes[index];
}

/** Permanently remove a cafe and its heartbeat/configuration snapshots. */
export async function deleteCafe(id: number): Promise<Cafe | null> {
  if (usePostgres && pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const cafeResult = await client.query('SELECT * FROM cafes WHERE id = $1 FOR UPDATE', [id]);
      if (cafeResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }

      const row = cafeResult.rows[0];
      const cafe: Cafe = {
        id: row.id,
        cafe_name: row.cafe_name,
        owner_name: row.owner_name,
        email: row.email,
        api_key: row.api_key,
        status: row.status,
        created_at: new Date(row.created_at).toISOString(),
      };
      const slug = String(row.slug || '');
      if (slug) await client.query('DELETE FROM heartbeats WHERE cafe_slug = $1', [slug]);
      await client.query('DELETE FROM cafe_device_configs WHERE cafe_id = $1', [slug || String(id)]);
      await client.query('DELETE FROM cafe_pricing_configs WHERE cafe_id = $1', [slug || String(id)]);
      await client.query('DELETE FROM cafe_happy_hours WHERE cafe_id = $1', [slug || String(id)]);
      await client.query('DELETE FROM cafe_happy_hours_pricing WHERE cafe_id = $1', [slug || String(id)]);
      await client.query('DELETE FROM cafes WHERE id = $1', [id]);
      await client.query('COMMIT');
      if (slug) temporaryGalleryImages.delete(slug.toLowerCase());
      return cafe;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  const cafes = readLocalCafes();
  const cafe = cafes.find((item) => item.id === id) || null;
  if (!cafe) return null;
  writeLocalCafes(cafes.filter((item) => item.id !== id));
  if (cafe.slug) temporaryGalleryImages.delete(cafe.slug.toLowerCase());
  return cafe;
}

export async function findCafeByApiKey(apiKey: string): Promise<Cafe | null> {
  if (usePostgres && pgPool) {
    const res = await pgPool.query('SELECT * FROM cafes WHERE api_key = $1', [apiKey]);
    if (res.rows.length === 0) return null;
    return res.rows[0];
  }
  const cafes = readLocalCafes();
  return cafes.find((c: Cafe) => c.api_key === apiKey) || null;
}

export async function saveCafeWebsiteOverrides(slug: string, overrides: Record<string, unknown>): Promise<boolean> {
  if (usePostgres && pgPool) {
    const result = await pgPool.query(
      `UPDATE cafes SET website_overrides = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE slug = $1 RETURNING id`,
      [slug, JSON.stringify(overrides)],
    );
    return result.rowCount > 0;
  }
  const cafes = readLocalCafes();
  const cafe = cafes.find((item) => item.slug === slug);
  if (!cafe) return false;
  cafe.website_overrides = overrides;
  cafe.updated_at = new Date().toISOString();
  writeLocalCafes(cafes);
  return true;
}

function durationToMinutes(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(1, Math.round(value));
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return 60;
  const hours = Number(text.match(/(\\d+(?:\\.\\d+)?)\\s*h(?:ours?|r)?/)?.[1] || 0);
  const minutes = Number(text.match(/(\\d+(?:\\.\\d+)?)\\s*m(?:in(?:ute)?s?)?/)?.[1] || 0);
  if (hours || minutes) return Math.max(1, Math.round(hours * 60 + minutes));
  const numeric = Number(text.replace(/[^0-9.]/g, ''));
  return Number.isFinite(numeric) && numeric > 0 ? Math.max(1, Math.round(numeric)) : 60;
}

export async function syncCafeHeartbeat(
  slug: string,
  cafeName: string,
  categories: any[],
  publicMetadata: any,
  availability: any[],
  capturedAt: string,
  configurations: any

): Promise<{ cafeUpserted: boolean; heartbeatUpserted: boolean }> {
  if (usePostgres && pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      
      // Upsert Cafe
      const cafeRes = await client.query(
        `INSERT INTO cafes (slug, cafe_name, categories, public_metadata, owner_name, email, api_key)
         VALUES ($1, $2, $3, $4, 'Auto Registered', 'auto@detected.pos', $5)
         ON CONFLICT (slug) DO UPDATE SET 
           cafe_name = EXCLUDED.cafe_name,
           categories = EXCLUDED.categories,
           public_metadata = EXCLUDED.public_metadata,
           updated_at = CURRENT_TIMESTAMP
         RETURNING id`,
        [slug, cafeName, JSON.stringify(categories || []), JSON.stringify(publicMetadata || {}), generateApiKey()]
      );

      // Upsert Heartbeat
      await client.query(
        `INSERT INTO heartbeats (cafe_slug, captured_at, availability)
         VALUES ($1, $2, $3)
         ON CONFLICT (cafe_slug) DO UPDATE SET
           captured_at = EXCLUDED.captured_at,
           availability = EXCLUDED.availability,
           created_at = CURRENT_TIMESTAMP`,
        [slug, capturedAt || new Date().toISOString(), JSON.stringify(availability || [])]
      );
      
      
      // Process configurations
      if (configurations) {
        if (configurations.devices && Array.isArray(configurations.devices)) {
          // Replace the snapshot, rather than accumulating old/default rows.
          await client.query('DELETE FROM cafe_device_configs WHERE cafe_id = $1', [slug]);
          for (const d of configurations.devices) {
            const nestedSeats = Array.isArray(d.seats) && d.seats.length > 0 ? d.seats : [d];
            for (const seat of nestedSeats) {
              const seatName = seat.seatName ?? seat.seat_name ?? seat.name ?? seat.id ?? d.seatName ?? d.seat_name ?? d.name ?? null;
              const seatStatus = seat.status ?? (seat.available === true ? 'available' : seat.available === false ? 'in_use' : d.status);
              const seatStart = seat.startTime ?? seat.start_time ?? d.startTime ?? d.start_time ?? null;
              const seatEnd = seat.endTime ?? seat.end_time ?? d.endTime ?? d.end_time ?? null;
              const seatEnabled = seat.enabled ?? d.enabled ?? true;
              await client.query(
                `INSERT INTO cafe_device_configs (cafe_id, category, name, seat_name, count, status, start_time, end_time, enabled)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                 ON CONFLICT (cafe_id, category, seat_name) DO UPDATE SET
                   name = EXCLUDED.name,
                   count = EXCLUDED.count,
                   status = EXCLUDED.status,
                   start_time = EXCLUDED.start_time,
                   end_time = EXCLUDED.end_time,
                   enabled = EXCLUDED.enabled,
                   updated_at = CURRENT_TIMESTAMP`,
                [slug, d.category, seat.name ?? d.name ?? null, seatName, seat.count ?? d.count ?? 1, seatStatus, seatStart, seatEnd, seatEnabled]
              );
            }
          }
        }
        
        if (configurations.pricing && Array.isArray(configurations.pricing)) {
          for (const p of configurations.pricing) {
            await client.query(
              `INSERT INTO cafe_pricing_configs (cafe_id, category, duration, price, person_count, pricing_type, website_visible)
               VALUES ($1, $2, $3, $4, $5, 'regular', $6)
               ON CONFLICT (cafe_id, category, duration, person_count) DO UPDATE SET
                 price = EXCLUDED.price,
                 pricing_type = EXCLUDED.pricing_type,
                 website_visible = EXCLUDED.website_visible,
                 updated_at = CURRENT_TIMESTAMP`,
              [slug, p.category, durationToMinutes(p.duration), p.price, p.personCount, p.websiteVisible !== false]
            );
          }
        }

        if (configurations.happyHours && Array.isArray(configurations.happyHours)) {
          for (const h of configurations.happyHours) {
            await client.query(
              `INSERT INTO cafe_happy_hours (cafe_id, category, start_time, end_time, enabled)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (cafe_id, category) DO UPDATE SET
                 start_time = EXCLUDED.start_time,
                 end_time = EXCLUDED.end_time,
                 enabled = EXCLUDED.enabled,
                 updated_at = CURRENT_TIMESTAMP`,
              [slug, h.category, h.startTime, h.endTime, h.enabled]
            );
          }
        }

        if (configurations.happyHoursPricing && Array.isArray(configurations.happyHoursPricing)) {
          for (const hp of configurations.happyHoursPricing) {
            await client.query(
              `INSERT INTO cafe_happy_hours_pricing (cafe_id, category, duration, price, person_count, website_visible)
               VALUES ($1, $2, $3, $4, $5, $6)
               ON CONFLICT (cafe_id, category, duration, person_count) DO UPDATE SET
                 price = EXCLUDED.price,
                 website_visible = EXCLUDED.website_visible,
                 updated_at = CURRENT_TIMESTAMP`,
              [slug, hp.category, durationToMinutes(hp.duration), hp.price, hp.personCount, hp.websiteVisible !== false]
            );
          }
        }
      }

      await client.query('COMMIT');
      return { cafeUpserted: true, heartbeatUpserted: true };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } else {
    // Local JSON fallback
    const cafes = readLocalCafes();
    let cafe = cafes.find(c => c.slug === slug);
    if (!cafe) {
      const nextId = cafes.length > 0 ? Math.max(...cafes.map((c) => c.id)) + 1 : 1;
      cafe = {
        id: nextId,
        slug,
        cafe_name: cafeName,
        categories,
        public_metadata: publicMetadata,
        owner_name: 'Auto Registered',
        email: 'auto@detected.pos',
        api_key: generateApiKey(),
        status: 'active',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      cafes.push(cafe);
    } else {
      cafe.cafe_name = cafeName;
      cafe.categories = categories;
      cafe.public_metadata = publicMetadata;
      cafe.updated_at = new Date().toISOString();
    }
    cafe.updated_at = new Date().toISOString();
    cafe.availability = availability || [];
    cafe.captured_at = capturedAt || new Date().toISOString();
    cafe.configurations = configurations;
    writeLocalCafes(cafes);
    return { cafeUpserted: true, heartbeatUpserted: true };
  }
}


export async function getLiveStatus(): Promise<any[]> {
  if (usePostgres && pgPool) {
    const res = await pgPool.query(`
      SELECT c.*, h.availability, h.captured_at, h.created_at AS heartbeat_received_at,
             (SELECT json_agg(row_to_json(cdc)) FROM cafe_device_configs cdc WHERE cdc.cafe_id = c.slug) as device_configs,
             (SELECT json_agg(row_to_json(cpc)) FROM cafe_pricing_configs cpc WHERE cpc.cafe_id = c.slug) as pricing_configs,
             (SELECT json_agg(row_to_json(chh)) FROM cafe_happy_hours chh WHERE chh.cafe_id = c.slug) as happy_hours,
             (SELECT json_agg(row_to_json(chhp)) FROM cafe_happy_hours_pricing chhp WHERE chhp.cafe_id = c.slug) as happy_hours_pricing
      FROM cafes c
      LEFT JOIN heartbeats h ON c.slug = h.cafe_slug
      ORDER BY c.id DESC
    `);
    
    return res.rows.map(row => {
      // Use the server-side receipt time for freshness so an old POS payload
      // cannot make an inactive café look online again.
      const heartbeatTimestamp = row.heartbeat_received_at || row.captured_at;
      const isOnline = row.status === 'active' && isHeartbeatFresh(heartbeatTimestamp);
      const liveStatus = row.status === 'suspended' ? 'suspended' : isOnline ? 'active' : 'offline';
      const devices = isOnline && row.availability && Array.isArray(row.availability)
        ? row.availability.map((a: any) => ({
            ...a,
            type: a.category || a.type || 'PC',
            total: Number(a.total || 0),
            available: Number(a.available || 0),
            inUse: Math.max(0, Number(a.total || 0) - Number(a.available || 0)),
            seats: a.seats || a.seatAvailability || []
          }))
        : [];

      return {
        cafe_id: row.id,
        cafe_slug: row.slug,
        cafe_name: row.cafe_name,
        status: liveStatus,
        license_status: row.status,
        is_online: isOnline,
        devices,
        recent_entries: [],
        last_heartbeat: row.heartbeat_received_at || row.captured_at,
        availability: isOnline ? (row.availability || []) : [],
        cafe_details: buildCafePublicDetails({ ...(row.public_metadata || {}), ...(row.website_overrides?.metadata || {}) }, { categories: row.categories || [] }),
        configurations: {
          devices: (row.device_configs || []).map((device: any) => ({
            ...device,
            seat_name: device.seat_name || device.name || `${device.category || 'Device'} seat`,
            status: device.status || (device.enabled === false ? 'disabled' : 'available'),
            start_time: device.start_time || null,
            end_time: device.end_time || null
          })),
          pricing: row.website_overrides?.configurations?.pricing ?? row.pricing_configs ?? [],
          happyHours: row.website_overrides?.configurations?.happyHours ?? row.happy_hours ?? [],
          happyHoursPricing: row.website_overrides?.configurations?.happyHoursPricing ?? row.happy_hours_pricing ?? [],
          foodItems: row.website_overrides?.configurations?.foodItems ?? row.public_metadata?.foodItems ?? []
        }
      };
    });
  }
  
  // Local JSON fallback
  const cafes = readLocalCafes();
  return cafes.map(cafe => {
    const heartbeatTimestamp = cafe.updated_at;
    const isOnline = cafe.status === 'active' && isHeartbeatFresh(heartbeatTimestamp);
    const liveStatus = cafe.status === 'suspended' ? 'suspended' : isOnline ? 'active' : 'offline';
    const devices = isOnline && Array.isArray(cafe.availability)
      ? cafe.availability.map((a: any) => ({
          ...a,
          type: a.category || a.type || 'PC',
          total: Number(a.total || 0),
          available: Number(a.available || 0),
          inUse: Math.max(0, Number(a.total || 0) - Number(a.available || 0)),
          seats: a.seats || a.seatAvailability || []
        }))
      : [];

    return {
      cafe_id: cafe.id,
      cafe_slug: cafe.slug,
      cafe_name: cafe.cafe_name,
      status: liveStatus,
      license_status: cafe.status,
      is_online: isOnline,
      devices,
      recent_entries: [],
      last_heartbeat: heartbeatTimestamp,
      availability: isOnline ? (cafe.availability || []) : [],
      cafe_details: buildCafePublicDetails({ ...(cafe.public_metadata || {}), ...(cafe.website_overrides?.metadata || {}) }, { categories: cafe.categories || [] }),
      configurations: cafe.website_overrides?.configurations || cafe.configurations || { devices: [], pricing: [], happyHours: [], happyHoursPricing: [], foodItems: [] }
    };
  });
}
