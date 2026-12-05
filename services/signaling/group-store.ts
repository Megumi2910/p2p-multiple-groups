import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual
} from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import pg from 'pg'

const { Pool } = pg

export type GroupStoreMode = 'memory' | 'sqlite' | 'postgres'

export interface PersistedDynamicGroup {
  groupId: string
  token: string
  tokenHash: string
  ownerPeerId: string | null
  ownerSecretHash: string
  createdAt: string
  updatedAt: string
}

export type CreateGroupStoreResult = 'created' | 'group_exists' | 'token_conflict'

export interface GroupRegistryStore {
  readonly mode: GroupStoreMode
  readonly isPersistent: boolean
  init(): Promise<void>
  getByGroupId(groupId: string): Promise<PersistedDynamicGroup | null>
  getByTokenHash(tokenHash: string): Promise<PersistedDynamicGroup | null>
  createGroup(record: PersistedDynamicGroup): Promise<CreateGroupStoreResult>
  updateToken(groupId: string, token: string, tokenHash: string, updatedAt: string): Promise<boolean>
  updateOwnerPeerId(groupId: string, ownerPeerId: string, updatedAt: string): Promise<boolean>
  deleteGroup(groupId: string): Promise<boolean>
  close(): Promise<void>
}

export interface GroupRegistryStoreOptions {
  databaseUrl?: string
  sqlitePath?: string
  dbEncryptionKey?: string
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf-8').digest('hex')
}

export function hashOwnerSecret(ownerSecret: string): string {
  const saltHex = randomBytes(16).toString('hex')
  const digestHex = createHash('sha256').update(`${saltHex}:${ownerSecret}`, 'utf-8').digest('hex')
  return `s256:${saltHex}:${digestHex}`
}

export function verifyOwnerSecret(ownerSecret: string, storedHash: string): boolean {
  if (!ownerSecret || !storedHash) return false
  const parts = storedHash.split(':')
  if (parts.length !== 3 || parts[0] !== 's256') return false
  const [, saltHex, digestHex] = parts
  if (!/^[0-9a-f]{32}$/.test(saltHex) || !/^[0-9a-f]{64}$/.test(digestHex)) {
    return false
  }
  const expectedHex = createHash('sha256').update(`${saltHex}:${ownerSecret}`, 'utf-8').digest('hex')
  const a = Buffer.from(digestHex, 'hex')
  const b = Buffer.from(expectedHex, 'hex')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

export function deriveDbEncryptionKey(rawKey?: string): Buffer | null {
  if (!rawKey || rawKey.trim().length === 0) return null
  const trimmed = rawKey.trim()
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex')
  }
  if (/^[A-Za-z0-9_-]{43}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64url')
    if (decoded.byteLength === 32) return decoded
  }
  if (/^[A-Za-z0-9+/]{43,44}={0,2}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64')
    if (decoded.byteLength === 32) return decoded
  }
  if (trimmed.length >= 32) {
    return createHash('sha256').update(trimmed, 'utf-8').digest()
  }
  throw new Error('P2P_MULTIPLE_GROUPS_DB_ENCRYPTION_KEY must be a 32-byte hex/base64url key or at least 32 characters')
}

function encodeTokenForStorage(token: string, key: Buffer | null): string {
  if (!key) return token
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(token, 'utf-8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`
}

function decodeTokenFromStorage(stored: string, key: Buffer | null): string {
  if (!stored.startsWith('enc:v1:')) return stored
  if (!key) {
    throw new Error('Encrypted invite token found in database but P2P_MULTIPLE_GROUPS_DB_ENCRYPTION_KEY is not configured')
  }
  const parts = stored.split(':')
  if (parts.length !== 5) {
    throw new Error('Corrupt encrypted invite token format in database')
  }
  const [, , ivHex, tagHex, ctHex] = parts
  const iv = Buffer.from(ivHex, 'hex')
  const tag = Buffer.from(tagHex, 'hex')
  const ct = Buffer.from(ctHex, 'hex')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf-8')
}

export class MemoryGroupStore implements GroupRegistryStore {
  readonly mode: GroupStoreMode = 'memory'
  readonly isPersistent = false
  private readonly byGroupId = new Map<string, PersistedDynamicGroup>()
  private readonly groupIdByTokenHash = new Map<string, string>()

  async init(): Promise<void> {
    // no-op
  }

  async getByGroupId(groupId: string): Promise<PersistedDynamicGroup | null> {
    const found = this.byGroupId.get(groupId)
    return found ? { ...found } : null
  }

  async getByTokenHash(tokenHash: string): Promise<PersistedDynamicGroup | null> {
    const groupId = this.groupIdByTokenHash.get(tokenHash)
    if (!groupId) return null
    const found = this.byGroupId.get(groupId)
    return found ? { ...found } : null
  }

  async createGroup(record: PersistedDynamicGroup): Promise<CreateGroupStoreResult> {
    if (this.byGroupId.has(record.groupId)) return 'group_exists'
    if (this.groupIdByTokenHash.has(record.tokenHash)) return 'token_conflict'
    this.byGroupId.set(record.groupId, { ...record })
    this.groupIdByTokenHash.set(record.tokenHash, record.groupId)
    return 'created'
  }

  async updateToken(groupId: string, token: string, tokenHash: string, updatedAt: string): Promise<boolean> {
    const existing = this.byGroupId.get(groupId)
    if (!existing) return false
    const ownerOfHash = this.groupIdByTokenHash.get(tokenHash)
    if (ownerOfHash && ownerOfHash !== groupId) return false
    this.groupIdByTokenHash.delete(existing.tokenHash)
    existing.token = token
    existing.tokenHash = tokenHash
    existing.updatedAt = updatedAt
    this.groupIdByTokenHash.set(tokenHash, groupId)
    return true
  }

  async updateOwnerPeerId(groupId: string, ownerPeerId: string, updatedAt: string): Promise<boolean> {
    const existing = this.byGroupId.get(groupId)
    if (!existing) return false
    existing.ownerPeerId = ownerPeerId
    existing.updatedAt = updatedAt
    return true
  }

  async deleteGroup(groupId: string): Promise<boolean> {
    const existing = this.byGroupId.get(groupId)
    if (!existing) return false
    this.groupIdByTokenHash.delete(existing.tokenHash)
    this.byGroupId.delete(groupId)
    return true
  }

  async close(): Promise<void> {
    this.byGroupId.clear()
    this.groupIdByTokenHash.clear()
  }
}

interface SqliteStatementLike {
  get(...params: unknown[]): Record<string, unknown> | undefined
  run(...params: unknown[]): { changes: number | bigint }
}

interface SqliteDatabaseLike {
  exec(sql: string): void
  prepare(sql: string): SqliteStatementLike
  close(): void
}

interface SqliteModuleLike {
  DatabaseSync: new (path: string) => SqliteDatabaseLike
}

export class SqliteGroupStore implements GroupRegistryStore {
  readonly mode: GroupStoreMode = 'sqlite'
  readonly isPersistent = true
  private readonly filePath: string
  private readonly encryptionKey: Buffer | null
  private db: SqliteDatabaseLike | null = null

  constructor(filePath: string, encryptionKey: Buffer | null = null) {
    this.filePath = filePath
    this.encryptionKey = encryptionKey
  }

  async init(): Promise<void> {
    if (this.db) return
    if (this.filePath !== ':memory:') {
      await mkdir(dirname(this.filePath), { recursive: true })
    }
    const sqliteModule = (await import('node:sqlite' as string)) as SqliteModuleLike
    const db = new sqliteModule.DatabaseSync(this.filePath)
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
    db.exec(`
      CREATE TABLE IF NOT EXISTS signaling_groups (
        group_id TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        owner_peer_id TEXT,
        owner_secret_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)
    this.db = db
  }

  private getDb(): SqliteDatabaseLike {
    if (!this.db) {
      throw new Error('SqliteGroupStore is not initialized')
    }
    return this.db
  }

  private mapRow(row: Record<string, unknown> | undefined): PersistedDynamicGroup | null {
    if (!row) return null
    return {
      groupId: String(row.group_id),
      token: decodeTokenFromStorage(String(row.token), this.encryptionKey),
      tokenHash: String(row.token_hash),
      ownerPeerId: row.owner_peer_id === null || row.owner_peer_id === undefined ? null : String(row.owner_peer_id),
      ownerSecretHash: String(row.owner_secret_hash),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    }
  }

  async getByGroupId(groupId: string): Promise<PersistedDynamicGroup | null> {
    const row = this.getDb()
      .prepare(
        'SELECT group_id, token, token_hash, owner_peer_id, owner_secret_hash, created_at, updated_at FROM signaling_groups WHERE group_id = ?'
      )
      .get(groupId)
    return this.mapRow(row)
  }

  async getByTokenHash(tokenHash: string): Promise<PersistedDynamicGroup | null> {
    const row = this.getDb()
      .prepare(
        'SELECT group_id, token, token_hash, owner_peer_id, owner_secret_hash, created_at, updated_at FROM signaling_groups WHERE token_hash = ?'
      )
      .get(tokenHash)
    return this.mapRow(row)
  }

  async createGroup(record: PersistedDynamicGroup): Promise<CreateGroupStoreResult> {
    const encodedToken = encodeTokenForStorage(record.token, this.encryptionKey)
    try {
      this.getDb()
        .prepare(
          `INSERT INTO signaling_groups (group_id, token, token_hash, owner_peer_id, owner_secret_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.groupId,
          encodedToken,
          record.tokenHash,
          record.ownerPeerId,
          record.ownerSecretHash,
          record.createdAt,
          record.updatedAt
        )
      return 'created'
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('signaling_groups.group_id') || msg.includes('PRIMARY KEY')) {
        return 'group_exists'
      }
      if (msg.includes('signaling_groups.token_hash')) {
        return 'token_conflict'
      }
      throw err
    }
  }

  async updateToken(groupId: string, token: string, tokenHash: string, updatedAt: string): Promise<boolean> {
    const encodedToken = encodeTokenForStorage(token, this.encryptionKey)
    try {
      const res = this.getDb()
        .prepare('UPDATE signaling_groups SET token = ?, token_hash = ?, updated_at = ? WHERE group_id = ?')
        .run(encodedToken, tokenHash, updatedAt, groupId)
      return Number(res.changes) > 0
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('signaling_groups.token_hash')) {
        return false
      }
      throw err
    }
  }

  async updateOwnerPeerId(groupId: string, ownerPeerId: string, updatedAt: string): Promise<boolean> {
    const res = this.getDb()
      .prepare('UPDATE signaling_groups SET owner_peer_id = ?, updated_at = ? WHERE group_id = ?')
      .run(ownerPeerId, updatedAt, groupId)
    return Number(res.changes) > 0
  }

  async deleteGroup(groupId: string): Promise<boolean> {
    const res = this.getDb().prepare('DELETE FROM signaling_groups WHERE group_id = ?').run(groupId)
    return Number(res.changes) > 0
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close()
      this.db = null
    }
  }
}

function resolvePostgresSsl(databaseUrl: string): boolean | { rejectUnauthorized: boolean } | undefined {
  let parsed: URL
  try {
    parsed = new URL(databaseUrl)
  } catch {
    return undefined
  }
  const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase()
  if (sslMode === 'disable') return false
  if (sslMode === 'no-verify') return { rejectUnauthorized: false }
  if (sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full') {
    return { rejectUnauthorized: true }
  }
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return undefined
  }
  return { rejectUnauthorized: true }
}

export class PostgresGroupStore implements GroupRegistryStore {
  readonly mode: GroupStoreMode = 'postgres'
  readonly isPersistent = true
  private readonly databaseUrl: string
  private readonly encryptionKey: Buffer | null
  private pool: pg.Pool | null = null

  constructor(databaseUrl: string, encryptionKey: Buffer | null = null) {
    this.databaseUrl = databaseUrl
    this.encryptionKey = encryptionKey
  }

  async init(): Promise<void> {
    if (this.pool) return
    const pool = new Pool({
      connectionString: this.databaseUrl,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ssl: resolvePostgresSsl(this.databaseUrl)
    })
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS signaling_groups (
          group_id TEXT PRIMARY KEY CHECK (char_length(group_id) BETWEEN 1 AND 32),
          token TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          owner_peer_id TEXT,
          owner_secret_hash TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `)
      this.pool = pool
    } catch (err) {
      await pool.end().catch(() => {})
      throw err
    }
  }

  private getPool(): pg.Pool {
    if (!this.pool) {
      throw new Error('PostgresGroupStore is not initialized')
    }
    return this.pool
  }

  private mapRow(row: Record<string, unknown> | undefined): PersistedDynamicGroup | null {
    if (!row) return null
    const toIso = (val: unknown): string => (val instanceof Date ? val.toISOString() : String(val))
    return {
      groupId: String(row.group_id),
      token: decodeTokenFromStorage(String(row.token), this.encryptionKey),
      tokenHash: String(row.token_hash),
      ownerPeerId: row.owner_peer_id === null || row.owner_peer_id === undefined ? null : String(row.owner_peer_id),
      ownerSecretHash: String(row.owner_secret_hash),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at)
    }
  }

  async getByGroupId(groupId: string): Promise<PersistedDynamicGroup | null> {
    const res = await this.getPool().query(
      'SELECT group_id, token, token_hash, owner_peer_id, owner_secret_hash, created_at, updated_at FROM signaling_groups WHERE group_id = $1',
      [groupId]
    )
    return this.mapRow(res.rows[0] as Record<string, unknown> | undefined)
  }

  async getByTokenHash(tokenHash: string): Promise<PersistedDynamicGroup | null> {
    const res = await this.getPool().query(
      'SELECT group_id, token, token_hash, owner_peer_id, owner_secret_hash, created_at, updated_at FROM signaling_groups WHERE token_hash = $1',
      [tokenHash]
    )
    return this.mapRow(res.rows[0] as Record<string, unknown> | undefined)
  }

  async createGroup(record: PersistedDynamicGroup): Promise<CreateGroupStoreResult> {
    const encodedToken = encodeTokenForStorage(record.token, this.encryptionKey)
    try {
      await this.getPool().query(
        `INSERT INTO signaling_groups (group_id, token, token_hash, owner_peer_id, owner_secret_hash, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)`,
        [
          record.groupId,
          encodedToken,
          record.tokenHash,
          record.ownerPeerId,
          record.ownerSecretHash,
          record.createdAt,
          record.updatedAt
        ]
      )
      return 'created'
    } catch (err: unknown) {
      const pgErr = err as { code?: string; constraint?: string; detail?: string }
      if (pgErr?.code === '23505') {
        if (pgErr.constraint?.includes('token_hash') || pgErr.detail?.includes('(token_hash)')) {
          return 'token_conflict'
        }
        return 'group_exists'
      }
      throw err
    }
  }

  async updateToken(groupId: string, token: string, tokenHash: string, updatedAt: string): Promise<boolean> {
    const encodedToken = encodeTokenForStorage(token, this.encryptionKey)
    try {
      const res = await this.getPool().query(
        'UPDATE signaling_groups SET token = $1, token_hash = $2, updated_at = $3::timestamptz WHERE group_id = $4',
        [encodedToken, tokenHash, updatedAt, groupId]
      )
      return (res.rowCount ?? 0) > 0
    } catch (err: unknown) {
      const pgErr = err as { code?: string }
      if (pgErr?.code === '23505') {
        return false
      }
      throw err
    }
  }

  async updateOwnerPeerId(groupId: string, ownerPeerId: string, updatedAt: string): Promise<boolean> {
    const res = await this.getPool().query(
      'UPDATE signaling_groups SET owner_peer_id = $1, updated_at = $2::timestamptz WHERE group_id = $3',
      [ownerPeerId, updatedAt, groupId]
    )
    return (res.rowCount ?? 0) > 0
  }

  async deleteGroup(groupId: string): Promise<boolean> {
    const res = await this.getPool().query('DELETE FROM signaling_groups WHERE group_id = $1', [groupId])
    return (res.rowCount ?? 0) > 0
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end()
      this.pool = null
    }
  }
}

export async function createGroupRegistryStore(options: GroupRegistryStoreOptions): Promise<GroupRegistryStore> {
  const encryptionKey = deriveDbEncryptionKey(options.dbEncryptionKey)
  let store: GroupRegistryStore
  if (options.databaseUrl) {
    store = new PostgresGroupStore(options.databaseUrl, encryptionKey)
  } else if (options.sqlitePath) {
    store = new SqliteGroupStore(options.sqlitePath, encryptionKey)
  } else {
    store = new MemoryGroupStore()
  }
  await store.init()
  return store
}
