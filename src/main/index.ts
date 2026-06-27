import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  session,
  systemPreferences,
  Tray
} from 'electron'
import { ConvexHttpClient } from 'convex/browser'
import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { api } from '../../convex/_generated/api'
import type {
  AppStateSnapshot,
  AuthUser,
  MicrophoneStatus,
  TranscriptCleanupEngine,
  TranscriptHistoryEntry,
  TranscriptCleanupUpdatePayload,
  LaunchAtLoginStatus
} from '../shared/types'

const DEFAULT_SHORTCUT = 'CommandOrControl+Shift+Space'
const CANCEL_SHORTCUT = 'Esc'
const RECORDING_OVERLAY_WIDTH = 126
const PROCESSING_OVERLAY_WIDTH = 52
const CANCELED_OVERLAY_WIDTH = 286
const OVERLAY_HEIGHT = 42
const OVERLAY_BOTTOM_INSET = 36
const PROCESSING_OVERLAY_BOTTOM_INSET = 14
const BUILD_TIME_CONVEX_URL = import.meta.env.VITE_CONVEX_URL as string | undefined
const BUILD_MODE = import.meta.env.MODE as string | undefined
const MAX_TRANSCRIPT_HISTORY = 40
const CANCELED_RECORDING_UNDO_TTL_MS = 8_000
const OPENAI_REALTIME_LANGUAGE = 'en-US'
const REALTIME_SECRET_EXPIRY_SKEW_MS = 30_000
const REALTIME_SECRET_FALLBACK_TTL_MS = 60_000
const DEV_ROUTE_LOAD_RETRIES = 20
const DEV_ROUTE_LOAD_RETRY_DELAY_MS = 250
const MISSING_CONVEX_USER_ERROR_CODE = 'convex-user-not-provisioned'
const MISSING_CONVEX_USER_ERROR_MESSAGE =
  'Signed in, but the Clerk webhook has not provisioned this user in Convex yet.'

let settingsWindow: BrowserWindow | null = null
let overlayWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
let liveTranscriber: LiveTranscriberSession | null = null
let cleanupRunCounter = 0
let convexClient: ConvexHttpClient | null = null
let convexAuthToken: string | null = null
let cancelShortcutRegistered = false
let currentTranscriptHistoryEntryId: string | null = null
let currentRecordingSessionId: string | null = null
let recordingStopRequestedAtMs: number | null = null
let speculativeCleanup: SpeculativeCleanupRun | null = null
let pendingCanceledRecording: PendingCanceledRecording | null = null
let canceledRecordingDismissTimer: NodeJS.Timeout | null = null
let pasteTargetBundleIdentifier: string | null = null
let cachedRealtimeTranscriptionSecret: CachedRealtimeTranscriptionSecret | null = null
let realtimeTranscriptionSecretRequest: Promise<CachedRealtimeTranscriptionSecret> | null = null

const appState: AppStateSnapshot = {
  authStatus: 'loading',
  authUser: null,
  authError: null,
  authErrorCode: null,
  isListening: false,
  shortcut: DEFAULT_SHORTCUT,
  shortcutRegistered: false,
  microphoneStatus: 'unknown',
  audioLevel: 0,
  transcriptionStatus: 'idle',
  transcript: '',
  interimTranscript: '',
  transcriptionError: null,
  recordingStartedAt: null,
  recordingStoppedAt: null,
  recordingDurationMs: 0,
  recordingSizeBytes: 0,
  recordingMimeType: null,
  recordingDataUrl: null,
  transcriptCleanupStatus: 'idle',
  cleanedTranscript: '',
  transcriptCleanupError: null,
  transcriptCleanupInstructions: '',
  transcriptCleanupSource: null,
  transcriptCleanupEngine: null,
  transcriptCleanupCompletedAt: null,
  transcriptCleanupDurationMs: null,
  cloudCleanupConfigured: false,
  canceledRecordingAvailable: false,
  transcriptHistory: [],
  launchAtLogin: false,
  launchAtLoginStatus: 'unsupported',
  lastError: null,
  launchedAt: new Date().toISOString()
}

const preloadPath = join(__dirname, '../preload/index.js')
const rendererEntry = join(__dirname, '../renderer/index.html')

interface LiveTranscriberSession {
  recordingSessionId: string
  process: ChildProcess
  eventPath: string
  stopPath: string
  audioPath: string
  poller: NodeJS.Timeout
  processedLines: number
  isStopping: boolean
  isComplete: boolean
  isCancelled: boolean
}

interface LiveTranscriptionEvent {
  type: 'ready' | 'level' | 'partial' | 'final' | 'complete' | 'error'
  transcript?: string
  level?: number
  error?: string
  recordingStartedAt?: string
  recordingStoppedAt?: string
  recordingDurationMs?: number
  recordingSizeBytes?: number
  recordingMimeType?: string
}

interface DictionaryEntry {
  term: string
  aliases?: string[]
}

interface CloudCleanupResult {
  cleanedTranscript: string
  model: string
  requestStartedAt: string
  requestCompletedAt: string
  requestDurationMs: number
}

interface RealtimeTranscriptionSecret {
  clientSecret: string
  expiresAt: number | null
  sessionId: string | null
}

interface CachedRealtimeTranscriptionSecret extends RealtimeTranscriptionSecret {
  deploymentUrl: string
  fetchedAtMs: number
}

type SpeculativeCleanupOutcome =
  | {
      ok: true
      result: CloudCleanupResult
    }
  | {
      ok: false
      error: unknown
    }

interface SpeculativeCleanupRun {
  sessionId: string
  sourceTranscript: string
  promise: Promise<SpeculativeCleanupOutcome>
}

interface TranscriptCleanupOptions {
  pasteOnComplete?: boolean
}

interface PendingCanceledRecording {
  transcript: string
  historyEntryId: string | null
  pasteTargetBundleIdentifier: string | null
  recordingStartedAt: string | null
  recordingStoppedAt: string
  recordingDurationMs: number
  recordingSizeBytes: number
  recordingMimeType: string | null
  recordingDataUrl: string | null
}

interface RecordingHistoryMetadata {
  recordingStartedAt: string | null
  recordingStoppedAt: string | null
  recordingDurationMs: number
  recordingSizeBytes: number
  recordingMimeType: string | null
}

const DEFAULT_DICTIONARY_ENTRIES: DictionaryEntry[] = [
  { term: 'Codex', aliases: ['Kodex', 'Code X'] },
  { term: 'JSON', aliases: ['Jason'] },
  { term: 'Convex', aliases: ['Con vex'] }
]

function createTrayImage(): Electron.NativeImage {
  const image = nativeImage.createFromPath(assetPath('trayTemplate.png'))
  if (image.isEmpty()) {
    console.warn(`Could not load tray icon at ${assetPath('trayTemplate.png')}`)
    return nativeImage.createFromPath(assetPath('icon.png')).resize({ width: 18, height: 18 })
  }

  image.setTemplateImage(true)
  return image
}

function assetPath(filename: string): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, filename)
  }

  const cwdPath = join(process.cwd(), 'build', filename)
  return existsSync(cwdPath) ? cwdPath : join(app.getAppPath(), 'build', filename)
}

function setDockIcon(): void {
  if (process.platform !== 'darwin') {
    return
  }

  const image = nativeImage.createFromPath(assetPath('icon.png'))
  if (!image.isEmpty()) {
    app.dock.setIcon(image)
  } else {
    console.warn(`Could not load app icon at ${assetPath('icon.png')}`)
  }
}

function readMicrophoneStatus(): MicrophoneStatus {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    return 'unknown'
  }

  return systemPreferences.getMediaAccessStatus('microphone') as MicrophoneStatus
}

function snapshot(): AppStateSnapshot {
  appState.microphoneStatus = readMicrophoneStatus()
  refreshLaunchAtLoginState()
  appState.cloudCleanupConfigured = Boolean(convexDeploymentUrl()) && hasAuthenticatedBackend()
  appState.canceledRecordingAvailable = pendingCanceledRecording !== null
  return { ...appState }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function loginItemStatus(status: string | undefined): LaunchAtLoginStatus {
  if (
    status === 'not-registered' ||
    status === 'enabled' ||
    status === 'requires-approval' ||
    status === 'not-found'
  ) {
    return status
  }

  return 'unsupported'
}

function refreshLaunchAtLoginState(): Electron.LoginItemSettings | null {
  if (process.platform !== 'darwin' || !app.isPackaged) {
    appState.launchAtLogin = false
    appState.launchAtLoginStatus = 'unsupported'
    return null
  }

  const settings = app.getLoginItemSettings()
  appState.launchAtLogin = settings.openAtLogin
  appState.launchAtLoginStatus = loginItemStatus(settings.status)
  return settings
}

function updateLaunchAtLogin(enabled: boolean): AppStateSnapshot {
  if (process.platform === 'darwin' && app.isPackaged) {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      openAsHidden: true
    })
  }

  refreshLaunchAtLoginState()
  return broadcastState()
}

async function loadRendererFallback(
  window: BrowserWindow,
  route: 'settings' | 'overlay',
  message: string
): Promise<void> {
  if (route === 'overlay') {
    return
  }

  const escapedMessage = message
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

  await window.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(
      [
        '<!doctype html>',
        '<html><head><title>Speakeasy</title>',
        '<style>',
        'body{margin:0;display:grid;place-items:center;height:100vh;background:#eef1f4;color:#111316;font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}',
        'main{max-width:520px;padding:24px;background:white;border:1px solid #d9dee6;border-radius:8px}',
        'h1{margin:0 0 8px;font-size:22px}p{margin:0;color:#606873;line-height:1.5}',
        '</style></head><body><main>',
        '<h1>Renderer failed to load</h1>',
        `<p>${escapedMessage}</p>`,
        '</main></body></html>'
      ].join('')
    )}`
  )
}

async function loadRoute(window: BrowserWindow, route: 'settings' | 'overlay'): Promise<void> {
  const devUrl = process.env.ELECTRON_RENDERER_URL

  if (devUrl) {
    const url = `${devUrl}/#/${route}`
    for (let attempt = 0; attempt <= DEV_ROUTE_LOAD_RETRIES; attempt += 1) {
      try {
        await window.loadURL(url)
        return
      } catch (error) {
        if (attempt === DEV_ROUTE_LOAD_RETRIES) {
          const message = errorMessage(error, 'Renderer dev server was unavailable.')
          console.error(`Could not load renderer route ${route}: ${message}`)
          await loadRendererFallback(window, route, message)
          return
        }

        await delay(DEV_ROUTE_LOAD_RETRY_DELAY_MS)
      }
    }
    return
  }

  try {
    await window.loadFile(rendererEntry, { hash: route })
  } catch (error) {
    const message = errorMessage(error, 'Renderer file could not be loaded.')
    console.error(`Could not load renderer route ${route}: ${message}`)
    await loadRendererFallback(window, route, message)
  }
}

function baseWebPreferences(): Electron.BrowserWindowConstructorOptions['webPreferences'] {
  return {
    preload: preloadPath,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false
  }
}

function clearPendingCanceledRecording(): void {
  if (canceledRecordingDismissTimer) {
    clearTimeout(canceledRecordingDismissTimer)
    canceledRecordingDismissTimer = null
  }

  pendingCanceledRecording = null
  appState.canceledRecordingAvailable = false

  if (!appState.isListening) {
    unregisterCancelShortcut()
  }
}

function expirePendingCanceledRecording(): void {
  if (!pendingCanceledRecording) {
    return
  }

  clearPendingCanceledRecording()
  currentTranscriptHistoryEntryId = null
  pasteTargetBundleIdentifier = null

  if (!appState.isListening && appState.transcriptCleanupStatus !== 'cleaning') {
    hideOverlay()
  }

  broadcastState()
}

function scheduleCanceledRecordingDismiss(): void {
  if (canceledRecordingDismissTimer) {
    clearTimeout(canceledRecordingDismissTimer)
  }

  canceledRecordingDismissTimer = setTimeout(
    expirePendingCanceledRecording,
    CANCELED_RECORDING_UNDO_TTL_MS
  )
}

function durationBetweenIsoMs(startedAt: string | null, stoppedAt: string): number {
  if (!startedAt) {
    return 0
  }

  const startedAtMs = Date.parse(startedAt)
  const stoppedAtMs = Date.parse(stoppedAt)
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(stoppedAtMs)) {
    return 0
  }

  return Math.max(0, stoppedAtMs - startedAtMs)
}

function createPendingCanceledRecording(transcript: string): PendingCanceledRecording {
  const recordingStoppedAt = new Date().toISOString()

  return {
    transcript,
    historyEntryId: null,
    pasteTargetBundleIdentifier,
    recordingStartedAt: appState.recordingStartedAt,
    recordingStoppedAt,
    recordingDurationMs:
      appState.recordingDurationMs || durationBetweenIsoMs(appState.recordingStartedAt, recordingStoppedAt),
    recordingSizeBytes: appState.recordingSizeBytes,
    recordingMimeType: appState.recordingMimeType,
    recordingDataUrl: appState.recordingDataUrl
  }
}

function appStateRecordingMetadata(): RecordingHistoryMetadata {
  return {
    recordingStartedAt: appState.recordingStartedAt,
    recordingStoppedAt: appState.recordingStoppedAt,
    recordingDurationMs: appState.recordingDurationMs,
    recordingSizeBytes: appState.recordingSizeBytes,
    recordingMimeType: appState.recordingMimeType
  }
}

function resetRecordingState(): void {
  clearPendingCanceledRecording()
  currentTranscriptHistoryEntryId = null
  currentRecordingSessionId = randomUUID()
  speculativeCleanup = null
  appState.transcriptionStatus = 'starting'
  appState.audioLevel = 0
  appState.transcript = ''
  appState.interimTranscript = ''
  appState.transcriptionError = null
  appState.transcriptCleanupStatus = 'idle'
  appState.cleanedTranscript = ''
  appState.transcriptCleanupError = null
  appState.transcriptCleanupSource = null
  appState.transcriptCleanupEngine = null
  appState.transcriptCleanupCompletedAt = null
  appState.transcriptCleanupDurationMs = null
  appState.recordingStartedAt = null
  appState.recordingStoppedAt = null
  appState.recordingDurationMs = 0
  appState.recordingSizeBytes = 0
  appState.recordingMimeType = null
  appState.recordingDataUrl = null
  recordingStopRequestedAtMs = null
}

function createTranscriptHistoryEntry(
  rawTranscript: string,
  transcriptionFinalizationDurationMs: number | null,
  recording: RecordingHistoryMetadata = appStateRecordingMetadata()
): string {
  const id = randomUUID()
  const entry: TranscriptHistoryEntry = {
    id,
    rawTranscript,
    cleanedTranscript: '',
    cleanupStatus: 'idle',
    cleanupEngine: null,
    cleanupError: null,
    cleanupModel: null,
    cleanupStartedAt: null,
    cleanupCompletedAt: null,
    cleanupDurationMs: null,
    cleanupRequestDurationMs: null,
    transcriptionFinalizationDurationMs,
    recordingStartedAt: recording.recordingStartedAt,
    recordingStoppedAt: recording.recordingStoppedAt,
    recordingDurationMs: recording.recordingDurationMs,
    recordingSizeBytes: recording.recordingSizeBytes,
    recordingMimeType: recording.recordingMimeType,
    createdAt: new Date().toISOString()
  }

  appState.transcriptHistory = [entry, ...appState.transcriptHistory].slice(0, MAX_TRANSCRIPT_HISTORY)
  currentTranscriptHistoryEntryId = id
  persistTranscriptHistoryEntrySoon(entry)
  return id
}

function updateTranscriptHistoryEntry(
  id: string | null,
  patch: Partial<Omit<TranscriptHistoryEntry, 'id' | 'createdAt'>>
): TranscriptHistoryEntry | null {
  if (!id) {
    return null
  }

  let updatedEntry: TranscriptHistoryEntry | null = null
  appState.transcriptHistory = appState.transcriptHistory.map((entry) =>
    entry.id === id
      ? (updatedEntry = {
          ...entry,
          ...patch
        })
      : entry
  )

  return updatedEntry
}

function historyEntryIdForSource(sourceTranscript: string): string | null {
  const currentEntry = appState.transcriptHistory.find(
    (entry) => entry.id === currentTranscriptHistoryEntryId
  )

  if (currentEntry?.rawTranscript === sourceTranscript) {
    return currentEntry.id
  }

  return (
    appState.transcriptHistory.find((entry) => entry.rawTranscript === sourceTranscript)?.id ??
    null
  )
}

function cleanupDurationFromStopMs(): number | null {
  const fallbackStoppedAt = appState.recordingStoppedAt
    ? Date.parse(appState.recordingStoppedAt)
    : Number.NaN
  const startedAtMs = recordingStopRequestedAtMs ?? fallbackStoppedAt

  if (!Number.isFinite(startedAtMs)) {
    return null
  }

  return Math.max(0, Date.now() - startedAtMs)
}

function transcriptionFinalizationDurationMs(): number | null {
  if (recordingStopRequestedAtMs === null) {
    return null
  }

  return Math.max(0, Date.now() - recordingStopRequestedAtMs)
}

function configurePermissions(): void {
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    if (permission !== 'media') {
      callback(false)
      return
    }

    if (
      'mediaTypes' in details &&
      details.mediaTypes &&
      !details.mediaTypes.includes('audio')
    ) {
      callback(false)
      return
    }

    void ensureMicrophonePermission().then(callback)
  })
}

function createSettingsWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 980,
    height: 700,
    minWidth: 760,
    minHeight: 560,
    title: 'Speakeasy',
    icon: assetPath('icon.png'),
    backgroundColor: '#f6f7f8',
    show: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: baseWebPreferences()
  })

  window.on('close', (event) => {
    if (isQuitting) {
      return
    }

    event.preventDefault()
    window.hide()
    if (process.platform === 'darwin') {
      app.dock?.hide()
    }
  })

  window.on('show', () => {
    if (process.platform === 'darwin') {
      app.dock?.show()
    }
  })

  void loadRoute(window, 'settings')
  settingsWindow = window
  return window
}

function showSettingsWindow(): void {
  const window = settingsWindow ?? createSettingsWindow()

  if (process.platform === 'darwin') {
    app.dock?.show()
  }

  if (window.isMinimized()) {
    window.restore()
  }

  window.show()
  window.focus()
}

function overlaySize(): { width: number; height: number } {
  if (appState.canceledRecordingAvailable) {
    return { width: CANCELED_OVERLAY_WIDTH, height: OVERLAY_HEIGHT }
  }

  if (
    appState.transcriptionStatus === 'transcribing' ||
    appState.transcriptCleanupStatus === 'cleaning'
  ) {
    return { width: PROCESSING_OVERLAY_WIDTH, height: OVERLAY_HEIGHT }
  }

  return { width: RECORDING_OVERLAY_WIDTH, height: OVERLAY_HEIGHT }
}

function overlayBottomInset(): number {
  if (
    appState.transcriptionStatus === 'transcribing' ||
    appState.transcriptCleanupStatus === 'cleaning'
  ) {
    return PROCESSING_OVERLAY_BOTTOM_INSET
  }

  return OVERLAY_BOTTOM_INSET
}

function bottomCenterOverlayBounds(): Electron.Rectangle {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const { workArea } = display
  const { width, height } = overlaySize()
  const x = Math.round(workArea.x + workArea.width / 2 - width / 2)
  const y = Math.round(workArea.y + workArea.height - height - overlayBottomInset())

  return { x, y, width, height }
}

function setOverlayBounds(window: BrowserWindow, bounds: Electron.Rectangle): void {
  window.setBounds(bounds)
}

function createOverlayWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: RECORDING_OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT,
    type: 'panel',
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    transparent: true,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    focusable: false,
    acceptFirstMouse: true,
    backgroundColor: '#00000000',
    webPreferences: baseWebPreferences()
  })

  window.setFocusable(false)
  window.setAlwaysOnTop(true, 'floating')
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  window.on('closed', () => {
    overlayWindow = null
  })

  void loadRoute(window, 'overlay')
  overlayWindow = window
  return window
}

function positionOverlay(window: BrowserWindow): void {
  setOverlayBounds(window, bottomCenterOverlayBounds())
}

function showOverlay(): void {
  const window = overlayWindow ?? createOverlayWindow()
  positionOverlay(window)
  window.showInactive()
}

function hideOverlay(): void {
  overlayWindow?.hide()
}

function registerCancelShortcut(): void {
  if (cancelShortcutRegistered) {
    return
  }

  cancelShortcutRegistered = globalShortcut.register(CANCEL_SHORTCUT, () => {
    if (appState.isListening) {
      void cancelLiveTranscriber({ offerUndo: true })
      return
    }
  })
}

function unregisterCancelShortcut(): void {
  if (!cancelShortcutRegistered) {
    return
  }

  globalShortcut.unregister(CANCEL_SHORTCUT)
  cancelShortcutRegistered = false
}

function broadcastState(): AppStateSnapshot {
  const nextState = snapshot()

  if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
    positionOverlay(overlayWindow)
  }

  for (const window of [settingsWindow, overlayWindow]) {
    if (window && !window.isDestroyed()) {
      window.webContents.send('app:state-changed', nextState)
    }
  }

  updateTrayMenu()
  return nextState
}

function speechHelperBundlePath(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'SpeechTranscriber.app')
  }

  return join(app.getAppPath(), 'build/native/SpeechTranscriber.app')
}

function readEnvValueFromFile(filePath: string, name: string): string | null {
  try {
    const contents = readFileSync(filePath, 'utf8')

    for (const line of contents.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) {
        continue
      }

      const separatorIndex = trimmed.indexOf('=')
      if (separatorIndex === -1) {
        continue
      }

      const key = trimmed.slice(0, separatorIndex).trim()
      if (key !== name) {
        continue
      }

      return trimmed
        .slice(separatorIndex + 1)
        .replace(/\s+#.*$/, '')
        .trim()
        .replace(/^["']|["']$/g, '')
    }
  } catch {
    return null
  }

  return null
}

function frontendEnvFilePaths(): string[] {
  const mode = BUILD_MODE?.trim() || (app.isPackaged ? 'production' : 'development')
  const envDir = join(app.getAppPath(), 'env/frontend')

  return [
    join(envDir, `.env.${mode}.local`),
    join(envDir, `.env.${mode}`),
    join(envDir, '.env.local'),
    join(envDir, '.env')
  ]
}

function readFrontendEnvFileValue(name: string): string | null {
  for (const filePath of frontendEnvFilePaths()) {
    const value = readEnvValueFromFile(filePath, name)
    if (value) {
      return value
    }
  }

  return null
}

function convexDeploymentUrl(): string | null {
  const fromProcess = process.env.VITE_CONVEX_URL?.trim()
  if (fromProcess) {
    return fromProcess
  }

  const fromBuild = BUILD_TIME_CONVEX_URL?.trim()
  if (fromBuild) {
    return fromBuild
  }

  return readFrontendEnvFileValue('VITE_CONVEX_URL')
}

function hasAuthenticatedBackend(): boolean {
  return Boolean(convexAuthToken && appState.authStatus === 'authenticated')
}

function getConvexClient(): ConvexHttpClient {
  const deploymentUrl = convexDeploymentUrl()

  if (!deploymentUrl) {
    throw new Error('VITE_CONVEX_URL is not configured for Convex backend calls.')
  }

  if (!convexClient || convexClient.url !== deploymentUrl) {
    convexClient = new ConvexHttpClient(deploymentUrl)
  }

  if (convexAuthToken) {
    convexClient.setAuth(convexAuthToken)
  } else {
    convexClient.clearAuth()
  }

  return convexClient
}

function resetAuthenticatedBackendState(): void {
  convexAuthToken = null
  convexClient?.clearAuth()
  cachedRealtimeTranscriptionSecret = null
  realtimeTranscriptionSecretRequest = null
  pasteTargetBundleIdentifier = null
  appState.authStatus = 'signed-out'
  appState.authUser = null
  appState.authError = null
  appState.authErrorCode = null
  appState.transcriptHistory = []
}

function authErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Convex authentication failed.'
}

class MissingConvexUserError extends Error {
  constructor() {
    super(MISSING_CONVEX_USER_ERROR_MESSAGE)
    this.name = 'MissingConvexUserError'
  }
}

async function updateAuthToken(token: string | null): Promise<AppStateSnapshot> {
  const nextToken = token?.trim() ?? ''

  if (!nextToken) {
    if (appState.isListening) {
      await cancelLiveTranscriber({ offerUndo: false })
    }
    resetAuthenticatedBackendState()
    return broadcastState()
  }

  const isRevalidatingAuthenticatedToken =
    convexAuthToken === nextToken && appState.authStatus === 'authenticated'
  convexAuthToken = nextToken

  if (!isRevalidatingAuthenticatedToken) {
    appState.authStatus = 'loading'
    appState.authError = null
    appState.authErrorCode = null
    broadcastState()
  }

  try {
    const client = getConvexClient()
    const user: AuthUser | null = await client.query(api.users.current, {})
    if (!user) {
      throw new MissingConvexUserError()
    }

    appState.authStatus = 'authenticated'
    appState.authUser = user
    appState.authError = null
    appState.authErrorCode = null
    if (!isRevalidatingAuthenticatedToken) {
      await loadPersistedTranscriptHistory()
      prefetchRealtimeTranscriptionSecret()
    }
  } catch (error) {
    const message = authErrorMessage(error)
    const errorCode =
      error instanceof MissingConvexUserError ? MISSING_CONVEX_USER_ERROR_CODE : null

    if (isRevalidatingAuthenticatedToken && !errorCode) {
      console.error(`Could not revalidate Convex user: ${message}`)
      return snapshot()
    }

    convexAuthToken = null
    convexClient?.clearAuth()
    cachedRealtimeTranscriptionSecret = null
    realtimeTranscriptionSecretRequest = null
    appState.authStatus = 'error'
    appState.authUser = null
    appState.authError = message
    appState.authErrorCode = errorCode
    appState.transcriptHistory = []
    console.error(`Could not authenticate Convex client: ${message}`)
  }

  return broadcastState()
}

function openAIRealtimeLanguageCode(): string {
  return OPENAI_REALTIME_LANGUAGE.replace(/_/g, '-').split('-')[0] || 'en'
}

async function createRealtimeTranscriptionSecret(): Promise<RealtimeTranscriptionSecret> {
  const client = getConvexClient()
  return await client.action(api.transcription.createRealtimeTranscriptionSecret, {
    language: openAIRealtimeLanguageCode()
  })
}

function realtimeSecretExpiryMs(secret: CachedRealtimeTranscriptionSecret): number {
  if (secret.expiresAt === null) {
    return secret.fetchedAtMs + REALTIME_SECRET_FALLBACK_TTL_MS
  }

  return secret.expiresAt > 1_000_000_000_000 ? secret.expiresAt : secret.expiresAt * 1000
}

function isRealtimeTranscriptionSecretUsable(
  secret: CachedRealtimeTranscriptionSecret | null
): secret is CachedRealtimeTranscriptionSecret {
  if (!secret?.clientSecret.trim()) {
    return false
  }

  if (secret.deploymentUrl !== convexDeploymentUrl()) {
    return false
  }

  return realtimeSecretExpiryMs(secret) - Date.now() > REALTIME_SECRET_EXPIRY_SKEW_MS
}

async function fetchRealtimeTranscriptionSecret(): Promise<CachedRealtimeTranscriptionSecret> {
  const deploymentUrl = convexDeploymentUrl()
  if (!deploymentUrl) {
    throw new Error('VITE_CONVEX_URL is not configured for Convex backend calls.')
  }

  const secret = await createRealtimeTranscriptionSecret()
  return {
    ...secret,
    deploymentUrl,
    fetchedAtMs: Date.now()
  }
}

async function refreshRealtimeTranscriptionSecret(): Promise<CachedRealtimeTranscriptionSecret> {
  if (realtimeTranscriptionSecretRequest) {
    return await realtimeTranscriptionSecretRequest
  }

  const request = fetchRealtimeTranscriptionSecret()
  realtimeTranscriptionSecretRequest = request

  try {
    const secret = await request
    cachedRealtimeTranscriptionSecret = secret
    return secret
  } finally {
    if (realtimeTranscriptionSecretRequest === request) {
      realtimeTranscriptionSecretRequest = null
    }
  }
}

function prefetchRealtimeTranscriptionSecret(): void {
  if (isQuitting || !convexDeploymentUrl() || !hasAuthenticatedBackend()) {
    return
  }

  if (isRealtimeTranscriptionSecretUsable(cachedRealtimeTranscriptionSecret)) {
    return
  }

  void refreshRealtimeTranscriptionSecret().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown realtime secret prefetch error.'
    console.error(`Could not prefetch realtime transcription secret: ${message}`)
  })
}

async function takeRealtimeTranscriptionSecret(): Promise<CachedRealtimeTranscriptionSecret> {
  if (isRealtimeTranscriptionSecretUsable(cachedRealtimeTranscriptionSecret)) {
    const secret = cachedRealtimeTranscriptionSecret
    cachedRealtimeTranscriptionSecret = null
    prefetchRealtimeTranscriptionSecret()
    return secret
  }

  cachedRealtimeTranscriptionSecret = null
  const secret = await refreshRealtimeTranscriptionSecret()

  if (!isRealtimeTranscriptionSecretUsable(secret)) {
    cachedRealtimeTranscriptionSecret = null
    throw new Error('Realtime transcription client secret expired before use.')
  }

  if (cachedRealtimeTranscriptionSecret === secret) {
    cachedRealtimeTranscriptionSecret = null
  }

  prefetchRealtimeTranscriptionSecret()
  return secret
}

function persistTranscriptHistoryEntrySoon(entry: TranscriptHistoryEntry | null): void {
  if (!entry) {
    return
  }

  void persistTranscriptHistoryEntry(entry)
}

async function persistTranscriptHistoryEntry(entry: TranscriptHistoryEntry): Promise<void> {
  if (!convexDeploymentUrl() || !hasAuthenticatedBackend()) {
    return
  }

  try {
    const client = getConvexClient()
    await client.mutation(api.conversations.upsert, {
      conversationId: entry.id,
      rawTranscript: entry.rawTranscript,
      cleanedTranscript: entry.cleanedTranscript,
      cleanupStatus: entry.cleanupStatus,
      cleanupEngine: entry.cleanupEngine,
      cleanupError: entry.cleanupError,
      cleanupModel: entry.cleanupModel,
      cleanupStartedAt: entry.cleanupStartedAt,
      cleanupCompletedAt: entry.cleanupCompletedAt,
      cleanupDurationMs: entry.cleanupDurationMs,
      cleanupRequestDurationMs: entry.cleanupRequestDurationMs,
      transcriptionFinalizationDurationMs: entry.transcriptionFinalizationDurationMs,
      recordingStartedAt: entry.recordingStartedAt,
      recordingStoppedAt: entry.recordingStoppedAt,
      recordingDurationMs: entry.recordingDurationMs,
      recordingSizeBytes: entry.recordingSizeBytes,
      recordingMimeType: entry.recordingMimeType,
      createdAt: entry.createdAt
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown Convex persistence error.'
    console.error(`Could not save transcript history: ${message}`)
  }
}

async function loadPersistedTranscriptHistory(): Promise<void> {
  if (!convexDeploymentUrl() || !hasAuthenticatedBackend()) {
    return
  }

  try {
    const client = getConvexClient()
    appState.transcriptHistory = await client.query(api.conversations.listRecent, {
      limit: MAX_TRANSCRIPT_HISTORY
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown Convex history load error.'
    console.error(`Could not load transcript history: ${message}`)
  }
}

function cleanupContext(): string {
  return 'Speakeasy desktop dictation cleanup.'
}

async function runCloudCleanup(transcript: string): Promise<CloudCleanupResult> {
  const client = getConvexClient()
  const requestStartedAtMs = Date.now()
  const requestStartedAt = new Date(requestStartedAtMs).toISOString()
  const result = await client.action(api.cleanup.cleanTranscript, {
    transcript,
    instructions: appState.transcriptCleanupInstructions.trim() || undefined,
    dictionaryEntries: DEFAULT_DICTIONARY_ENTRIES,
    context: cleanupContext()
  })
  const requestCompletedAtMs = Date.now()

  return {
    ...result,
    requestStartedAt,
    requestCompletedAt: new Date(requestCompletedAtMs).toISOString(),
    requestDurationMs: Math.max(0, requestCompletedAtMs - requestStartedAtMs)
  }
}

function currentTranscriptCandidate(): string {
  return (appState.interimTranscript || appState.transcript).trim()
}

function normalizedTranscriptWordSequence(transcript: string): string {
  return transcript
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

function transcriptsHaveSameWords(left: string, right: string): boolean {
  const normalizedLeft = normalizedTranscriptWordSequence(left)
  const normalizedRight = normalizedTranscriptWordSequence(right)

  return normalizedLeft !== '' && normalizedLeft === normalizedRight
}

function matchingSpeculativeCleanup(sourceTranscript: string): SpeculativeCleanupRun | null {
  if (
    !speculativeCleanup ||
    !currentRecordingSessionId ||
    speculativeCleanup.sessionId !== currentRecordingSessionId
  ) {
    return null
  }

  if (!transcriptsHaveSameWords(speculativeCleanup.sourceTranscript, sourceTranscript)) {
    return null
  }

  return speculativeCleanup
}

function markTranscriptCleanupInProgress(sourceTranscript: string): void {
  appState.cloudCleanupConfigured = Boolean(convexDeploymentUrl())
  appState.transcriptCleanupStatus = 'cleaning'
  appState.cleanedTranscript = ''
  appState.transcriptCleanupError = null
  appState.transcriptCleanupSource = sourceTranscript
  appState.transcriptCleanupEngine = null
  appState.transcriptCleanupCompletedAt = null
  appState.transcriptCleanupDurationMs = null
  const updatedEntry = updateTranscriptHistoryEntry(historyEntryIdForSource(sourceTranscript), {
    cleanupStatus: 'cleaning',
    cleanupEngine: null,
    cleanupError: null,
    cleanupModel: null,
    cleanupStartedAt: new Date().toISOString(),
    cleanupCompletedAt: null,
    cleanupDurationMs: null,
    cleanupRequestDurationMs: null
  })
  persistTranscriptHistoryEntrySoon(updatedEntry)
}

function beginTranscriptCleanup(sourceTranscript: string): number {
  cleanupRunCounter += 1
  markTranscriptCleanupInProgress(sourceTranscript)
  broadcastState()
  return cleanupRunCounter
}

function startSpeculativeTranscriptCleanup(sourceTranscript: string): void {
  const transcript = sourceTranscript.trim()
  const sessionId = currentRecordingSessionId

  if (!sessionId || !transcript || !convexDeploymentUrl() || !hasAuthenticatedBackend()) {
    return
  }

  markTranscriptCleanupInProgress(transcript)
  speculativeCleanup = {
    sessionId,
    sourceTranscript: transcript,
    promise: runCloudCleanup(transcript).then(
      (result) => ({ ok: true, result }),
      (error: unknown) => ({ ok: false, error })
    )
  }
}

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

async function runAppleScript(
  script: string,
  timeoutMessage: string,
  timeoutMs = 5_000
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn('/usr/bin/osascript', ['-e', script], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''

    const timeout = setTimeout(() => {
      child.kill()
      reject(new Error(timeoutMessage))
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timeout)

      if (code === 0) {
        resolve(stdout.trim())
        return
      }

      reject(new Error(stderr.trim() || `macOS script failed with code ${code}.`))
    })
  })
}

async function frontmostApplicationBundleIdentifier(): Promise<string | null> {
  if (process.platform !== 'darwin') {
    return null
  }

  try {
    const bundleIdentifier = await runAppleScript(
      'tell application "System Events" to get bundle identifier of first application process whose frontmost is true',
      'Timed out while checking the focused app.',
      750
    )
    return bundleIdentifier || null
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown focused app error.'
    console.error(`Could not capture focused app: ${message}`)
    return null
  }
}

async function activateApplication(bundleIdentifier: string): Promise<void> {
  await runAppleScript(
    `tell application id ${appleScriptString(bundleIdentifier)} to activate`,
    'Timed out while restoring the focused app.'
  )
  await delay(150)
}

function restorePasteTargetFocus(targetBundleIdentifier: string | null): void {
  if (!targetBundleIdentifier || process.platform !== 'darwin') {
    return
  }

  void activateApplication(targetBundleIdentifier).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown app activation error.'
    console.error(`Could not restore paste target focus: ${message}`)
  })
}

async function pasteTextToFocusedApp(
  text: string,
  targetBundleIdentifier: string | null
): Promise<void> {
  if (!text.trim()) {
    return
  }

  clipboard.writeText(text)

  if (process.platform !== 'darwin') {
    return
  }

  if (targetBundleIdentifier) {
    await activateApplication(targetBundleIdentifier)
  }

  await new Promise<void>((resolve, reject) => {
    const script = 'tell application "System Events" to keystroke "v" using command down'
    const child = spawn('/usr/bin/osascript', ['-e', script], {
      stdio: ['ignore', 'ignore', 'pipe']
    })
    let stderr = ''

    const timeout = setTimeout(() => {
      child.kill()
      reject(new Error('Timed out while asking macOS to paste the cleaned transcript.'))
    }, 5_000)

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timeout)

      if (code === 0) {
        resolve()
        return
      }

      reject(new Error(stderr.trim() || `macOS paste command failed with code ${code}.`))
    })
  })
}

async function pasteCompletedTranscript(cleanedTranscript: string): Promise<void> {
  try {
    await pasteTextToFocusedApp(cleanedTranscript, pasteTargetBundleIdentifier)
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'macOS blocked the paste command.'
    appState.lastError = [
      'Could not paste cleaned transcript.',
      'Allow Speakeasy or Electron in System Settings > Privacy & Security > Accessibility.',
      detail
    ].join(' ')
    broadcastState()
  }
}

async function createLiveSessionPaths(): Promise<{
  sessionDirectory: string
  eventPath: string
  stopPath: string
  audioPath: string
  clientSecretPath: string
}> {
  const sessionDirectory = join(app.getPath('userData'), 'live-transcriptions', randomUUID())
  await mkdir(sessionDirectory, { recursive: true })

  return {
    sessionDirectory,
    eventPath: join(sessionDirectory, 'events.jsonl'),
    stopPath: join(sessionDirectory, 'stop'),
    audioPath: join(sessionDirectory, 'recording.wav'),
    clientSecretPath: join(sessionDirectory, 'openai-realtime-client-secret')
  }
}

async function audioFileDataUrl(audioPath: string): Promise<string | null> {
  try {
    const audio = await readFile(audioPath)
    return `data:audio/wav;base64,${audio.toString('base64')}`
  } catch {
    return null
  }
}

async function handleLiveTranscriptionEvent(
  session: LiveTranscriberSession,
  event: LiveTranscriptionEvent
): Promise<void> {
  if (session.isCancelled || session.recordingSessionId !== currentRecordingSessionId) {
    if (event.type === 'complete') {
      session.isComplete = true
    }
    return
  }

  switch (event.type) {
    case 'ready':
      appState.transcriptionStatus = 'recording'
      appState.transcriptionError = null
      appState.recordingStartedAt = event.recordingStartedAt ?? appState.recordingStartedAt
      broadcastState()
      break

    case 'level':
      appState.audioLevel = Math.max(0, Math.min(1, event.level ?? 0))
      broadcastState()
      break

    case 'partial':
      appState.interimTranscript = event.transcript ?? ''
      appState.transcriptionStatus = 'recording'
      broadcastState()
      break

    case 'final':
      appState.transcript = event.transcript ?? appState.transcript
      appState.interimTranscript = ''
      broadcastState()
      break

    case 'complete': {
      session.isComplete = true
      appState.audioLevel = 0
      appState.isListening = false
      appState.transcriptionStatus = 'complete'
      appState.transcript = event.transcript ?? appState.transcript
      appState.interimTranscript = ''
      appState.transcriptionError = appState.transcript
        ? null
        : 'OpenAI realtime transcription did not detect spoken words.'
      appState.recordingStartedAt = event.recordingStartedAt ?? appState.recordingStartedAt
      appState.recordingStoppedAt = event.recordingStoppedAt ?? new Date().toISOString()
      appState.recordingDurationMs = event.recordingDurationMs ?? appState.recordingDurationMs
      appState.recordingSizeBytes = event.recordingSizeBytes ?? appState.recordingSizeBytes
      appState.recordingMimeType = event.recordingMimeType ?? 'audio/wav'
      appState.recordingDataUrl = await audioFileDataUrl(session.audioPath)
      if (appState.transcript.trim()) {
        createTranscriptHistoryEntry(appState.transcript, transcriptionFinalizationDurationMs())
      }
      unregisterCancelShortcut()
      if (appState.transcript.trim()) {
        showOverlay()
        broadcastState()
        void runTranscriptCleanup({ pasteOnComplete: true }).finally(() => {
          if (!appState.isListening && !appState.canceledRecordingAvailable) {
            hideOverlay()
          }
        })
      } else {
        hideOverlay()
        broadcastState()
      }
      break
    }

    case 'error':
      appState.audioLevel = 0
      appState.transcriptionStatus = 'error'
      appState.transcriptionError = event.error ?? 'Live transcription failed.'
      appState.lastError = appState.transcriptionError
      unregisterCancelShortcut()
      hideOverlay()
      broadcastState()
      break
  }
}

async function pollLiveTranscriberEvents(session: LiveTranscriberSession): Promise<void> {
  let contents = ''

  try {
    contents = await readFile(session.eventPath, 'utf8')
  } catch {
    return
  }

  const lines = contents.split(/\r?\n/).filter(Boolean)
  const newLines = lines.slice(session.processedLines)
  session.processedLines = lines.length

  for (const line of newLines) {
    try {
      const event = JSON.parse(line) as LiveTranscriptionEvent
      await handleLiveTranscriptionEvent(session, event)
    } catch (error) {
      appState.transcriptionStatus = 'error'
      appState.transcriptionError = error instanceof Error ? error.message : 'Invalid transcription event.'
      broadcastState()
    }
  }
}

async function startLiveTranscriber(recordingSessionId: string | null): Promise<void> {
  await stopLiveTranscriber()

  if (!recordingSessionId || currentRecordingSessionId !== recordingSessionId || !appState.isListening) {
    return
  }

  const realtimeSecret = await takeRealtimeTranscriptionSecret()

  if (currentRecordingSessionId !== recordingSessionId || !appState.isListening) {
    return
  }

  const { eventPath, stopPath, audioPath, clientSecretPath } = await createLiveSessionPaths()
  await writeFile(eventPath, '')
  await writeFile(clientSecretPath, realtimeSecret.clientSecret, { encoding: 'utf8', mode: 0o600 })

  const child = spawn(
    '/usr/bin/open',
    [
      '-W',
      '-n',
      speechHelperBundlePath(),
      '--args',
      'stream',
      eventPath,
      stopPath,
      OPENAI_REALTIME_LANGUAGE,
      audioPath,
      clientSecretPath
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )

  const session: LiveTranscriberSession = {
    recordingSessionId,
    process: child,
    eventPath,
    stopPath,
    audioPath,
    poller: setInterval(() => {
      if (liveTranscriber) {
        void pollLiveTranscriberEvents(liveTranscriber)
      }
    }, 80),
    processedLines: 0,
    isStopping: false,
    isComplete: false,
    isCancelled: false
  }
  liveTranscriber = session

  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  child.on('error', (error) => {
    clearInterval(session.poller)
    void rm(clientSecretPath, { force: true })
    if (liveTranscriber === session) {
      liveTranscriber = null
    }
    if (session.isCancelled) {
      return
    }
    appState.transcriptionStatus = 'error'
    appState.transcriptionError = error.message
    appState.lastError = error.message
    broadcastState()
  })
  child.on('close', (code) => {
    clearInterval(session.poller)
    void rm(clientSecretPath, { force: true })
    void pollLiveTranscriberEvents(session).finally(() => {
      if (liveTranscriber === session) {
        liveTranscriber = null
      }

      if (session.isCancelled) {
        appState.audioLevel = 0
        appState.isListening = false
        appState.transcriptionStatus = 'idle'
        appState.transcriptionError = null
        appState.interimTranscript = ''
        appState.transcript = ''
        if (pendingCanceledRecording) {
          showOverlay()
        } else {
          hideOverlay()
        }
        broadcastState()
        return
      }

      if (!session.isComplete && appState.transcriptionStatus !== 'error') {
        appState.audioLevel = 0
        appState.isListening = false
        appState.transcriptionStatus = appState.transcript ? 'complete' : 'error'
        appState.transcriptionError = appState.transcript
          ? null
          : stderr.trim() || `Speech helper exited before completing, code ${code}.`
        unregisterCancelShortcut()
        hideOverlay()
        broadcastState()
      }
    })
  })
}

async function stopLiveTranscriber(): Promise<void> {
  if (!liveTranscriber || liveTranscriber.isStopping) {
    return
  }

  liveTranscriber.isStopping = true
  await writeFile(liveTranscriber.stopPath, new Date().toISOString())
}

async function cancelLiveTranscriber({
  offerUndo = true
}: {
  offerUndo?: boolean
} = {}): Promise<AppStateSnapshot> {
  const transcriptCandidate = currentTranscriptCandidate()
  const session = liveTranscriber
  if (session) {
    session.isCancelled = true
  }

  if (offerUndo && transcriptCandidate) {
    const recording = createPendingCanceledRecording(transcriptCandidate)
    recording.historyEntryId = createTranscriptHistoryEntry(recording.transcript, null, recording)
    pendingCanceledRecording = recording
    currentTranscriptHistoryEntryId = recording.historyEntryId
    appState.canceledRecordingAvailable = true
    scheduleCanceledRecordingDismiss()
  } else {
    clearPendingCanceledRecording()
    currentTranscriptHistoryEntryId = null
    pasteTargetBundleIdentifier = null
  }

  unregisterCancelShortcut()
  currentRecordingSessionId = null
  recordingStopRequestedAtMs = null
  speculativeCleanup = null
  appState.isListening = false
  appState.audioLevel = 0
  appState.transcriptionStatus = 'idle'
  appState.transcript = ''
  appState.interimTranscript = ''
  appState.transcriptionError = null
  appState.lastError = null
  appState.recordingStartedAt = null
  appState.recordingStoppedAt = null
  appState.recordingDurationMs = 0
  appState.recordingSizeBytes = 0
  appState.recordingMimeType = null
  appState.recordingDataUrl = null

  if (session && !session.isStopping) {
    session.isStopping = true
    await writeFile(session.stopPath, new Date().toISOString()).catch((error: unknown) => {
      appState.lastError = error instanceof Error ? error.message : 'Could not cancel live transcription.'
    })
  }

  if (pendingCanceledRecording) {
    showOverlay()
  } else {
    hideOverlay()
  }
  return broadcastState()
}

function restoreCanceledRecordingState(recording: PendingCanceledRecording): void {
  currentTranscriptHistoryEntryId =
    recording.historyEntryId ?? createTranscriptHistoryEntry(recording.transcript, null, recording)
  pasteTargetBundleIdentifier = recording.pasteTargetBundleIdentifier
  currentRecordingSessionId = null
  recordingStopRequestedAtMs = null
  speculativeCleanup = null
  appState.lastError = null
  appState.isListening = false
  appState.audioLevel = 0
  appState.transcriptionStatus = 'complete'
  appState.transcript = recording.transcript
  appState.interimTranscript = ''
  appState.transcriptionError = null
  appState.recordingStartedAt = recording.recordingStartedAt
  appState.recordingStoppedAt = recording.recordingStoppedAt
  appState.recordingDurationMs = recording.recordingDurationMs
  appState.recordingSizeBytes = recording.recordingSizeBytes
  appState.recordingMimeType = recording.recordingMimeType
  appState.recordingDataUrl = recording.recordingDataUrl
  appState.transcriptCleanupStatus = 'idle'
  appState.cleanedTranscript = ''
  appState.transcriptCleanupError = null
  appState.transcriptCleanupSource = null
  appState.transcriptCleanupEngine = null
  appState.transcriptCleanupCompletedAt = null
  appState.transcriptCleanupDurationMs = null
}

function undoCanceledRecording(): AppStateSnapshot {
  const recording = pendingCanceledRecording
  clearPendingCanceledRecording()

  if (!recording || !recording.transcript.trim()) {
    hideOverlay()
    return broadcastState()
  }

  restoreCanceledRecordingState(recording)
  restorePasteTargetFocus(recording.pasteTargetBundleIdentifier)
  showOverlay()
  void runTranscriptCleanup({ pasteOnComplete: true }).finally(() => {
    if (!appState.isListening && !appState.canceledRecordingAvailable) {
      hideOverlay()
    }
  })
  return snapshot()
}

function updateTranscriptCleanup(payload: TranscriptCleanupUpdatePayload): AppStateSnapshot {
  if (payload.status) {
    appState.transcriptCleanupStatus = payload.status
  }

  if (payload.cleanedTranscript !== undefined) {
    appState.cleanedTranscript = payload.cleanedTranscript
  }

  if (payload.error !== undefined) {
    appState.transcriptCleanupError = payload.error
  }

  if (payload.sourceTranscript !== undefined) {
    appState.transcriptCleanupSource = payload.sourceTranscript
  }

  if (payload.engine !== undefined) {
    appState.transcriptCleanupEngine = payload.engine
  }

  if (payload.completedAt !== undefined) {
    appState.transcriptCleanupCompletedAt = payload.completedAt
  }

  if (payload.durationMs !== undefined) {
    appState.transcriptCleanupDurationMs = payload.durationMs
  }

  return broadcastState()
}

function isStaleCleanupRun(runId: number, sourceTranscript: string): boolean {
  return cleanupRunCounter !== runId || appState.transcript !== sourceTranscript
}

function completeTranscriptCleanup(
  sourceTranscript: string,
  cloudResult: CloudCleanupResult,
  engine: TranscriptCleanupEngine
): TranscriptHistoryEntry | null {
  appState.transcriptCleanupStatus = 'complete'
  appState.cleanedTranscript = cloudResult.cleanedTranscript
  appState.transcriptCleanupError = null
  appState.transcriptCleanupSource = sourceTranscript
  appState.transcriptCleanupEngine = engine
  appState.transcriptCleanupCompletedAt = cloudResult.requestCompletedAt
  appState.transcriptCleanupDurationMs = cleanupDurationFromStopMs()
  return updateTranscriptHistoryEntry(historyEntryIdForSource(sourceTranscript), {
    cleanedTranscript: cloudResult.cleanedTranscript,
    cleanupStatus: 'complete',
    cleanupEngine: engine,
    cleanupError: null,
    cleanupModel: cloudResult.model,
    cleanupStartedAt: cloudResult.requestStartedAt,
    cleanupCompletedAt: cloudResult.requestCompletedAt,
    cleanupDurationMs: appState.transcriptCleanupDurationMs,
    cleanupRequestDurationMs: cloudResult.requestDurationMs
  })
}

function failTranscriptCleanup(sourceTranscript: string, message: string): TranscriptHistoryEntry | null {
  appState.transcriptCleanupStatus = 'error'
  appState.cleanedTranscript = ''
  appState.transcriptCleanupError = message
  appState.transcriptCleanupSource = sourceTranscript
  appState.transcriptCleanupEngine = null
  appState.transcriptCleanupCompletedAt = null
  appState.transcriptCleanupDurationMs = cleanupDurationFromStopMs()
  return updateTranscriptHistoryEntry(historyEntryIdForSource(sourceTranscript), {
    cleanedTranscript: '',
    cleanupStatus: 'error',
    cleanupEngine: null,
    cleanupError: message,
    cleanupCompletedAt: new Date().toISOString(),
    cleanupDurationMs: appState.transcriptCleanupDurationMs
  })
}

async function runTranscriptCleanup(options: TranscriptCleanupOptions = {}): Promise<AppStateSnapshot> {
  const sourceTranscript = appState.transcript
  if (!sourceTranscript.trim() || appState.transcriptionStatus !== 'complete') {
    return snapshot()
  }

  const runId = beginTranscriptCleanup(sourceTranscript)

  if (!convexDeploymentUrl() || !hasAuthenticatedBackend()) {
    failTranscriptCleanup(sourceTranscript, 'Sign in to clean transcripts.')
    broadcastState()
    return snapshot()
  }

  try {
    const speculativeResult = matchingSpeculativeCleanup(sourceTranscript)
    if (!speculativeResult && speculativeCleanup?.sessionId === currentRecordingSessionId) {
      speculativeCleanup = null
    }

    let cloudResult: CloudCleanupResult

    if (speculativeResult) {
      const outcome = await speculativeResult.promise
      if (speculativeCleanup === speculativeResult) {
        speculativeCleanup = null
      }

      cloudResult = outcome.ok ? outcome.result : await runCloudCleanup(sourceTranscript)
    } else {
      cloudResult = await runCloudCleanup(sourceTranscript)
    }

    if (!isStaleCleanupRun(runId, sourceTranscript)) {
      const updatedEntry = completeTranscriptCleanup(sourceTranscript, cloudResult, 'openai')
      if (updatedEntry) {
        await persistTranscriptHistoryEntry(updatedEntry)
      }
      broadcastState()
      if (options.pasteOnComplete) {
        await pasteCompletedTranscript(cloudResult.cleanedTranscript)
      }
    }
  } catch (error) {
    if (!isStaleCleanupRun(runId, sourceTranscript)) {
      const cloudFailure = error instanceof Error ? error.message : 'OpenAI cleanup failed.'
      const updatedEntry = failTranscriptCleanup(
        sourceTranscript,
        `OpenAI cleanup failed: ${cloudFailure}`
      )
      if (updatedEntry) {
        await persistTranscriptHistoryEntry(updatedEntry)
      }
      broadcastState()
    }
  }

  return snapshot()
}

async function ensureMicrophonePermission(): Promise<boolean> {
  appState.microphoneStatus = readMicrophoneStatus()

  if (process.platform === 'darwin') {
    if (appState.microphoneStatus === 'granted') {
      return true
    }

    if (appState.microphoneStatus === 'not-determined') {
      const granted = await systemPreferences.askForMediaAccess('microphone')
      appState.microphoneStatus = readMicrophoneStatus()
      return granted
    }

    appState.lastError = 'Microphone access is blocked in System Settings.'
    return false
  }

  if (process.platform === 'win32' && appState.microphoneStatus === 'denied') {
    appState.lastError = 'Microphone access is blocked in Windows privacy settings.'
    return false
  }

  return true
}

async function setListening(isListening: boolean): Promise<AppStateSnapshot> {
  if (isListening === appState.isListening) {
    return snapshot()
  }

  if (isListening) {
    if (!hasAuthenticatedBackend()) {
      appState.lastError = 'Sign in to start recording.'
      showSettingsWindow()
      return broadcastState()
    }

    const nextPasteTargetBundleIdentifier = await frontmostApplicationBundleIdentifier()

    appState.lastError = null
    resetRecordingState()
    pasteTargetBundleIdentifier = nextPasteTargetBundleIdentifier
    appState.isListening = true
    registerCancelShortcut()
    showOverlay()
    const nextState = broadcastState()
    const recordingSessionId = currentRecordingSessionId

    void startLiveTranscriber(recordingSessionId).catch((error: unknown) => {
      if (currentRecordingSessionId !== recordingSessionId || !appState.isListening) {
        return
      }

      const message = error instanceof Error ? error.message : 'Live transcription could not start.'
      appState.isListening = false
      appState.transcriptionStatus = 'error'
      appState.transcriptionError = message
      appState.lastError = message
      appState.audioLevel = 0
      unregisterCancelShortcut()
      hideOverlay()
      broadcastState()
    })

    return nextState
  }

  appState.isListening = false
  appState.audioLevel = 0
  unregisterCancelShortcut()
  if (appState.transcriptionStatus === 'recording') {
    const cleanupCandidate = currentTranscriptCandidate()
    recordingStopRequestedAtMs = Date.now()
    appState.transcriptionStatus = 'transcribing'
    startSpeculativeTranscriptCleanup(cleanupCandidate)
    appState.interimTranscript = ''
    showOverlay()
  } else if (appState.transcriptionStatus === 'starting') {
    appState.transcriptionStatus = 'idle'
    appState.recordingStartedAt = null
    hideOverlay()
  }
  await stopLiveTranscriber()
  const nextState = broadcastState()
  return nextState
}

function updateTrayMenu(): void {
  if (!tray) {
    return
  }

  const contextMenu = Menu.buildFromTemplate([
    {
      label: appState.isListening ? 'Stop listening' : 'Start listening',
      click: () => {
        void setListening(!appState.isListening)
      }
    },
    {
      label: 'Show Speakeasy',
      click: showSettingsWindow
    },
    { type: 'separator' },
    {
      label: `Shortcut: ${appState.shortcut}`,
      enabled: false
    },
    {
      label: appState.shortcutRegistered ? 'Shortcut registered' : 'Shortcut unavailable',
      enabled: false
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true
        app.quit()
      }
    }
  ])

  tray.setContextMenu(contextMenu)
}

function createTray(): void {
  tray = new Tray(createTrayImage())
  tray.setToolTip('Speakeasy')
  updateTrayMenu()
}

function registerShortcut(): void {
  appState.shortcutRegistered = globalShortcut.register(DEFAULT_SHORTCUT, () => {
    void setListening(!appState.isListening)
  })
}

function registerIpc(): void {
  ipcMain.handle('app:get-state', () => snapshot())
  ipcMain.handle('app:show-settings', () => {
    showSettingsWindow()
    return snapshot()
  })
  ipcMain.handle('app:update-launch-at-login', (_event, enabled: boolean) => {
    return updateLaunchAtLogin(enabled)
  })
  ipcMain.handle('listening:start', () => setListening(true))
  ipcMain.handle('listening:stop', () => setListening(false))
  ipcMain.handle('listening:cancel', () => cancelLiveTranscriber())
  ipcMain.handle('listening:undo-canceled', () => undoCanceledRecording())
  ipcMain.handle('listening:toggle', () => setListening(!appState.isListening))
  ipcMain.handle('permissions:request-microphone', async () => {
    appState.lastError = null
    await ensureMicrophonePermission()
    return broadcastState()
  })
  ipcMain.handle('cleanup:update-instructions', (_event, instructions: string) => {
    appState.transcriptCleanupInstructions = instructions
    return broadcastState()
  })
  ipcMain.handle('cleanup:run', () => {
    return runTranscriptCleanup()
  })
  ipcMain.handle('cleanup:update', (_event, payload: TranscriptCleanupUpdatePayload) => {
    return updateTranscriptCleanup(payload)
  })
  ipcMain.handle('auth:update-token', (_event, token: string | null) => {
    return updateAuthToken(token)
  })
  ipcMain.on('listening:capture-error', (_event, message: string) => {
    appState.lastError = message
    appState.transcriptionStatus = 'error'
    appState.transcriptionError = message
    void setListening(false)
  })
}

app.whenReady().then(() => {
  app.setName('Speakeasy')
  setDockIcon()
  const loginItemSettings = refreshLaunchAtLoginState()
  appState.cloudCleanupConfigured = Boolean(convexDeploymentUrl())
  configurePermissions()
  registerIpc()
  createTray()
  createOverlayWindow()
  registerShortcut()
  const settingsWindow = createSettingsWindow()
  if (loginItemSettings?.wasOpenedAtLogin || loginItemSettings?.wasOpenedAsHidden) {
    if (process.platform === 'darwin') {
      app.dock?.hide()
    }
  } else {
    settingsWindow.show()
    settingsWindow.focus()
  }
  broadcastState()
})

app.on('before-quit', () => {
  isQuitting = true
  void stopLiveTranscriber()
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})

app.on('activate', () => {
  if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
    return
  }

  showSettingsWindow()
})

app.on('window-all-closed', () => {
  // Keep the process alive as a background/menu bar app.
})
