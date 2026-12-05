import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { createSignalingServer } from '../services/signaling/server.ts'
import { createPeerEngine, type PeerEngine } from '../src/main/p2p/engine.ts'
import { makeGroupKey, type MultiGroupP2pState } from '../src/shared/p2p.ts'

function waitForEngineState(
  engine: PeerEngine,
  predicate: (state: MultiGroupP2pState) => boolean,
  timeoutMs = 25000,
  rejectPredicate?: (state: MultiGroupP2pState) => string | null,
  label?: string
): Promise<MultiGroupP2pState> {
  const { promise, resolve, reject } = Promise.withResolvers<MultiGroupP2pState>()
  let done = false

  const timer = setTimeout(() => {
    if (!done) {
      done = true
      unsub()
      reject(new Error(`Timeout (${timeoutMs}ms) waiting for: ${label || 'state condition'}`))
    }
  }, timeoutMs)

  const check = (s: MultiGroupP2pState) => {
    if (typeof rejectPredicate === 'function') {
      const err = rejectPredicate(s)
      if (err) {
        done = true
        clearTimeout(timer)
        unsub()
        reject(new Error(err))
        return
      }
    }
    if (predicate(s)) {
      done = true
      clearTimeout(timer)
      unsub()
      resolve(s)
    }
  }

  const unsub = engine.subscribe(check)
  check(engine.getState())
  return promise
}

describe('Simultaneous Multi-Group P2P Mesh', () => {
  it('executes concurrent independent catalogs, searches, and transfers across multiple groups over pooled connection', async () => {
    const groupAlphaId = `group-alpha-${randomUUID().slice(0, 8)}`
    const groupBetaId = `group-beta-${randomUUID().slice(0, 8)}`
    const tokenAlpha = Buffer.alloc(32, 101).toString('base64url')
    const tokenBeta = Buffer.alloc(32, 102).toString('base64url')

    const server = await createSignalingServer({
      host: '127.0.0.1',
      port: 0,
      groups: [
        { groupId: groupAlphaId, token: tokenAlpha, name: 'Group Alpha' },
        { groupId: groupBetaId, token: tokenBeta, name: 'Group Beta' }
      ]
    })

    const signalUrl = `ws://127.0.0.1:${server.address.port}/signal`
    const alphaKey = makeGroupKey(signalUrl, groupAlphaId)
    const betaKey = makeGroupKey(signalUrl, groupBetaId)

    const tempDirs: string[] = []
    const allEngines: PeerEngine[] = []

    async function createTestEngine(name: string, isSupernode: boolean): Promise<PeerEngine> {
      const dir = await mkdtemp(join(tmpdir(), `p2p-multi-${name}-`))
      tempDirs.push(dir)
      const engine = await createPeerEngine({ dataDirectory: dir })
      allEngines.push(engine)

      // Join Alpha
      const resAlpha = await engine.joinGroup({
        invitation: { version: 2, signalingUrl: signalUrl, groupId: groupAlphaId, token: tokenAlpha },
        displayName: `${name}-Peer`,
        supernodeEligible: isSupernode,
        relayOnly: false,
        rememberInvitation: false
      })
      assert.ok(resAlpha.ok, `Join alpha failed: ${!resAlpha.ok ? (resAlpha as any).message : ''}`)

      // Join Beta
      const resBeta = await engine.joinGroup({
        invitation: { version: 2, signalingUrl: signalUrl, groupId: groupBetaId, token: tokenBeta },
        displayName: `${name}-Peer`,
        supernodeEligible: isSupernode,
        relayOnly: false,
        rememberInvitation: false
      })
      assert.ok(resBeta.ok, `Join beta failed: ${!resBeta.ok ? (resBeta as any).message : ''}`)

      return engine
    }

    let sn: PeerEngine | null = null
    let uploader: PeerEngine | null = null
    let downloader: PeerEngine | null = null

    try {
      sn = await createTestEngine('SN', true)
      uploader = await createTestEngine('Uploader', false)
      downloader = await createTestEngine('Downloader', false)

      // Wait for all peers to join and establish mesh links across both groups
      const snPeerId = sn.getState().identity.peerId
      const waitForMesh = (eng: PeerEngine, name: string) =>
        waitForEngineState(
          eng,
          (s) => {
            const alphaGroup = s.groups.find((g) => g.groupKey === alphaKey)
            const betaGroup = s.groups.find((g) => g.groupKey === betaKey)
            if (!alphaGroup || !betaGroup) return false
            if (alphaGroup.network.status !== 'connected' || betaGroup.network.status !== 'connected') return false
            if (alphaGroup.network.members.length !== 3 || betaGroup.network.members.length !== 3) return false
            if (s.identity.peerId !== snPeerId) {
              const alphaHasLink = alphaGroup.network.links.some((l) => l.peerId === snPeerId && l.state === 'open')
              const betaHasLink = betaGroup.network.links.some((l) => l.peerId === snPeerId && l.state === 'open')
              return alphaHasLink && betaHasLink
            } else {
              return alphaGroup.network.links.filter((l) => l.state === 'open').length >= 2
            }
          },
          25000,
          undefined,
          `${name}-mesh-ready`
        )
      await Promise.all([
        waitForMesh(sn, 'sn'),
        waitForMesh(uploader, 'uploader'),
        waitForMesh(downloader, 'downloader')
      ])

      // Prepare files on uploader
      const upDir = await mkdtemp(join(tmpdir(), 'up-multi-files-'))
      tempDirs.push(upDir)

      const payloadAlpha = Buffer.alloc(64 * 1024, 65) // 64 KiB of 'A'
      const alphaPath = join(upDir, 'alpha-data.bin')
      await writeFile(alphaPath, payloadAlpha)

      const payloadBeta = Buffer.alloc(96 * 1024, 66) // 96 KiB of 'B'
      const betaPath = join(upDir, 'beta-data.bin')
      await writeFile(betaPath, payloadBeta)

      const payloadBoth = Buffer.alloc(32 * 1024, 67) // 32 KiB of 'C'
      const bothPath = join(upDir, 'shared-both.bin')
      await writeFile(bothPath, payloadBoth)

      // Add files with explicit scoped group grants
      await uploader.addFiles(alphaKey, [alphaPath])
      await uploader.addFiles(betaKey, [betaPath])
      await uploader.addFiles(alphaKey, [bothPath])
      // Grant betaKey to bothPath as well
      const uploaderFiles = uploader.getState().library.files
      const bothEntry = uploaderFiles.find((f) => f.name === 'shared-both.bin')!
      assert.ok(bothEntry)
      await uploader.setFileGroups(bothEntry.fileId, [alphaKey, betaKey])

      // Wait for uploader library catalog acknowledged on both groups
      await waitForEngineState(
        uploader,
        (s) => {
          const alphaGroup = s.groups.find((g) => g.groupKey === alphaKey)
          const betaGroup = s.groups.find((g) => g.groupKey === betaKey)
          return (
            Boolean(alphaGroup && alphaGroup.catalog.acknowledgedGeneration !== null && alphaGroup.catalog.acknowledgedGeneration >= 1) &&
            Boolean(betaGroup && betaGroup.catalog.acknowledgedGeneration !== null && betaGroup.catalog.acknowledgedGeneration >= 1) &&
            s.library.files.length === 3 &&
            s.library.files.every((f) => f.status === 'shared')
          )
        },
        25000,
        undefined,
        'uploader-catalogs-acknowledged'
      )

      // Search in Group Alpha for "data"
      const alphaSearchDone = waitForEngineState(
        downloader,
        (s) => {
          const g = s.groups.find((gr) => gr.groupKey === alphaKey)
          return Boolean(g && g.search.status === 'complete' && g.search.results.length > 0)
        },
        25000,
        undefined,
        'alpha-search-done'
      )
      await downloader.search(alphaKey, 'data')
      await alphaSearchDone

      const downloaderAlphaGroup = downloader.getState().groups.find((g) => g.groupKey === alphaKey)!
      const alphaResults = downloaderAlphaGroup.search.results
      // Group Alpha must contain alpha-data.bin but strictly exclude beta-data.bin
      assert.ok(alphaResults.some((r) => r.file.name === 'alpha-data.bin'))
      assert.ok(!alphaResults.some((r) => r.file.name === 'beta-data.bin'))

      // Search in Group Beta for "data"
      const betaSearchDone = waitForEngineState(
        downloader,
        (s) => {
          const g = s.groups.find((gr) => gr.groupKey === betaKey)
          return Boolean(g && g.search.status === 'complete' && g.search.results.length > 0)
        },
        25000,
        undefined,
        'beta-search-done'
      )
      await downloader.search(betaKey, 'data')
      await betaSearchDone

      const downloaderBetaGroup = downloader.getState().groups.find((g) => g.groupKey === betaKey)!
      const betaResults = downloaderBetaGroup.search.results
      // Group Beta must contain beta-data.bin but strictly exclude alpha-data.bin
      assert.ok(betaResults.some((r) => r.file.name === 'beta-data.bin'))
      assert.ok(!betaResults.some((r) => r.file.name === 'alpha-data.bin'))

      // Concurrent downloads: downloader downloads alpha-data.bin in Alpha and beta-data.bin in Beta simultaneously
      const alphaResultEntry = alphaResults.find((r) => r.file.name === 'alpha-data.bin')!
      const betaResultEntry = betaResults.find((r) => r.file.name === 'beta-data.bin')!

      const dlDir = await mkdtemp(join(tmpdir(), 'dl-multi-files-'))
      tempDirs.push(dlDir)
      const dlAlphaPath = join(dlDir, 'received-alpha.bin')
      const dlBetaPath = join(dlDir, 'received-beta.bin')

      const transfersDone = waitForEngineState(
        downloader,
        (s) => {
          const tAlpha = s.transfers.find((t) => t.fileName === 'received-alpha.bin' || t.fileName === 'alpha-data.bin')
          const tBeta = s.transfers.find((t) => t.fileName === 'received-beta.bin' || t.fileName === 'beta-data.bin')
          return Boolean(tAlpha?.state === 'completed' && tBeta?.state === 'completed')
        },
        60000,
        (s) => {
          const failed = s.transfers.find((t) => t.state === 'failed')
          return failed ? `Transfer failed: ${failed.message} for ${failed.fileName} (state: ${JSON.stringify(s.transfers)})` : null
        },
        'concurrent-transfers-completed'
      )

      await Promise.all([
        downloader.download(alphaKey, alphaResultEntry.resultId, dlAlphaPath),
        downloader.download(betaKey, betaResultEntry.resultId, dlBetaPath)
      ])

      await transfersDone

      // Verify received files on disk
      const bytesAlpha = await readFile(dlAlphaPath)
      const bytesBeta = await readFile(dlBetaPath)
      assert.equal(bytesAlpha.length, payloadAlpha.length)
      assert.equal(createHash('sha256').update(bytesAlpha).digest('hex'), alphaResultEntry.file.sha256)

      assert.equal(bytesBeta.length, payloadBeta.length)
      assert.equal(createHash('sha256').update(bytesBeta).digest('hex'), betaResultEntry.file.sha256)

      // Verify terminal history retains groupKey and groupId on both downloader and uploader
      const downloaderHistory = downloader.getState().transfers
      const compAlpha = downloaderHistory.find((t) => (t.fileName === 'alpha-data.bin' || t.fileName === 'received-alpha.bin') && t.state === 'completed')
      const compBeta = downloaderHistory.find((t) => (t.fileName === 'beta-data.bin' || t.fileName === 'received-beta.bin') && t.state === 'completed')
      assert.ok(compAlpha, 'Completed alpha transfer must exist in downloader history')
      assert.ok(compBeta, 'Completed beta transfer must exist in downloader history')
      assert.equal(compAlpha.groupKey, alphaKey)
      assert.equal(compAlpha.groupId, groupAlphaId)
      assert.equal(compBeta.groupKey, betaKey)
      assert.equal(compBeta.groupId, groupBetaId)

      // Wait for uploader to record both transfers as completed upon receiving verified control frames
      await waitForEngineState(
        uploader,
        (s) => {
          const upA = s.transfers.find((t) => (t.fileName === 'alpha-data.bin' || t.fileName === 'received-alpha.bin') && t.state === 'completed')
          const upB = s.transfers.find((t) => (t.fileName === 'beta-data.bin' || t.fileName === 'received-beta.bin') && t.state === 'completed')
          return Boolean(upA && upB)
        },
        15000,
        undefined,
        'uploader-transfers-completed'
      )

      const uploaderHistory = uploader.getState().transfers
      const upAlpha = uploaderHistory.find((t) => (t.fileName === 'alpha-data.bin' || t.fileName === 'received-alpha.bin') && t.state === 'completed')
      const upBeta = uploaderHistory.find((t) => (t.fileName === 'beta-data.bin' || t.fileName === 'received-beta.bin') && t.state === 'completed')
      assert.ok(upAlpha, 'Completed alpha transfer must exist in uploader history')
      assert.ok(upBeta, 'Completed beta transfer must exist in uploader history')
      assert.equal(upAlpha.groupKey, alphaKey)
      assert.equal(upAlpha.groupId, groupAlphaId)
      assert.equal(upBeta.groupKey, betaKey)
      assert.equal(upBeta.groupId, groupBetaId)
    } finally {
      for (const e of allEngines) {
        await e.dispose()
      }
      await server.close()
      for (const d of tempDirs) {
        await rm(d, { recursive: true, force: true }).catch(() => {})
      }
    }
  })

  it('supports Group Owner workflow: createGroup, short-code join, invite rotation with credential persistence, auto-reseed on server restart, and member removal', async () => {
    const staticToken43 = Buffer.alloc(32, 55).toString('base64url')
    let server = await createSignalingServer({
      host: '127.0.0.1',
      port: 0,
      groups: [
        { groupId: 'static-preseeded', token: staticToken43, name: 'Preseeded 43-char Group' }
      ]
    })

    const serverPort = server.address.port
    const signalUrl = `ws://127.0.0.1:${serverPort}/signal`
    const tempDirs: string[] = []

    let engineA: PeerEngine | null = null
    let engineB: PeerEngine | null = null
    let engineC: PeerEngine | null = null

    try {
      const dirA = await mkdtemp(join(tmpdir(), 'owner-a-'))
      const dirB = await mkdtemp(join(tmpdir(), 'member-b-'))
      const dirC = await mkdtemp(join(tmpdir(), 'member-c-'))
      tempDirs.push(dirA, dirB, dirC)

      engineA = await createPeerEngine({ dataDirectory: dirA, defaultSignalingUrl: signalUrl })
      engineB = await createPeerEngine({ dataDirectory: dirB, defaultSignalingUrl: signalUrl })
      engineC = await createPeerEngine({ dataDirectory: dirC, defaultSignalingUrl: signalUrl })

      // 1. Peer A creates group 'owners-club', becomes Group Owner, receives 22-char invite code
      const createRes = await engineA.createGroup({
        groupId: 'owners-club',
        displayName: 'OwnerAlice',
        supernodeEligible: true,
        rememberInvitation: true
      })
      assert.equal(createRes.ok, true)

      const stateA = engineA.getState()
      assert.equal(stateA.groups.length, 1)
      const groupA = stateA.groups[0]
      assert.equal(groupA.groupId, 'owners-club')
      assert.equal(groupA.isOwner, true)
      assert.equal(groupA.network.isOwner, true)
      assert.ok(groupA.inviteCode)
      assert.equal(groupA.inviteCode.length, 22)
      const initialInviteCode = groupA.inviteCode
      const groupKeyA = groupA.groupKey

      // 2. Peer B joins using only short inviteCode
      const joinBRes = await engineB.joinGroup({
        inviteCode: initialInviteCode,
        signalingUrl: signalUrl,
        displayName: 'MemberBob',
        supernodeEligible: false,
        rememberInvitation: true
      })
      assert.equal(joinBRes.ok, true)

      await Promise.all([
        waitForEngineState(engineA, (s) => (s.groups[0]?.network.members.length || 0) === 2),
        waitForEngineState(engineB, (s) => (s.groups[0]?.network.members.length || 0) === 2)
      ])

      const stateB = engineB.getState()
      assert.equal(stateB.groups[0]?.groupId, 'owners-club')
      assert.equal(stateB.groups[0]?.isOwner, false)
      assert.equal(stateB.groups[0]?.network.isOwner, false)
      assert.equal(stateB.groups[0]?.inviteCode, initialInviteCode)
      const groupKeyB = stateB.groups[0]?.groupKey!
      const peerBId = stateB.identity.peerId

      // 3. Owner rotates invite code
      const rotateRes = await engineA.rotateGroupInvite(groupKeyA)
      assert.equal(rotateRes.ok, true)

      const updatedCodeA = engineA.getState().groups[0]?.inviteCode!
      assert.notEqual(updatedCodeA, initialInviteCode)
      assert.equal(updatedCodeA.length, 22)

      // Peer B automatically receives updated invite code
      await waitForEngineState(engineB, (s) => s.groups[0]?.inviteCode === updatedCodeA)

      // Outsider Peer C attempts to join with old invite code -> fails with AUTH_FAILED
      const failJoinC = await engineC.joinGroup({
        inviteCode: initialInviteCode,
        signalingUrl: signalUrl,
        displayName: 'OutsiderC',
        supernodeEligible: false,
        rememberInvitation: true
      })
      assert.equal(failJoinC.ok, false)
      assert.equal(failJoinC.code, 'AUTH_FAILED')

      // Peer C joins with new invite code -> succeeds
      const successJoinC = await engineC.joinGroup({
        inviteCode: updatedCodeA,
        signalingUrl: signalUrl,
        displayName: 'MemberC',
        supernodeEligible: false,
        rememberInvitation: true
      })
      assert.equal(successJoinC.ok, true)

      await Promise.all([
        waitForEngineState(engineA, (s) => (s.groups[0]?.network.members.length || 0) === 3),
        waitForEngineState(engineB, (s) => (s.groups[0]?.network.members.length || 0) === 3),
        waitForEngineState(engineC, (s) => (s.groups[0]?.network.members.length || 0) === 3)
      ])

      // 4. Restart signaling server with groups: [] (empty in-memory state)
      const preRestartEpochA = engineA.getState().groups[0]?.network.epoch
      await server.close()

      server = await createSignalingServer({
        host: '127.0.0.1',
        port: serverPort,
        groups: []
      })

      // Owner reconnects/resumes and auto-reseeds group in server memory
      const resumeA = await engineA.resumeGroup(groupKeyA)
      assert.equal(resumeA.ok, true)

      // Member B reconnects and joins the auto-reseeded group
      const resumeB = await engineB.resumeGroup(groupKeyB)
      assert.equal(resumeB.ok, true)

      await Promise.all([
        waitForEngineState(engineA, (s) => (s.groups[0]?.network.members.length || 0) >= 2 && s.groups[0]?.network.epoch !== preRestartEpochA),
        waitForEngineState(engineB, (s) => (s.groups[0]?.network.members.length || 0) >= 2 && s.groups[0]?.network.epoch !== preRestartEpochA)
      ])
      // 5. Group Owner removes Member B
      const removeRes = await engineA.removeGroupMember(groupKeyA, peerBId)
      assert.equal(removeRes.ok, true)

      // Peer B receives group-kicked and transitions to disconnected with reason
      await waitForEngineState(engineB, (s) => s.groups[0]?.network.status === 'disconnected')
      assert.equal(engineB.getState().groups[0]?.network.message, 'Removed by group owner')

      // Peer A observes roster drops
      await waitForEngineState(engineA, (s) => !s.groups[0]?.network.members.some((m) => m.peerId === peerBId))
    } finally {
      if (engineA) await engineA.dispose()
      if (engineB) await engineB.dispose()
      if (engineC) await engineC.dispose()
      await server.close()
      for (const d of tempDirs) {
        await rm(d, { recursive: true, force: true }).catch(() => {})
      }
    }
  })

  it('allows owner to permanently delete a dynamic group, kicks members, cleans local state, and frees groupId immediately', async () => {
    const server = await createSignalingServer({
      host: '127.0.0.1',
      port: 0,
      groups: [],
      emptyGroupTtlMs: 60000
    })

    const signalUrl = `ws://127.0.0.1:${server.address.port}/signal`
    const tempDirs: string[] = []
    let engineA: PeerEngine | null = null
    let engineB: PeerEngine | null = null

    try {
      const dirA = await mkdtemp(join(tmpdir(), 'del-owner-'))
      const dirB = await mkdtemp(join(tmpdir(), 'del-member-'))
      tempDirs.push(dirA, dirB)

      engineA = await createPeerEngine({ dataDirectory: dirA, defaultSignalingUrl: signalUrl })
      engineB = await createPeerEngine({ dataDirectory: dirB, defaultSignalingUrl: signalUrl })

      const createRes = await engineA.createGroup({
        groupId: 'ephemeral-room',
        displayName: 'OwnerA',
        supernodeEligible: true,
        rememberInvitation: true
      })
      assert.equal(createRes.ok, true)

      const groupA = engineA.getState().groups[0]
      assert.ok(groupA?.inviteCode)

      const joinRes = await engineB.joinGroup({
        inviteCode: groupA.inviteCode,
        signalingUrl: signalUrl,
        displayName: 'MemberB',
        supernodeEligible: false,
        rememberInvitation: true
      })
      assert.equal(joinRes.ok, true)

      await Promise.all([
        waitForEngineState(engineA, (s) => (s.groups[0]?.network.members.length || 0) === 2),
        waitForEngineState(engineB, (s) => (s.groups[0]?.network.members.length || 0) === 2)
      ])

      const groupKeyB = engineB.getState().groups[0].groupKey

      // Non-owner cannot delete the group
      const forbiddenRes = await engineB.deleteGroup(groupKeyB)
      assert.equal(forbiddenRes.ok, false)
      assert.equal(forbiddenRes.code, 'FORBIDDEN')

      // Owner deletes the group permanently
      const deleteRes = await engineA.deleteGroup(groupA.groupKey)
      assert.equal(deleteRes.ok, true)

      // Owner local state is cleaned up (forgotten)
      assert.equal(engineA.getState().groups.length, 0)

      // Member receives group-kicked with reason and autoJoin disabled
      await waitForEngineState(engineB, (s) => s.groups[0]?.network.status === 'disconnected')
      assert.equal(engineB.getState().groups[0]?.network.message, 'Group deleted by owner')
      assert.equal(engineB.getState().groups[0]?.autoJoin, false)

      // Owner can immediately recreate a group with the exact same groupId
      const recreateRes = await engineA.createGroup({
        groupId: 'ephemeral-room',
        displayName: 'OwnerA',
        supernodeEligible: true,
        rememberInvitation: true
      })
      assert.equal(recreateRes.ok, true)
      assert.equal(engineA.getState().groups.length, 1)
      assert.equal(engineA.getState().groups[0].groupId, 'ephemeral-room')
      assert.notEqual(engineA.getState().groups[0].inviteCode, groupA.inviteCode)
    } finally {
      if (engineA) await engineA.dispose()
      if (engineB) await engineB.dispose()
      await server.close()
      for (const d of tempDirs) {
        await rm(d, { recursive: true, force: true }).catch(() => {})
      }
    }
  })

  it('allows non-owner peers to rejoin, elect supernode, auto-browse, and transfer files after server restart (SQLite DB) and enforces Remove & Rotate', async () => {
    const tempDirs: string[] = []
    const dbDir = await mkdtemp(join(tmpdir(), 'p2p-persistent-e2e-'))
    tempDirs.push(dbDir)
    const sqlitePath = join(dbDir, 'signaling.sqlite')

    let server = await createSignalingServer({
      host: '127.0.0.1',
      port: 0,
      groups: [],
      sqlitePath,
      emptyGroupTtlMs: 100
    })

    const serverPort = server.address.port
    const signalUrl = `ws://127.0.0.1:${serverPort}/signal`
    let owner: PeerEngine | null = null
    let peerB: PeerEngine | null = null
    let peerC: PeerEngine | null = null

    try {
      const dirOwner = await mkdtemp(join(tmpdir(), 'db-owner-'))
      const dirB = await mkdtemp(join(tmpdir(), 'db-peer-b-'))
      const dirC = await mkdtemp(join(tmpdir(), 'db-peer-c-'))
      const shareDir = await mkdtemp(join(tmpdir(), 'db-share-'))
      const dlDir = await mkdtemp(join(tmpdir(), 'db-dl-'))
      tempDirs.push(dirOwner, dirB, dirC, shareDir, dlDir)

      const ownerKeychainMap = new Map<string, string>()
      const ownerKeychain = {
        isEncryptionAvailable: () => true,
        getCredential: async (k: string) => ownerKeychainMap.get(k) ?? null,
        setCredential: async (k: string, v: string) => {
          ownerKeychainMap.set(k, v)
          return 'stored' as const
        },
        deleteCredential: async (k: string) => {
          ownerKeychainMap.delete(k)
        },
        clear: async () => {
          ownerKeychainMap.clear()
        }
      }

      owner = await createPeerEngine({
        dataDirectory: dirOwner,
        defaultSignalingUrl: signalUrl,
        credentialStore: ownerKeychain
      })
      const created = await owner.createGroup({
        groupId: 'persistent-lab',
        displayName: 'OwnerAlice',
        supernodeEligible: true,
        rememberInvitation: true
      })
      assert.equal(created.ok, true)
      const inviteCode = owner.getState().groups[0]?.inviteCode!
      assert.ok(inviteCode)

      // Owner goes completely offline AND Signaling Server restarts from scratch
      await owner.dispose()
      owner = null
      await server.close()

      server = await createSignalingServer({
        host: '127.0.0.1',
        port: serverPort,
        groups: [],
        sqlitePath,
        emptyGroupTtlMs: 100
      })

      // Non-owner Peers B (supernode-eligible) and C join while Owner is offline
      peerB = await createPeerEngine({ dataDirectory: dirB, defaultSignalingUrl: signalUrl })
      peerC = await createPeerEngine({ dataDirectory: dirC, defaultSignalingUrl: signalUrl })

      const joinB = await peerB.joinGroup({
        inviteCode,
        signalingUrl: signalUrl,
        displayName: 'MemberBob',
        supernodeEligible: true,
        rememberInvitation: true
      })
      const joinC = await peerC.joinGroup({
        inviteCode,
        signalingUrl: signalUrl,
        displayName: 'MemberCharlie',
        supernodeEligible: false,
        rememberInvitation: true
      })
      assert.equal(joinB.ok, true)
      assert.equal(joinC.ok, true)

      const groupKey = makeGroupKey(signalUrl, 'persistent-lab')
      await Promise.all([
        waitForEngineState(
          peerB,
          (s) => s.groups[0]?.network.members.length === 2 && s.groups[0]?.network.role === 'supernode',
          20000,
          undefined,
          'peerB-supernode'
        ),
        waitForEngineState(
          peerC,
          (s) =>
            s.groups[0]?.network.members.length === 2 &&
            Boolean(s.groups[0]?.network.primaryPeerId) &&
            s.groups[0]?.network.links.some((l) => l.peerId === s.groups[0]?.network.primaryPeerId && l.state === 'open'),
          20000,
          undefined,
          'peerC-connected-to-supernode'
        )
      ])

      // Peer B shares a file; Peer C discovers it via browse-all ('') and downloads it without Owner ever coming online
      const samplePayload = Buffer.from('Persistent DB enables owner-independent peer collaboration!', 'utf-8')
      const sharedPath = join(shareDir, 'lab-notes.txt')
      await writeFile(sharedPath, samplePayload)
      await peerB.addFiles(groupKey, [sharedPath])
      await waitForEngineState(
        peerB,
        (s) => s.library.files.some((f) => f.name === 'lab-notes.txt' && f.status === 'shared'),
        15000,
        undefined,
        'peerB-file-shared'
      )

      const browseDone = waitForEngineState(
        peerC,
        (s) =>
          s.groups[0]?.search.status === 'complete' &&
          s.groups[0]?.search.results.some((r) => r.file.name === 'lab-notes.txt'),
        20000,
        undefined,
        'peerC-browse-all'
      )
      const browseRes = await peerC.search(groupKey, '')
      assert.equal(browseRes.ok, true)
      await browseDone

      const found = peerC.getState().groups[0]?.search.results.find((r) => r.file.name === 'lab-notes.txt')!
      assert.ok(found)
      const outPath = join(dlDir, 'lab-notes.txt')
      const dlDone = waitForEngineState(
        peerC,
        (s) => s.transfers.some((t) => t.fileName === 'lab-notes.txt' && t.state === 'completed'),
        25000,
        undefined,
        'peerC-download-completed'
      )
      const dlRes = await peerC.download(groupKey, found.resultId, outPath)
      assert.equal(dlRes.ok, true)
      await dlDone
      assert.deepEqual(await readFile(outPath), samplePayload)

      // Owner comes back online (with persisted OS Keychain credentials) and executes atomic Remove & Rotate on Peer C
      owner = await createPeerEngine({
        dataDirectory: dirOwner,
        defaultSignalingUrl: signalUrl,
        credentialStore: ownerKeychain
      })
      await waitForEngineState(
        owner,
        (s) => s.groups[0]?.network.status === 'connected' && s.groups[0]?.network.members.length === 3,
        20000,
        undefined,
        'owner-rejoined-3-members'
      )

      const peerCId = peerC.getState().identity.peerId
      const rrRes = await owner.removeGroupMember(groupKey, peerCId, true)
      assert.equal(rrRes.ok, true)

      const rotatedCode = owner.getState().groups[0]?.inviteCode!
      assert.notEqual(rotatedCode, inviteCode)

      await waitForEngineState(peerB, (s) => s.groups[0]?.inviteCode === rotatedCode, 15000, undefined, 'peerB-got-rotated-code')
      await waitForEngineState(peerC, (s) => s.groups[0]?.network.status === 'disconnected', 15000, undefined, 'peerC-kicked')

      // Kicked Peer C trying to resume with old saved invite code must fail with AUTH_FAILED
      const rejoinBlocked = await peerC.resumeGroup(groupKey)
      assert.equal(rejoinBlocked.ok, false)
      assert.equal(rejoinBlocked.code, 'AUTH_FAILED')
    } finally {
      if (owner) await owner.dispose()
      if (peerB) await peerB.dispose()
      if (peerC) await peerC.dispose()
      await server.close()
      for (const d of tempDirs) {
        await rm(d, { recursive: true, force: true }).catch(() => {})
      }
    }
  })
})
