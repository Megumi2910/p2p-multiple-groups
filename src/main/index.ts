import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, session, type IpcMainInvokeEvent } from 'electron'
import { mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadRuntimeEnvFiles } from './env-config.ts'

loadRuntimeEnvFiles({
  isPackaged: app.isPackaged,
  execPath: process.execPath,
  portableExecutableDir: process.env.PORTABLE_EXECUTABLE_DIR
})
import { createThemeStore, type ThemeStore } from './theme-store.ts'
import { installMenu, setMenuWindowActive } from './menu.ts'
import { prepareProfileDirectoryWithLock, type PrepareProfileResult } from './profile-migration.ts'
import {
  IPC_CHANNELS,
  isThemePreference,
  type ShellCommand
} from '../shared/contracts.ts'
import {
  validateJoinGroupOptions,
  type ActionResult,
  type MultiGroupP2pState,
  type P2pErrorCode
} from '../shared/p2p.ts'
import { createPeerEngine, type PeerEngine } from './p2p/engine.ts'
import { sanitizeDestinationFileName } from './p2p/transfers.ts'

app.setName('p2p-multiple-groups')
if (process.platform === 'linux') {
  app.disableHardwareAcceleration()
}

let mainWindow: BrowserWindow | null = null
let themeStore: ThemeStore | null = null
let peerEngine: PeerEngine | null = null
let isIpcRegistered = false

let pendingStateSnapshot: MultiGroupP2pState | null = null
let stateThrottleTimer: NodeJS.Timeout | null = null

function dispatchStateToWindow(state: MultiGroupP2pState): void {
  pendingStateSnapshot = state
  if (!stateThrottleTimer) {
    stateThrottleTimer = setTimeout(() => {
      stateThrottleTimer = null
      if (pendingStateSnapshot && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.P2P_V2_STATE, pendingStateSnapshot)
        pendingStateSnapshot = null
      }
    }, 200)
  }
}

function mapToActionResult(error: unknown): ActionResult {
  const msg = error instanceof Error ? error.message : String(error)
  const knownCodes: P2pErrorCode[] = [
    'INVALID_INPUT',
    'AUTH_FAILED',
    'DISCONNECTED',
    'NO_SUPERNODE',
    'UNREACHABLE',
    'NOT_FOUND',
    'FILE_CHANGED',
    'DESTINATION_EXISTS',
    'IO_ERROR',
    'BUSY',
    'PROTOCOL_ERROR',
    'FORBIDDEN',
    'INVITATION_REQUIRED',
    'GROUP_EXISTS',
    'GROUP_FULL'
  ]

  for (const code of knownCodes) {
    if (msg.includes(code)) {
      return { ok: false, code, message: msg }
    }
  }

  return { ok: false, code: 'IO_ERROR', message: 'Operation could not be completed.' }
}

function normalizeProductionFileUrl(urlStr: string): string {
  if (process.platform === 'win32') {
    return urlStr.replace(/^file:\/\/\/([a-z]):\//, (_m, drive: string) => `file:///${drive.toUpperCase()}:/`)
  }
  return urlStr
}

const isDev = !app.isPackaged && Boolean(process.env.ELECTRON_RENDERER_URL)
const expectedDevOrigin = 'http://127.0.0.1:5173'
const productionHtmlPath = fileURLToPath(new URL('../renderer/index.html', import.meta.url))
const productionHtmlUrl = normalizeProductionFileUrl(pathToFileURL(productionHtmlPath).href)

function validateSender(event: IpcMainInvokeEvent): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error('Untrusted sender')
  }
  if (event.sender !== mainWindow.webContents) {
    throw new Error('Untrusted sender')
  }
  const frame = event.senderFrame
  if (!frame || frame.parent !== null) {
    throw new Error('Untrusted sender')
  }

  if (isDev) {
    try {
      const parsed = new URL(frame.url)
      if (parsed.origin !== expectedDevOrigin || parsed.pathname !== '/') {
        throw new Error('Untrusted sender')
      }
    } catch {
      throw new Error('Untrusted sender')
    }
  } else {
    if (normalizeProductionFileUrl(frame.url) !== productionHtmlUrl) {
      throw new Error('Untrusted sender')
    }
  }
}

function registerIpcHandlers(): void {
  if (isIpcRegistered) return
  isIpcRegistered = true

  ipcMain.handle(IPC_CHANNELS.THEME_GET, (event) => {
    validateSender(event)
    if (!themeStore) {
      throw new Error('Theme store uninitialized')
    }
    return themeStore.get()
  })

  ipcMain.handle(IPC_CHANNELS.THEME_SET, async (event, theme: unknown) => {
    validateSender(event)
    if (!isThemePreference(theme)) {
      throw new TypeError('Invalid theme preference')
    }
    if (!themeStore) {
      throw new Error('Theme store uninitialized')
    }
    try {
      const savedTheme = await themeStore.set(theme)
      nativeTheme.themeSource = savedTheme
      return savedTheme
    } catch (error) {
      console.error('[main] Failed to persist theme settings:', error)
      throw new Error('Unable to save appearance')
    }
  })

  ipcMain.handle(IPC_CHANNELS.CLIPBOARD_WRITE, (event, text: unknown) => {
    validateSender(event)
    if (typeof text !== 'string' || text.length > 4096) {
      throw new TypeError('Invalid clipboard text')
    }
    clipboard.writeText(text)
  })

  // Scoped v2 P2P channels
  ipcMain.handle(IPC_CHANNELS.P2P_V2_GET_STATE, async (event) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    return peerEngine.getState()
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_CREATE_GROUP, async (event, options: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    try {
      return await peerEngine.createGroup(options as any)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_JOIN_GROUP, async (event, options: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    const defaultUrl = peerEngine.getState().defaultSignalingUrl
    const check = validateJoinGroupOptions(options, defaultUrl)
    if (!check.valid) {
      return { ok: false, code: 'INVALID_INPUT', message: check.error }
    }
    try {
      return await peerEngine.joinGroup(check.value)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_RESUME_GROUP, async (event, groupKey: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof groupKey !== 'string' || !groupKey) {
      return { ok: false, code: 'INVALID_INPUT', message: 'Group key is required' }
    }
    try {
      return await peerEngine.resumeGroup(groupKey)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_LEAVE_GROUP, async (event, groupKey: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof groupKey !== 'string' || !groupKey) {
      return { ok: false, code: 'INVALID_INPUT', message: 'Group key is required' }
    }
    try {
      return await peerEngine.leaveGroup(groupKey)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_ROTATE_GROUP_INVITE, async (event, groupKey: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof groupKey !== 'string' || !groupKey) {
      return { ok: false, code: 'INVALID_INPUT', message: 'Group key is required' }
    }
    try {
      return await peerEngine.rotateGroupInvite(groupKey)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(
    IPC_CHANNELS.P2P_V2_REMOVE_GROUP_MEMBER,
    async (event, groupKey: unknown, targetPeerId: unknown, rotateInvite?: unknown) => {
      validateSender(event)
      if (!peerEngine) throw new Error('Peer engine uninitialized')
      if (
        typeof groupKey !== 'string' ||
        typeof targetPeerId !== 'string' ||
        (rotateInvite !== undefined && typeof rotateInvite !== 'boolean')
      ) {
        return { ok: false, code: 'INVALID_INPUT', message: 'Group key and target peer ID are required' }
      }
      try {
        return await peerEngine.removeGroupMember(groupKey, targetPeerId, Boolean(rotateInvite))
      } catch (err) {
        return mapToActionResult(err)
      }
    }
  )

  ipcMain.handle(IPC_CHANNELS.P2P_V2_DELETE_GROUP, async (event, groupKey: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof groupKey !== 'string' || !groupKey) {
      return { ok: false, code: 'INVALID_INPUT', message: 'Group key is required' }
    }
    try {
      return await peerEngine.deleteGroup(groupKey)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_SET_GROUP_AUTO_JOIN, async (event, groupKey: unknown, autoJoin: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof groupKey !== 'string' || typeof autoJoin !== 'boolean') {
      return { ok: false, code: 'INVALID_INPUT', message: 'Invalid auto-join parameters' }
    }
    try {
      return await peerEngine.setGroupAutoJoin(groupKey, autoJoin)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_SET_GROUP_ELIGIBILITY, async (event, groupKey: unknown, eligible: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof groupKey !== 'string' || typeof eligible !== 'boolean') {
      return { ok: false, code: 'INVALID_INPUT', message: 'Invalid eligibility parameters' }
    }
    try {
      return await peerEngine.setGroupEligibility(groupKey, eligible)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_FORGET_GROUP, async (event, groupKey: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof groupKey !== 'string' || !groupKey) {
      return { ok: false, code: 'INVALID_INPUT', message: 'Group key is required' }
    }
    try {
      return await peerEngine.forgetGroup(groupKey)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_DISCONNECT_ALL, async (event) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    try {
      return await peerEngine.disconnectAll()
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_ADD_FILES, async (event, groupKey: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { ok: false, code: 'IO_ERROR', message: 'Main window unavailable' }
    }
    const dialogResult = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections']
    })
    if (dialogResult.canceled || dialogResult.filePaths.length === 0) {
      return { ok: true }
    }
    try {
      const gk = typeof groupKey === 'string' && groupKey ? groupKey : null
      return await peerEngine.addFiles(gk, dialogResult.filePaths)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_RESCAN_LIBRARY, async (event) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    try {
      return await peerEngine.rescanLibrary()
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_REMOVE_FILE, async (event, fileId: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof fileId !== 'string') {
      return { ok: false, code: 'INVALID_INPUT', message: 'Invalid file ID' }
    }
    try {
      return await peerEngine.removeFile(fileId)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_SET_FILE_GROUPS, async (event, fileId: unknown, groupKeys: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof fileId !== 'string' || !Array.isArray(groupKeys) || !groupKeys.every((k) => typeof k === 'string')) {
      return { ok: false, code: 'INVALID_INPUT', message: 'Invalid file groups parameters' }
    }
    try {
      return await peerEngine.setFileGroups(fileId, groupKeys as string[])
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_SEARCH, async (event, groupKey: unknown, query: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof groupKey !== 'string' || typeof query !== 'string') {
      return { ok: false, code: 'INVALID_INPUT', message: 'Group key and query must be strings' }
    }
    try {
      return await peerEngine.search(groupKey, query)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_DOWNLOAD, async (event, groupKey: unknown, resultId: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { ok: false, code: 'IO_ERROR', message: 'Main window unavailable' }
    }
    if (typeof groupKey !== 'string' || typeof resultId !== 'string') {
      return { ok: false, code: 'INVALID_INPUT', message: 'Invalid download parameters' }
    }
    const resolved = peerEngine.resolveSearchResult(groupKey, resultId)
    if (!resolved) {
      return { ok: false, code: 'NOT_FOUND', message: 'Search result not found or expired' }
    }
    const defaultName = sanitizeDestinationFileName(resolved.file.name)
    const cdpSaveDir =
      app.commandLine.hasSwitch('remote-debugging-port') && process.env.P2P_CDP_DOWNLOAD_DIR
        ? process.env.P2P_CDP_DOWNLOAD_DIR
        : null
    let targetPath: string
    if (cdpSaveDir) {
      mkdirSync(cdpSaveDir, { recursive: true })
      targetPath = join(cdpSaveDir, defaultName)
    } else {
      const saveResult = await dialog.showSaveDialog(mainWindow, {
        defaultPath: defaultName
      })
      if (saveResult.canceled || !saveResult.filePath) {
        return { ok: true }
      }
      targetPath = saveResult.filePath
    }
    try {
      return await peerEngine.download(groupKey, resultId, targetPath)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_RESUME_TRANSFER, async (event, transferId: unknown, preferredPeerId?: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof transferId !== 'string') {
      return { ok: false, code: 'INVALID_INPUT', message: 'Invalid transfer ID' }
    }
    const peerId = typeof preferredPeerId === 'string' ? preferredPeerId : undefined
    try {
      return await peerEngine.resumeTransfer(transferId, peerId)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_STOP_TRANSFER, async (event, transferId: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof transferId !== 'string') {
      return { ok: false, code: 'INVALID_INPUT', message: 'Invalid transfer ID' }
    }
    try {
      return await peerEngine.stopTransfer(transferId)
    } catch (err) {
      return mapToActionResult(err)
    }
  })

  ipcMain.handle(IPC_CHANNELS.P2P_V2_CANCEL_TRANSFER, async (event, transferId: unknown) => {
    validateSender(event)
    if (!peerEngine) throw new Error('Peer engine uninitialized')
    if (typeof transferId !== 'string') {
      return { ok: false, code: 'INVALID_INPUT', message: 'Invalid transfer ID' }
    }
    try {
      return await peerEngine.cancelTransfer(transferId)
    } catch (err) {
      return mapToActionResult(err)
    }
  })
}

async function createWindow(): Promise<BrowserWindow> {
  const isDark = nativeTheme.shouldUseDarkColors
  const canvasBg = isDark ? '#171B24' : '#F3F5FA'

  const preloadPath = fileURLToPath(new URL('../preload/index.cjs', import.meta.url))

  const win = new BrowserWindow({
    title: 'p2p-multiple-groups',
    width: 1100,
    height: 740,
    minWidth: 760,
    minHeight: 520,
    // On Linux/Wayland with hardware acceleration disabled, a hidden (show: false)
    // BrowserWindow can deadlock waiting for xdg_toplevel configuration before
    // firing `ready-to-show`. Showing immediately with backgroundColor avoids this.
    show: process.platform === 'linux',
    frame: true,
    autoHideMenuBar: false,
    backgroundColor: canvasBg,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false
    }
  })

  mainWindow = win
  setMenuWindowActive(true)

  const revealWindow = () => {
    if (!win.isDestroyed() && !win.isVisible()) {
      win.show()
    }
  }

  win.once('ready-to-show', revealWindow)
  win.webContents.once('did-finish-load', revealWindow)

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null
    }
    setMenuWindowActive(BrowserWindow.getAllWindows().some((w) => !w.isDestroyed()))
  })

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  win.webContents.on('will-navigate', (event, navigationUrl) => {
    const isAllowed = isDev
      ? navigationUrl === `${expectedDevOrigin}/`
      : normalizeProductionFileUrl(navigationUrl) === productionHtmlUrl
    if (!isAllowed) {
      event.preventDefault()
    }
  })

  win.webContents.on('will-frame-navigate', (event) => {
    event.preventDefault()
  })

  if (isDev) {
    const rendererUrl = process.env.ELECTRON_RENDERER_URL!
    win.loadURL(rendererUrl).catch((err) => {
      console.error('[main] Failed to load dev URL:', err)
      dialog.showErrorBox('Failed to load application', String(err))
    })
  } else {
    win.loadFile(productionHtmlPath).catch((err) => {
      console.error('[main] Failed to load production HTML:', err)
      dialog.showErrorBox('Failed to load application', String(err))
    })
  }

  return win
}

async function init(): Promise<void> {
  try {
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false)
    })
    session.defaultSession.setPermissionCheckHandler(() => false)

    const settingsPath = join(app.getPath('userData'), 'settings.json')
    themeStore = await createThemeStore(settingsPath)
    nativeTheme.themeSource = themeStore.get()

    registerIpcHandlers()
    const userDataDir = app.getPath('userData')
    peerEngine = await createPeerEngine({ dataDirectory: userDataDir })
    peerEngine.subscribe((state) => {
      dispatchStateToWindow(state)
    })

    installMenu((command: ShellCommand) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.COMMAND, command)
      }
    })

    await createWindow()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    dialog.showErrorBox('p2p-multiple-groups failed to start', message)
    app.exit(1)
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

let isShuttingDown = false
let isShutdownComplete = false

app.on('before-quit', (event) => {
  if (isShutdownComplete) return
  event.preventDefault()
  if (isShuttingDown) return
  isShuttingDown = true

  const performTeardown = async () => {
    try {
      if (peerEngine) {
        const { promise, resolve } = Promise.withResolvers<void>()
        const timer = setTimeout(resolve, 5000)
        await Promise.race([peerEngine.dispose(), promise])
        clearTimeout(timer)
      }
    } catch (err) {
      console.error('[main] Error during shutdown:', err)
    } finally {
      isShutdownComplete = true
      app.quit()
    }
  }

  void performTeardown()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow().catch((err) => {
      dialog.showErrorBox('p2p-multiple-groups failed to start', err instanceof Error ? err.message : String(err))
      app.exit(1)
    })
  }
})

function setupDataDirectory(): boolean {
  const dataDirArgs = process.argv.filter((arg) => arg.startsWith('--data-dir=') || arg === '--data-dir')
  let explicitDir: string | undefined

  if (dataDirArgs.length > 1) {
    console.error('Duplicate --data-dir arguments are not allowed.')
    app.exit(1)
    return false
  } else if (dataDirArgs.length === 1) {
    const raw = dataDirArgs[0]
    if (raw === '--data-dir') {
      console.error('--data-dir requires an absolute path: --data-dir=<absolute-path>')
      app.exit(1)
      return false
    }
    const val = raw.slice('--data-dir='.length).trim()
    if (!val || !isAbsolute(val)) {
      console.error('--data-dir must specify a non-empty absolute path')
      app.exit(1)
      return false
    }
    explicitDir = val
  }

  app.setName('p2p-multiple-groups')
  const appData = app.getPath('appData')

  let prepResult: PrepareProfileResult | null = null
  try {
    prepResult = prepareProfileDirectoryWithLock(
      {
        appDataDirectory: appData,
        explicitDataDirectory: explicitDir
      },
      (lockDirectory) => {
        app.setPath('userData', lockDirectory)
        return app.requestSingleInstanceLock()
      }
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[main] Profile preparation failed:', message)
    dialog.showErrorBox('p2p-multiple-groups failed to start', message)
    app.exit(1)
    return false
  }

  if (!prepResult) {
    app.quit()
    process.exit(0)
  }

  const finalDataDir = prepResult.dataDirectory
  mkdirSync(join(finalDataDir, 'session'), { recursive: true })
  app.setPath('userData', finalDataDir)
  app.setPath('sessionData', join(finalDataDir, 'session'))

  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  return true
}

const canStart = setupDataDirectory()
if (canStart) {
  app.whenReady().then(init)
}
