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
import { readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { api } from '../../convex/_generated/api'
import type {
  AppStateSnapshot,
  MicrophoneStatus,
  TranscriptCleanupEngine,
  TranscriptHistoryEntry,
  TranscriptCleanupUpdatePayload
} from '../shared/types'

const DEFAULT_SHORTCUT = 'CommandOrControl+Shift+Space'
const OVERLAY_SIZE = 248
const BUILD_TIME_CONVEX_URL = import.meta.env.VITE_CONVEX_URL as string | undefined
const MAX_TRANSCRIPT_HISTORY = 40
const OPENAI_REALTIME_LANGUAGE = 'en-US'

let settingsWindow: BrowserWindow | null = null
let overlayWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
let liveTranscriber: LiveTranscriberSession | null = null
let cleanupRunCounter = 0
let convexClient: ConvexHttpClient | null = null
let currentTranscriptHistoryEntryId: string | null = null

const appState: AppStateSnapshot = {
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
  cloudCleanupConfigured: false,
  transcriptHistory: [],
  lastError: null,
  launchedAt: new Date().toISOString()
}

const preloadPath = join(__dirname, '../preload/index.js')
const rendererEntry = join(__dirname, '../renderer/index.html')

interface LiveTranscriberSession {
  process: ChildProcess
  eventPath: string
  stopPath: string
  audioPath: string
  poller: NodeJS.Timeout
  processedLines: number
  isStopping: boolean
  isComplete: boolean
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
}

interface TranscriptCleanupOptions {
  pasteOnComplete?: boolean
}

const DEFAULT_DICTIONARY_ENTRIES: DictionaryEntry[] = [
  { term: 'Codex', aliases: ['Kodex', 'Code X'] },
  { term: 'JSON', aliases: ['Jason'] },
  { term: 'Convex', aliases: ['Con vex'] }
]

function createTrayImage(): Electron.NativeImage {
  const svg = `
    <svg width="18" height="18" viewBox="0 0 18 18" xmlns="http://www.w3.org/2000/svg">
      <path fill="black" d="M9 2a2.6 2.6 0 0 0-2.6 2.6v4.1a2.6 2.6 0 1 0 5.2 0V4.6A2.6 2.6 0 0 0 9 2Z"/>
      <path fill="black" d="M4.75 7.65a.75.75 0 0 1 1.5 0v1.1a2.75 2.75 0 1 0 5.5 0v-1.1a.75.75 0 0 1 1.5 0v1.1a4.25 4.25 0 0 1-3.5 4.18v1.32h1.5a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1 0-1.5h1.5v-1.32a4.25 4.25 0 0 1-3.5-4.18v-1.1Z"/>
    </svg>
  `
  const image = nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
  )
  image.setTemplateImage(true)
  return image
}

function readMicrophoneStatus(): MicrophoneStatus {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    return 'unknown'
  }

  return systemPreferences.getMediaAccessStatus('microphone') as MicrophoneStatus
}

function snapshot(): AppStateSnapshot {
  appState.microphoneStatus = readMicrophoneStatus()
  return { ...appState }
}

async function loadRoute(window: BrowserWindow, route: 'settings' | 'overlay'): Promise<void> {
  const devUrl = process.env.ELECTRON_RENDERER_URL

  if (devUrl) {
    await window.loadURL(`${devUrl}/#/${route}`)
    return
  }

  await window.loadFile(rendererEntry, { hash: route })
}

function baseWebPreferences(): Electron.BrowserWindowConstructorOptions['webPreferences'] {
  return {
    preload: preloadPath,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false
  }
}

function resetRecordingState(): void {
  currentTranscriptHistoryEntryId = null
  appState.transcriptionStatus = 'recording'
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
  appState.recordingStartedAt = new Date().toISOString()
  appState.recordingStoppedAt = null
  appState.recordingDurationMs = 0
  appState.recordingSizeBytes = 0
  appState.recordingMimeType = null
  appState.recordingDataUrl = null
}

function createTranscriptHistoryEntry(rawTranscript: string): string {
  const id = randomUUID()
  const entry: TranscriptHistoryEntry = {
    id,
    rawTranscript,
    cleanedTranscript: '',
    cleanupStatus: 'idle',
    cleanupEngine: null,
    cleanupError: null,
    recordingStartedAt: appState.recordingStartedAt,
    recordingStoppedAt: appState.recordingStoppedAt,
    createdAt: new Date().toISOString()
  }

  appState.transcriptHistory = [entry, ...appState.transcriptHistory].slice(0, MAX_TRANSCRIPT_HISTORY)
  currentTranscriptHistoryEntryId = id
  return id
}

function updateTranscriptHistoryEntry(
  id: string | null,
  patch: Partial<Omit<TranscriptHistoryEntry, 'id' | 'createdAt'>>
): void {
  if (!id) {
    return
  }

  appState.transcriptHistory = appState.transcriptHistory.map((entry) =>
    entry.id === id ? { ...entry, ...patch } : entry
  )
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

function createOverlayWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: OVERLAY_SIZE,
    height: OVERLAY_SIZE,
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
    backgroundColor: '#00000000',
    webPreferences: baseWebPreferences()
  })

  window.setAlwaysOnTop(true, 'floating')
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  window.setIgnoreMouseEvents(true, { forward: true })
  window.on('closed', () => {
    overlayWindow = null
  })

  void loadRoute(window, 'overlay')
  overlayWindow = window
  return window
}

function positionOverlay(window: BrowserWindow): void {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const { workArea } = display
  const x = Math.round(workArea.x + workArea.width / 2 - OVERLAY_SIZE / 2)
  const y = Math.round(workArea.y + workArea.height - OVERLAY_SIZE - 72)

  window.setBounds({ x, y, width: OVERLAY_SIZE, height: OVERLAY_SIZE })
}

function showOverlay(): void {
  const window = overlayWindow ?? createOverlayWindow()
  positionOverlay(window)
  window.showInactive()
}

function hideOverlay(): void {
  overlayWindow?.hide()
}

function broadcastState(): AppStateSnapshot {
  const nextState = snapshot()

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

function readEnvFileValue(name: string): string | null {
  try {
    const contents = readFileSync(join(app.getAppPath(), '.env.local'), 'utf8')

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

function convexDeploymentUrl(): string | null {
  const fromProcess = process.env.VITE_CONVEX_URL?.trim()
  if (fromProcess) {
    return fromProcess
  }

  const fromBuild = BUILD_TIME_CONVEX_URL?.trim()
  if (fromBuild) {
    return fromBuild
  }

  return readEnvFileValue('VITE_CONVEX_URL')
}

function openAIAPIKey(): string | null {
  const fromProcess = process.env.OPENAI_API_KEY?.trim()
  if (fromProcess) {
    return fromProcess
  }

  return readEnvFileValue('OPENAI_API_KEY')
}

function getConvexClient(): ConvexHttpClient {
  const deploymentUrl = convexDeploymentUrl()

  if (!deploymentUrl) {
    throw new Error('VITE_CONVEX_URL is not configured for OpenAI cleanup.')
  }

  if (!convexClient || convexClient.url !== deploymentUrl) {
    convexClient = new ConvexHttpClient(deploymentUrl)
  }

  return convexClient
}

function cleanupContext(): string {
  return 'Speakeasy desktop dictation cleanup.'
}

async function runCloudCleanup(transcript: string): Promise<CloudCleanupResult> {
  const client = getConvexClient()
  return await client.action(api.cleanup.cleanTranscript, {
    transcript,
    instructions: appState.transcriptCleanupInstructions.trim() || undefined,
    dictionaryEntries: DEFAULT_DICTIONARY_ENTRIES,
    context: cleanupContext()
  })
}

async function pasteTextToFocusedApp(text: string): Promise<void> {
  if (!text.trim()) {
    return
  }

  clipboard.writeText(text)

  if (process.platform !== 'darwin') {
    return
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
    await pasteTextToFocusedApp(cleanedTranscript)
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
  apiKeyPath: string
}> {
  const sessionDirectory = join(app.getPath('userData'), 'live-transcriptions', randomUUID())
  await mkdir(sessionDirectory, { recursive: true })

  return {
    sessionDirectory,
    eventPath: join(sessionDirectory, 'events.jsonl'),
    stopPath: join(sessionDirectory, 'stop'),
    audioPath: join(sessionDirectory, 'recording.wav'),
    apiKeyPath: join(sessionDirectory, 'openai-api-key')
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
        createTranscriptHistoryEntry(appState.transcript)
      }
      hideOverlay()
      broadcastState()
      void runTranscriptCleanup({ pasteOnComplete: true })
      break
    }

    case 'error':
      appState.audioLevel = 0
      appState.transcriptionStatus = 'error'
      appState.transcriptionError = event.error ?? 'Live transcription failed.'
      appState.lastError = appState.transcriptionError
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

async function startLiveTranscriber(): Promise<void> {
  await stopLiveTranscriber()

  const apiKey = openAIAPIKey()
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not configured for realtime transcription.')
  }

  const { eventPath, stopPath, audioPath, apiKeyPath } = await createLiveSessionPaths()
  await writeFile(eventPath, '')
  await writeFile(apiKeyPath, apiKey, { encoding: 'utf8', mode: 0o600 })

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
      apiKeyPath
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )

  const session: LiveTranscriberSession = {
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
    isComplete: false
  }
  liveTranscriber = session

  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  child.on('error', (error) => {
    clearInterval(session.poller)
    void rm(apiKeyPath, { force: true })
    if (liveTranscriber === session) {
      liveTranscriber = null
    }
    appState.transcriptionStatus = 'error'
    appState.transcriptionError = error.message
    appState.lastError = error.message
    broadcastState()
  })
  child.on('close', (code) => {
    clearInterval(session.poller)
    void rm(apiKeyPath, { force: true })
    void pollLiveTranscriberEvents(session).finally(() => {
      if (liveTranscriber === session) {
        liveTranscriber = null
      }

      if (!session.isComplete && appState.transcriptionStatus !== 'error') {
        appState.audioLevel = 0
        appState.isListening = false
        appState.transcriptionStatus = appState.transcript ? 'complete' : 'error'
        appState.transcriptionError = appState.transcript
          ? null
          : stderr.trim() || `Speech helper exited before completing, code ${code}.`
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

  return broadcastState()
}

function isStaleCleanupRun(runId: number, sourceTranscript: string): boolean {
  return cleanupRunCounter !== runId || appState.transcript !== sourceTranscript
}

function completeTranscriptCleanup(
  sourceTranscript: string,
  cleanedTranscript: string,
  engine: TranscriptCleanupEngine
): void {
  appState.transcriptCleanupStatus = 'complete'
  appState.cleanedTranscript = cleanedTranscript
  appState.transcriptCleanupError = null
  appState.transcriptCleanupSource = sourceTranscript
  appState.transcriptCleanupEngine = engine
  appState.transcriptCleanupCompletedAt = new Date().toISOString()
  updateTranscriptHistoryEntry(historyEntryIdForSource(sourceTranscript), {
    cleanedTranscript,
    cleanupStatus: 'complete',
    cleanupEngine: engine,
    cleanupError: null
  })
}

function failTranscriptCleanup(sourceTranscript: string, message: string): void {
  appState.transcriptCleanupStatus = 'error'
  appState.cleanedTranscript = ''
  appState.transcriptCleanupError = message
  appState.transcriptCleanupSource = sourceTranscript
  appState.transcriptCleanupEngine = null
  appState.transcriptCleanupCompletedAt = null
  updateTranscriptHistoryEntry(historyEntryIdForSource(sourceTranscript), {
    cleanedTranscript: '',
    cleanupStatus: 'error',
    cleanupEngine: null,
    cleanupError: message
  })
}

async function runTranscriptCleanup(options: TranscriptCleanupOptions = {}): Promise<AppStateSnapshot> {
  const sourceTranscript = appState.transcript
  if (!sourceTranscript.trim() || appState.transcriptionStatus !== 'complete') {
    return snapshot()
  }

  const runId = cleanupRunCounter + 1
  cleanupRunCounter = runId
  appState.cloudCleanupConfigured = Boolean(convexDeploymentUrl())
  appState.transcriptCleanupStatus = 'cleaning'
  appState.cleanedTranscript = ''
  appState.transcriptCleanupError = null
  appState.transcriptCleanupSource = sourceTranscript
  appState.transcriptCleanupEngine = null
  appState.transcriptCleanupCompletedAt = null
  updateTranscriptHistoryEntry(historyEntryIdForSource(sourceTranscript), {
    cleanupStatus: 'cleaning',
    cleanupEngine: null,
    cleanupError: null
  })
  broadcastState()

  if (!convexDeploymentUrl()) {
    failTranscriptCleanup(sourceTranscript, 'OpenAI cleanup is not configured.')
    broadcastState()
    return snapshot()
  }

  try {
    const cloudResult = await runCloudCleanup(sourceTranscript)
    if (!isStaleCleanupRun(runId, sourceTranscript)) {
      completeTranscriptCleanup(sourceTranscript, cloudResult.cleanedTranscript, 'openai')
      broadcastState()
      if (options.pasteOnComplete) {
        await pasteCompletedTranscript(cloudResult.cleanedTranscript)
      }
    }
  } catch (error) {
    if (!isStaleCleanupRun(runId, sourceTranscript)) {
      const cloudFailure = error instanceof Error ? error.message : 'OpenAI cleanup failed.'
      failTranscriptCleanup(sourceTranscript, `OpenAI cleanup failed: ${cloudFailure}`)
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
    appState.lastError = null
    resetRecordingState()
    appState.isListening = true
    showOverlay()
    const nextState = broadcastState()

    void startLiveTranscriber().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'Live transcription could not start.'
      appState.isListening = false
      appState.transcriptionStatus = 'error'
      appState.transcriptionError = message
      appState.lastError = message
      appState.audioLevel = 0
      hideOverlay()
      broadcastState()
    })

    return nextState
  }

  appState.isListening = false
  appState.audioLevel = 0
  if (appState.transcriptionStatus === 'recording') {
    appState.transcriptionStatus = 'transcribing'
    appState.interimTranscript = ''
  }
  await stopLiveTranscriber()
  const nextState = broadcastState()
  hideOverlay()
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
  tray.on('click', showSettingsWindow)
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
  ipcMain.handle('listening:start', () => setListening(true))
  ipcMain.handle('listening:stop', () => setListening(false))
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
  ipcMain.on('listening:capture-error', (_event, message: string) => {
    appState.lastError = message
    appState.transcriptionStatus = 'error'
    appState.transcriptionError = message
    void setListening(false)
  })
}

app.whenReady().then(() => {
  app.setName('Speakeasy')
  appState.cloudCleanupConfigured = Boolean(convexDeploymentUrl())
  configurePermissions()
  registerIpc()
  createTray()
  createOverlayWindow()
  registerShortcut()
  showSettingsWindow()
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
  showSettingsWindow()
})

app.on('window-all-closed', () => {
  // Keep the process alive as a background/menu bar app.
})
