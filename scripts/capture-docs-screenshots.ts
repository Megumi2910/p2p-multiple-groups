import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import electron from 'electron'
import WebSocket from 'ws'
import { createMultiGroupPeerStore } from '../src/main/p2p/peer-store.ts'
import { createSignalingServer } from '../services/signaling/server.ts'
import { createPeerEngine, type PeerEngine } from '../src/main/p2p/engine.ts'
import { makeGroupKey, type MultiGroupP2pState } from '../src/shared/p2p.ts'

const electronPath = (electron as unknown as string) || 'electron'

async function getFreePort(): Promise<number> {
  const srv = createServer()
  const { promise, resolve, reject } = Promise.withResolvers<number>()
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address()
    if (addr && typeof addr === 'object') {
      srv.close(() => resolve(addr.port))
    } else {
      srv.close(() => reject(new Error('Failed to obtain free port')))
    }
  })
  srv.on('error', reject)
  return promise
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

interface CdpClient {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
  evaluate<T = unknown>(expression: string): Promise<T>
  close(): Promise<void>
}

async function connectToCdp(webSocketDebuggerUrl: string): Promise<CdpClient> {
  const ws = new WebSocket(webSocketDebuggerUrl)
  const { promise: openPromise, resolve: resolveOpen } = Promise.withResolvers<void>()
  ws.on('open', () => resolveOpen())
  await openPromise

  let idCounter = 1
  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>()

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString())
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const p = pending.get(msg.id)!
        pending.delete(msg.id)
        if (msg.error) {
          p.reject(new Error(msg.error.message || 'CDP Error'))
        } else {
          p.resolve(msg.result)
        }
      }
    } catch {
      // ignore parse errors
    }
  })

  const send = (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const id = idCounter++
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
    return promise
  }

  const evaluate = async <T = unknown>(expression: string): Promise<T> => {
    const res = (await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    })) as { result?: { value?: T } }
    return res.result?.value as T
  }

  return {
    send,
    evaluate,
    close: async () => {
      ws.close()
    }
  }
}

async function captureView(
  cdp: CdpClient,
  navName: string,
  outPath: string,
  extraDelayMs = 400
): Promise<void> {
  console.log(`[Docs Screenshot] Navigating to ${navName}...`)
  await cdp.evaluate(`new Promise(resolve => {
    const btn = Array.from(document.querySelectorAll('.nav-link')).find(b => (b.textContent || '').includes('${navName}'));
    if (btn) {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    setTimeout(resolve, 450);
  })`)

  await delay(extraDelayMs)

  // Clear focus so heading/nav focus rings do not appear in documentation screenshots
  await cdp.evaluate(`
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  `)
  await delay(100)

  console.log(`[Docs Screenshot] Capturing ${navName} -> ${outPath}`)
  const res = (await cdp.send('Page.captureScreenshot', {
    format: 'png'
  })) as { data: string }

  const buffer = Buffer.from(res.data, 'base64')
  await writeFile(outPath, buffer)
  console.log(`[Docs Screenshot] Wrote ${outPath} (${buffer.length} bytes)`)
}

async function waitForAppState(
  cdp: CdpClient,
  predicate: (st: MultiGroupP2pState) => boolean,
  timeoutMs = 10000
): Promise<MultiGroupP2pState> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const st = await cdp.evaluate<MultiGroupP2pState>('window.p2p.p2p.getState()')
    if (st && predicate(st)) {
      return st
    }
    await delay(120)
  }
  return cdp.evaluate<MultiGroupP2pState>('window.p2p.p2p.getState()')
}

async function main(): Promise<void> {
  const assetsDir = join(process.cwd(), 'docs', 'assets')
  await mkdir(assetsDir, { recursive: true })

  const dirApp = await mkdtemp(join(tmpdir(), 'docs-app-'))
  const dirPeerBeta = await mkdtemp(join(tmpdir(), 'docs-peer-beta-'))
  const dirPeerGamma = await mkdtemp(join(tmpdir(), 'docs-peer-gamma-'))
  const tempDirs = [dirApp, dirPeerBeta, dirPeerGamma]
  const children: ChildProcess[] = []
  let peerBeta: PeerEngine | null = null
  let peerGamma: PeerEngine | null = null
  let cdp: CdpClient | null = null

  try {
    const ownerGroupId = 'engineering-team'
    const secondaryGroupId = 'research-lab'
    const secondaryToken = Buffer.alloc(32, 102).toString('base64url')

    const server = await createSignalingServer({
      host: '127.0.0.1',
      port: 0,
      groups: [{ groupId: secondaryGroupId, token: secondaryToken }]
    })
    const signalingUrl = `ws://127.0.0.1:${server.address.port}/signal`
    const ownerGroupKey = makeGroupKey(signalingUrl, ownerGroupId)
    const secondaryGroupKey = makeGroupKey(signalingUrl, secondaryGroupId)

    // Pre-seed shared files in app
    const file1Content = Buffer.alloc(48 * 1024, 65) // 48 KiB
    const file1Path = join(dirApp, 'distributed-systems-whitepaper.pdf')
    await writeFile(file1Path, file1Content)

    const file2Content = Buffer.alloc(16 * 1024, 66) // 16 KiB
    const file2Path = join(dirApp, 'p2p-webrtc-rfc-spec.md')
    await writeFile(file2Path, file2Content)

    const appStore = await createMultiGroupPeerStore(dirApp)
    await appStore.setDisplayName('P2P Core Architect')
    await appStore.addSharedFile({
      fileId: randomUUID(),
      path: file1Path,
      groupKeys: [ownerGroupKey]
    })
    await appStore.addSharedFile({
      fileId: randomUUID(),
      path: file2Path,
      groupKeys: [ownerGroupKey, secondaryGroupKey]
    })

    // Identical file shared by BOTH Beta & Gamma to demonstrate Swarm Aggregation (2 sources)
    const consensusContent = Buffer.alloc(32 * 1024, 77)
    const betaConsensusPath = join(dirPeerBeta, 'cluster-consensus-raft-paper.pdf')
    const gammaConsensusPath = join(dirPeerGamma, 'cluster-consensus-raft-paper.pdf')
    await writeFile(betaConsensusPath, consensusContent)
    await writeFile(gammaConsensusPath, consensusContent)

    // Medium file for Stopped -> Resume state in Recent History (16 MiB)
    const stoppedFileContent = Buffer.alloc(16 * 1024 * 1024, 83)
    const gammaStoppedPath = join(dirPeerGamma, 'raft-snapshot-segment.bin')
    await writeFile(gammaStoppedPath, stoppedFileContent)

    // Large file for Active Transfer mid-flight capture (64 MiB)
    const activeFileContent = Buffer.alloc(64 * 1024 * 1024, 68)
    const betaActivePath = join(dirPeerBeta, 'distributed-telemetry-dataset.bin')
    await writeFile(betaActivePath, activeFileContent)

    const betaStore = await createMultiGroupPeerStore(dirPeerBeta)
    await betaStore.setDisplayName('Peer-Node-Beta')
    await betaStore.addSharedFile({
      fileId: randomUUID(),
      path: betaConsensusPath,
      groupKeys: [ownerGroupKey]
    })
    await betaStore.addSharedFile({
      fileId: randomUUID(),
      path: betaActivePath,
      groupKeys: [ownerGroupKey]
    })

    const gammaStore = await createMultiGroupPeerStore(dirPeerGamma)
    await gammaStore.setDisplayName('Peer-Node-Gamma')
    await gammaStore.addSharedFile({
      fileId: randomUUID(),
      path: gammaConsensusPath,
      groupKeys: [ownerGroupKey]
    })
    await gammaStore.addSharedFile({
      fileId: randomUUID(),
      path: gammaStoppedPath,
      groupKeys: [ownerGroupKey]
    })

    // Launch Electron with CDP
    const cdpPort = await getFreePort()
    console.log(`[Docs Screenshot] Spawning Electron with CDP on port ${cdpPort}...`)
    const child = spawn(
      electronPath,
      ['.', `--data-dir=${dirApp}`, `--remote-debugging-port=${cdpPort}`],
      {
        stdio: 'ignore',
        env: {
          ...process.env,
          ELECTRON_ENABLE_LOGGING: '1',
          P2P_CDP_DOWNLOAD_DIR: join(dirApp, 'downloads')
        }
      }
    )
    children.push(child)

    // Wait for CDP readiness
    let tabs: Array<{ webSocketDebuggerUrl?: string }> = []
    for (let i = 0; i < 40; i++) {
      await delay(250)
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json`)
        tabs = await res.json()
        if (tabs.length > 0 && tabs[0].webSocketDebuggerUrl) break
      } catch {
        // retry
      }
    }

    if (!tabs.length || !tabs[0].webSocketDebuggerUrl) {
      throw new Error('Electron CDP target not found')
    }

    cdp = await connectToCdp(tabs[0].webSocketDebuggerUrl)
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false
    })

    // 1. Electron UI creates Group 1 (becomes Group Owner) first so it's selected, then joins Group 2 (Ordinary Peer)
    console.log('[Docs Screenshot] Creating Owner group and joining Secondary group from Electron UI...')
    await cdp.evaluate(`
      window.p2p.p2p.createGroup({
        signalingUrl: '${signalingUrl}',
        groupId: '${ownerGroupId}',
        displayName: 'P2P Core Architect',
        supernodeEligible: true,
        relayOnly: false,
        autoJoin: true
      })
    `)
    await waitForAppState(
      cdp,
      (st) => {
        const g1 = st.groups.find((g) => g.groupKey === ownerGroupKey)
        return Boolean(g1?.network.status === 'connected' && g1.inviteCode)
      },
      10000
    )
    await cdp.evaluate(`
      window.p2p.p2p.joinGroup({
        invitation: { version: 2, signalingUrl: '${signalingUrl}', groupId: '${secondaryGroupId}', token: '${secondaryToken}' },
        displayName: 'P2P Core Architect',
        supernodeEligible: false,
        relayOnly: false,
        rememberInvitation: true,
        autoJoin: true
      })
    `)

    const afterOwnerCreate = await waitForAppState(
      cdp,
      (st) => {
        const g1 = st.groups.find((g) => g.groupKey === ownerGroupKey)
        const g2 = st.groups.find((g) => g.groupKey === secondaryGroupKey)
        return Boolean(g1?.network.status === 'connected' && g1.inviteCode && g2?.network.status === 'connected')
      },
      10000
    )

    const ownerInviteCode = afterOwnerCreate.groups.find((g) => g.groupKey === ownerGroupKey)?.inviteCode
    if (!ownerInviteCode) {
      throw new Error('Failed to retrieve Owner inviteCode for engineering-team')
    }

    // 2. Start Headless Peers Beta and Gamma
    console.log('[Docs Screenshot] Starting Peer-Node-Beta and Peer-Node-Gamma...')
    peerBeta = await createPeerEngine({ dataDirectory: dirPeerBeta })
    await peerBeta.joinGroup({
      invitation: { version: 2, signalingUrl, groupId: ownerGroupId, token: ownerInviteCode },
      displayName: 'Peer-Node-Beta',
      supernodeEligible: true,
      relayOnly: false,
      rememberInvitation: false,
      autoJoin: false
    })
    await peerBeta.joinGroup({
      invitation: { version: 2, signalingUrl, groupId: secondaryGroupId, token: secondaryToken },
      displayName: 'Peer-Node-Beta',
      supernodeEligible: true,
      relayOnly: false,
      rememberInvitation: false,
      autoJoin: false
    })

    peerGamma = await createPeerEngine({ dataDirectory: dirPeerGamma })
    await peerGamma.joinGroup({
      invitation: { version: 2, signalingUrl, groupId: ownerGroupId, token: ownerInviteCode },
      displayName: 'Peer-Node-Gamma',
      supernodeEligible: false,
      relayOnly: false,
      rememberInvitation: false,
      autoJoin: false
    })

    // Wait for mesh links to open on app
    console.log('[Docs Screenshot] Awaiting multi-peer mesh links...')
    await waitForAppState(
      cdp,
      (st) => {
        const g1 = st.groups.find((g) => g.groupKey === ownerGroupKey)
        return Boolean(g1 && g1.network.links.filter((l) => l.state === 'open').length >= 2)
      },
      10000
    )
    // Allow catalog sync batches to settle on Supernode
    await delay(1000)

    // 3. Peer-Node-Beta downloads whitepaper from app -> Completed transfer row
    console.log('[Docs Screenshot] Completing initial upload transfer to Peer-Node-Beta...')
    const { promise: betaSearchPromise, resolve: resolveBetaSearch } = Promise.withResolvers<void>()
    const unsubBeta = peerBeta.subscribe((st) => {
      const g = st.groups.find((gr) => gr.groupKey === ownerGroupKey)
      if (g && g.search.results.length > 0) {
        unsubBeta()
        resolveBetaSearch()
      }
    })
    await peerBeta.search(ownerGroupKey, 'whitepaper')
    await Promise.race([betaSearchPromise, delay(5000)])
    const betaResults = peerBeta.getState().groups.find((g) => g.groupKey === ownerGroupKey)?.search.results
    if (betaResults && betaResults.length > 0) {
      await peerBeta.download(ownerGroupKey, betaResults[0].resultId, join(dirPeerBeta, 'downloaded-whitepaper.pdf'))
      await waitForAppState(
        cdp,
        (st) => st.transfers.some((t) => t.fileName === 'distributed-systems-whitepaper.pdf' && t.state === 'completed'),
        8000
      )
    }

    // 4. App downloads raft-snapshot-segment.bin partially, then stops it -> Stopped row in Recent History
    console.log('[Docs Screenshot] Creating Stopped transfer in Recent History...')
    await cdp.evaluate(`window.p2p.p2p.search('${ownerGroupKey}', 'snapshot')`)
    const snapshotSearchState = await waitForAppState(
      cdp,
      (st) => Boolean(st.groups.find((g) => g.groupKey === ownerGroupKey)?.search.results.some((r) => r.file.name === 'raft-snapshot-segment.bin')),
      6000
    )
    const snapshotRes = snapshotSearchState.groups
      .find((g) => g.groupKey === ownerGroupKey)
      ?.search.results.find((r) => r.file.name === 'raft-snapshot-segment.bin')
    if (snapshotRes) {
      await cdp.evaluate(`window.p2p.p2p.download('${ownerGroupKey}', '${snapshotRes.resultId}')`)
      const activeSnap = await waitForAppState(
        cdp,
        (st) => st.transfers.some((t) => t.fileName === 'raft-snapshot-segment.bin' && t.state === 'transferring' && t.transferredBytes > 0),
        8000
      )
      const snapTransfer = activeSnap.transfers.find((t) => t.fileName === 'raft-snapshot-segment.bin')
      if (snapTransfer) {
        await cdp.evaluate(`window.p2p.p2p.stopTransfer('${snapTransfer.id}')`)
        await waitForAppState(
          cdp,
          (st) => st.transfers.some((t) => t.id === snapTransfer.id && t.state === 'failed' && Boolean(t.canResume)),
          5000
        )
      }
    }

    // 5. App searches for 'consensus' to populate Search view with 2 Swarm sources (Beta + Gamma)
    console.log('[Docs Screenshot] Searching consensus for 2-source Swarm Aggregation...')
    await cdp.evaluate(`window.p2p.p2p.search('${ownerGroupKey}', 'consensus')`)
    await waitForAppState(
      cdp,
      (st) => {
        const res = st.groups.find((g) => g.groupKey === ownerGroupKey)?.search.results || []
        return res.filter((r) => r.file.name === 'cluster-consensus-raft-paper.pdf').length >= 2
      },
      6000
    )

    // Ensure Network selects engineering-team (Owner group) before capturing Home/Network/Library/Search
    await captureView(cdp, 'Network', join(assetsDir, 'network-view.png'))
    await captureView(cdp, 'Library', join(assetsDir, 'library-view.png'))
    await captureView(cdp, 'Search', join(assetsDir, 'search-view.png'))

    // 6. Start active 64 MiB download right before capturing Transfers & Home
    console.log('[Docs Screenshot] Starting active transfer for Transfers & Home views...')
    await cdp.evaluate(`window.p2p.p2p.search('${ownerGroupKey}', 'telemetry')`)
    const telemetrySearch = await waitForAppState(
      cdp,
      (st) => Boolean(st.groups.find((g) => g.groupKey === ownerGroupKey)?.search.results.some((r) => r.file.name === 'distributed-telemetry-dataset.bin')),
      6000
    )
    const telemetryRes = telemetrySearch.groups
      .find((g) => g.groupKey === ownerGroupKey)
      ?.search.results.find((r) => r.file.name === 'distributed-telemetry-dataset.bin')
    if (telemetryRes) {
      await cdp.evaluate(`window.p2p.p2p.download('${ownerGroupKey}', '${telemetryRes.resultId}')`)
      await waitForAppState(
        cdp,
        (st) =>
          st.transfers.some(
            (t) =>
              t.fileName === 'distributed-telemetry-dataset.bin' &&
              t.state === 'transferring' &&
              t.transferredBytes > 256 * 1024
          ),
        8000
      )
    }

    await captureView(cdp, 'Transfers', join(assetsDir, 'transfers-view.png'), 250)
    await captureView(cdp, 'Home', join(assetsDir, 'home-view.png'), 200)
    await captureView(cdp, 'Appearance', join(assetsDir, 'appearance-view.png'), 250)

    // Re-run 'consensus' search in background cleanup isn't needed since Search was already captured
    console.log('[Docs Screenshot] All views captured successfully!')
    await server.close()
  } finally {
    if (cdp) {
      await cdp.close().catch(() => {})
    }
    if (peerBeta) {
      await peerBeta.dispose().catch(() => {})
    }
    if (peerGamma) {
      await peerGamma.dispose().catch(() => {})
    }
    for (const c of children) {
      try {
        c.kill()
      } catch {
        // ignore
      }
    }
    for (const d of tempDirs) {
      await rm(d, { recursive: true, force: true }).catch(() => {})
    }
  }
}

main().catch((err) => {
  console.error('[Docs Screenshot Error]:', err)
  process.exit(1)
})
