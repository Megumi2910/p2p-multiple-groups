import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { MultiGroupTransfer, P2pCandidatePath, P2pTransferState } from '../../shared/p2p.ts'

export const TRANSFER_HISTORY_FILE = 'transfer-history.json'
export const MAX_TRANSFER_HISTORY_ENTRIES = 200

const TERMINAL_STATES = new Set<P2pTransferState>(['completed', 'failed', 'cancelled'])
const VALID_PATHS = new Set<P2pCandidatePath>(['direct', 'relay', 'unknown'])

export interface PersistedTransferHistoryV1 {
  version: 1
  entries: MultiGroupTransfer[]
}

export interface TransferHistoryStore {
  readonly filePath: string
  load(): Promise<MultiGroupTransfer[]>
  save(entries: readonly MultiGroupTransfer[]): void
  flush(): Promise<void>
}

function sanitizeEntry(raw: unknown): MultiGroupTransfer | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>

  if (
    typeof r.id !== 'string' ||
    !r.id ||
    typeof r.groupKey !== 'string' ||
    !r.groupKey ||
    typeof r.groupId !== 'string' ||
    !r.groupId ||
    (r.direction !== 'upload' && r.direction !== 'download') ||
    typeof r.fileName !== 'string' ||
    typeof r.peerId !== 'string' ||
    typeof r.peerName !== 'string' ||
    typeof r.size !== 'number' ||
    !Number.isFinite(r.size) ||
    r.size < 0 ||
    typeof r.transferredBytes !== 'number' ||
    !Number.isFinite(r.transferredBytes) ||
    r.transferredBytes < 0 ||
    typeof r.sha256 !== 'string' ||
    typeof r.state !== 'string' ||
    !TERMINAL_STATES.has(r.state as P2pTransferState) ||
    typeof r.path !== 'string' ||
    !VALID_PATHS.has(r.path as P2pCandidatePath) ||
    typeof r.startedAt !== 'number' ||
    !Number.isFinite(r.startedAt) ||
    typeof r.updatedAt !== 'number' ||
    !Number.isFinite(r.updatedAt)
  ) {
    return null
  }

  return {
    id: r.id,
    groupKey: r.groupKey,
    groupId: r.groupId,
    direction: r.direction,
    fileName: r.fileName,
    peerId: r.peerId,
    peerName: r.peerName,
    size: r.size,
    transferredBytes: r.transferredBytes,
    sha256: r.sha256,
    state: r.state as P2pTransferState,
    path: r.path as P2pCandidatePath,
    message: typeof r.message === 'string' ? r.message : null,
    // Persisted historical records from prior app runs do not retain active .part resume handles.
    canResume: false,
    resumedFromBytes:
      typeof r.resumedFromBytes === 'number' && Number.isFinite(r.resumedFromBytes)
        ? r.resumedFromBytes
        : undefined,
    startedAt: r.startedAt,
    updatedAt: r.updatedAt
  }
}

async function atomicWriteJson(filePath: string, payload: PersistedTransferHistoryV1): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  const content = `${JSON.stringify(payload, null, 2)}\n`
  try {
    await writeFile(tmpPath, content, 'utf8')
    await rename(tmpPath, filePath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
}

export function createTransferHistoryStore(dataDirectory: string): TransferHistoryStore {
  const filePath = join(dataDirectory, TRANSFER_HISTORY_FILE)
  let pendingSnapshot: MultiGroupTransfer[] | null = null
  let writeLoop: Promise<void> | null = null

  async function drainWrites(): Promise<void> {
    while (pendingSnapshot !== null) {
      const snapshot = pendingSnapshot
      pendingSnapshot = null
      try {
        await atomicWriteJson(filePath, {
          version: 1,
          entries: snapshot
        })
      } catch (err) {
        console.warn('[TransferHistoryStore] Failed to persist transfer history:', err)
      }
    }
  }

  return {
    filePath,

    async load(): Promise<MultiGroupTransfer[]> {
      try {
        const raw = await readFile(filePath, 'utf8')
        const parsed = JSON.parse(raw) as unknown
        if (!parsed || typeof parsed !== 'object') {
          return []
        }
        const record = parsed as Record<string, unknown>
        if (record.version !== 1 || !Array.isArray(record.entries)) {
          return []
        }
        const entries: MultiGroupTransfer[] = []
        const seenIds = new Set<string>()
        for (const item of record.entries) {
          const sanitized = sanitizeEntry(item)
          if (!sanitized || seenIds.has(sanitized.id)) continue
          seenIds.add(sanitized.id)
          entries.push(sanitized)
        }
        entries.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        return entries.slice(0, MAX_TRANSFER_HISTORY_ENTRIES)
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code !== 'ENOENT') {
          console.warn('[TransferHistoryStore] Ignoring unreadable transfer history file:', err)
        }
        return []
      }
    },

    save(entries: readonly MultiGroupTransfer[]): void {
      pendingSnapshot = entries.slice(0, MAX_TRANSFER_HISTORY_ENTRIES).map((entry) => ({
        ...entry,
        canResume: false
      }))
      if (!writeLoop) {
        writeLoop = drainWrites().finally(() => {
          writeLoop = null
          if (pendingSnapshot !== null) {
            writeLoop = drainWrites().finally(() => {
              writeLoop = null
            })
          }
        })
      }
    },

    async flush(): Promise<void> {
      while (writeLoop) {
        await writeLoop
      }
    }
  }
}
