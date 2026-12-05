import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  createTransferHistoryStore,
  MAX_TRANSFER_HISTORY_ENTRIES,
  TRANSFER_HISTORY_FILE
} from '../src/main/p2p/transfer-history-store.ts'
import { createPeerEngine } from '../src/main/p2p/engine.ts'
import type { MultiGroupTransfer } from '../src/shared/p2p.ts'

function makeTransfer(overrides: Partial<MultiGroupTransfer> = {}): MultiGroupTransfer {
  const now = Date.now()
  return {
    id: `tx-${Math.random().toString(16).slice(2)}`,
    groupKey: 'ws://127.0.0.1:45800/signal|team-alpha',
    groupId: 'team-alpha',
    direction: 'download',
    fileName: 'report.pdf',
    peerId: 'peer-remote-1',
    peerName: 'Peer Beta',
    size: 4096,
    transferredBytes: 4096,
    sha256: 'a'.repeat(64),
    state: 'completed',
    path: 'direct',
    message: 'Transfer completed and verified by receiver.',
    canResume: false,
    startedAt: now - 3000,
    updatedAt: now,
    ...overrides
  }
}

describe('TransferHistoryStore & Local Transfer History Persistence', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists terminal transfer history atomically and reloads newest-first with canResume cleared', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2p-xfer-hist-'))
    tempDirs.push(dir)

    const storeA = createTransferHistoryStore(dir)
    const older = makeTransfer({
      id: 'tx-older',
      fileName: 'older.bin',
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_005_000,
      state: 'completed'
    })
    const newer = makeTransfer({
      id: 'tx-newer',
      fileName: 'newer.zip',
      startedAt: 1_700_000_100_000,
      updatedAt: 1_700_000_120_000,
      state: 'failed',
      canResume: true,
      message: 'Stopped by user'
    })

    storeA.save([older, newer])
    await storeA.flush()

    const raw = JSON.parse(await readFile(join(dir, TRANSFER_HISTORY_FILE), 'utf8')) as {
      version: number
      entries: MultiGroupTransfer[]
    }
    assert.equal(raw.version, 1)
    assert.equal(raw.entries.length, 2)

    const storeB = createTransferHistoryStore(dir)
    const loaded = await storeB.load()
    assert.equal(loaded.length, 2)
    assert.equal(loaded[0].id, 'tx-newer')
    assert.equal(loaded[0].canResume, false)
    assert.equal(loaded[0].startedAt, 1_700_000_100_000)
    assert.equal(loaded[0].updatedAt, 1_700_000_120_000)
    assert.equal(loaded[1].id, 'tx-older')
    assert.equal(loaded[1].state, 'completed')
  })

  it('bounds persisted transfer history to MAX_TRANSFER_HISTORY_ENTRIES', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2p-xfer-cap-'))
    tempDirs.push(dir)

    const store = createTransferHistoryStore(dir)
    const baseTs = 1_700_000_000_000
    const many = Array.from({ length: MAX_TRANSFER_HISTORY_ENTRIES + 35 }, (_, idx) =>
      makeTransfer({
        id: `tx-${idx}`,
        startedAt: baseTs + idx * 1000,
        updatedAt: baseTs + idx * 1000 + 500
      })
    )

    store.save(many)
    await store.flush()

    const reloaded = await createTransferHistoryStore(dir).load()
    assert.equal(reloaded.length, MAX_TRANSFER_HISTORY_ENTRIES)
  })

  it('recovers gracefully from missing, corrupt, or partially malformed history files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2p-xfer-corrupt-'))
    tempDirs.push(dir)

    const store = createTransferHistoryStore(dir)
    assert.deepEqual(await store.load(), [])

    await writeFile(join(dir, TRANSFER_HISTORY_FILE), '{not valid json', 'utf8')
    assert.deepEqual(await store.load(), [])

    const validEntry = makeTransfer({ id: 'tx-valid', state: 'cancelled', message: 'Transfer cancelled.' })
    await writeFile(
      join(dir, TRANSFER_HISTORY_FILE),
      JSON.stringify({
        version: 1,
        entries: [
          validEntry,
          { id: 'tx-active', state: 'transferring' },
          { id: '', groupKey: 'bad' },
          null
        ]
      }),
      'utf8'
    )
    const loaded = await store.load()
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0].id, 'tx-valid')
    assert.equal(loaded[0].state, 'cancelled')
  })

  it('hydrates persisted transfer history into PeerEngine state on startup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2p-xfer-engine-'))
    tempDirs.push(dir)

    const store = createTransferHistoryStore(dir)
    const persisted = makeTransfer({
      id: 'tx-persisted-1',
      fileName: 'quarterly-summary.pdf',
      direction: 'upload',
      state: 'completed',
      startedAt: 1_750_000_000_000,
      updatedAt: 1_750_000_004_000
    })
    store.save([persisted])
    await store.flush()

    const engine = await createPeerEngine({ dataDirectory: dir })
    try {
      const state = engine.getState()
      const found = state.transfers.find((t) => t.id === 'tx-persisted-1')
      assert.ok(found, 'Expected persisted transfer entry to be present on engine boot')
      assert.equal(found.fileName, 'quarterly-summary.pdf')
      assert.equal(found.direction, 'upload')
      assert.equal(found.state, 'completed')
      assert.equal(found.startedAt, 1_750_000_000_000)
      assert.equal(found.updatedAt, 1_750_000_004_000)
      assert.equal(found.canResume, false)
    } finally {
      await engine.dispose()
    }
  })
})
