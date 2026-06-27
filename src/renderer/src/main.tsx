import React from 'react'
import ReactDOM from 'react-dom/client'
import { ClerkProvider, SignIn, UserButton, useAuth, useClerk } from '@clerk/react'
import { CheckCircle2, Loader2, Mic, Undo2, XCircle } from 'lucide-react'
import type { AppStateSnapshot, TranscriptHistoryEntry } from '../../shared/types'
import './styles.css'

const clerkPublishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined
const convexUrl = import.meta.env.VITE_CONVEX_URL as string | undefined

declare global {
  interface Window {
    speakeasy: import('../../shared/types').SpeakeasyBridge
  }
}

const fallbackState: AppStateSnapshot = {
  authStatus: 'loading',
  authUser: null,
  authError: null,
  authErrorCode: null,
  isListening: false,
  shortcut: 'CommandOrControl+Shift+Space',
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

function getRoute(): 'settings' | 'overlay' {
  return window.location.hash.replace(/^#\/?/, '') === 'overlay' ? 'overlay' : 'settings'
}

function useRoute(): 'settings' | 'overlay' {
  const [route, setRoute] = React.useState(getRoute)

  React.useEffect(() => {
    const onHashChange = (): void => setRoute(getRoute())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  return route
}

function useAppState(): {
  state: AppStateSnapshot
  requestMicrophonePermission: () => Promise<void>
  stopListening: () => Promise<void>
  cancelListening: () => Promise<void>
  undoCanceledRecording: () => Promise<void>
  toggleListening: () => Promise<void>
  updateLaunchAtLogin: (enabled: boolean) => Promise<void>
} {
  const [state, setState] = React.useState<AppStateSnapshot>(fallbackState)

  const refresh = React.useCallback(async () => {
    setState(await window.speakeasy.getState())
  }, [])

  const requestMicrophonePermission = React.useCallback(async () => {
    setState(await window.speakeasy.requestMicrophonePermission())
  }, [])

  const stopListening = React.useCallback(async () => {
    setState(await window.speakeasy.stopListening())
  }, [])

  const cancelListening = React.useCallback(async () => {
    setState(await window.speakeasy.cancelListening())
  }, [])

  const undoCanceledRecording = React.useCallback(async () => {
    setState(await window.speakeasy.undoCanceledRecording())
  }, [])

  const toggleListening = React.useCallback(async () => {
    setState(await window.speakeasy.toggleListening())
  }, [])

  const updateLaunchAtLogin = React.useCallback(async (enabled: boolean) => {
    setState(await window.speakeasy.updateLaunchAtLogin(enabled))
  }, [])

  React.useEffect(() => {
    void refresh()
    return window.speakeasy.onStateChanged(setState)
  }, [refresh])

  return {
    state,
    requestMicrophonePermission,
    stopListening,
    cancelListening,
    undoCanceledRecording,
    toggleListening,
    updateLaunchAtLogin
  }
}

function MainProcessAuthSync(): null {
  const { getToken, isLoaded, isSignedIn, userId } = useAuth()
  const { signOut } = useClerk()

  React.useEffect(() => {
    let cancelled = false
    let signingOutMissingConvexUser = false

    async function maybeSignOutMissingConvexUser(state: AppStateSnapshot): Promise<void> {
      if (
        state.authErrorCode !== 'convex-user-not-provisioned' ||
        signingOutMissingConvexUser
      ) {
        return
      }

      signingOutMissingConvexUser = true
      await signOut()

      if (!cancelled) {
        await window.speakeasy.updateAuthToken(null)
      }
    }

    async function syncAuthToken(forceRefreshToken: boolean): Promise<void> {
      if (!isLoaded) {
        return
      }

      if (!isSignedIn) {
        await window.speakeasy.updateAuthToken(null)
        return
      }

      const token = await getToken({ template: 'convex', skipCache: forceRefreshToken })

      if (!cancelled) {
        const nextState = await window.speakeasy.updateAuthToken(token)
        await maybeSignOutMissingConvexUser(nextState)
      }
    }

    void syncAuthToken(false).catch(() => {
      if (!cancelled) {
        void window.speakeasy.updateAuthToken(null)
      }
    })

    const interval = isSignedIn
      ? window.setInterval(() => {
          void syncAuthToken(true).catch(() => {
            if (!cancelled) {
              void window.speakeasy.updateAuthToken(null)
            }
          })
        }, 4 * 60 * 1000)
      : null

    return () => {
      cancelled = true
      if (interval !== null) {
        window.clearInterval(interval)
      }
    }
  }, [getToken, isLoaded, isSignedIn, signOut, userId])

  return null
}

function liveTranscriptText(state: AppStateSnapshot): string {
  if (state.interimTranscript) {
    return state.interimTranscript
  }

  if (state.transcript) {
    return state.transcript
  }

  return ''
}

function liveStatusText(state: AppStateSnapshot): string {
  if (state.canceledRecordingAvailable) {
    return 'Transcription cancelled'
  }

  if (state.isListening && state.transcriptionStatus === 'starting') {
    return 'Starting'
  }

  if (state.isListening) {
    return 'Listening'
  }

  if (state.transcriptionStatus === 'transcribing') {
    return 'Finalizing'
  }

  if (state.transcriptCleanupStatus === 'cleaning') {
    return 'Cleaning'
  }

  return 'Ready'
}

function isProcessingTranscript(state: AppStateSnapshot): boolean {
  return (
    state.transcriptionStatus === 'transcribing' ||
    state.transcriptCleanupStatus === 'cleaning'
  )
}

function cleanupEngineLabel(entry: TranscriptHistoryEntry): string {
  if (entry.cleanupStatus === 'cleaning') {
    return 'Cleaning'
  }

  if (entry.cleanupStatus === 'error') {
    return 'Failed'
  }

  if (entry.cleanupEngine === 'openai') {
    return 'OpenAI'
  }

  return 'Pending'
}

function formatHistoryTime(entry: TranscriptHistoryEntry): string {
  const value = entry.recordingStoppedAt ?? entry.createdAt
  const date = new Date(value)

  if (Number.isNaN(date.getTime())) {
    return ''
  }

  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit'
  }).format(date)
}

function formatDuration(value: number | null | undefined): string {
  if (value === null || value === undefined || value <= 0) {
    return ''
  }

  if (value >= 1000) {
    const seconds = value / 1000
    return `${new Intl.NumberFormat(undefined, {
      maximumFractionDigits: seconds < 10 ? 1 : 0
    }).format(seconds)} s`
  }

  return `${new Intl.NumberFormat().format(Math.round(value))} ms`
}

function AuthLoadingScreen(): JSX.Element {
  return (
    <main className="auth-shell">
      <section className="auth-copy" aria-label="Speakeasy">
        <p className="eyebrow">Speakeasy</p>
        <h1>Signing in</h1>
      </section>
      <section className="auth-panel" aria-label="Authentication loading">
        <Loader2 size={24} />
      </section>
    </main>
  )
}

function MissingConfigurationScreen({
  missing
}: {
  missing: string[]
}): JSX.Element {
  return (
    <main className="auth-shell">
      <section className="auth-copy" aria-label="Speakeasy">
        <p className="eyebrow">Speakeasy</p>
        <h1>Auth setup required</h1>
      </section>
      <section className="auth-panel config-panel" aria-label="Missing configuration">
        <h2>Missing environment</h2>
        <ul>
          {missing.map((name) => (
            <li key={name}>{name}</li>
          ))}
        </ul>
      </section>
    </main>
  )
}

function AuthScreen(): JSX.Element {
  const redirectUrl = window.location.href

  return (
    <main className="clerk-auth-root" aria-label="Authentication">
      <SignIn fallbackRedirectUrl={redirectUrl} forceRedirectUrl={redirectUrl} oauthFlow="popup" />
    </main>
  )
}

function BackendAuthIssue(): JSX.Element {
  const { state } = useAppState()

  return (
    <main className="auth-shell">
      <section className="auth-copy" aria-label="Speakeasy">
        <p className="eyebrow">Speakeasy</p>
        <h1>Convex auth blocked</h1>
      </section>
      <section className="auth-panel config-panel" aria-label="Convex authentication issue">
        <h2>Check Clerk Convex setup</h2>
        <p>
          {state.authError ??
            'Clerk is signed in, but Convex has not accepted the session token yet.'}
        </p>
      </section>
    </main>
  )
}

function SettingsRoute(): JSX.Element {
  const clerkAuth = useAuth()
  const { state } = useAppState()

  if (!clerkAuth.isLoaded || state.authStatus === 'loading') {
    return <AuthLoadingScreen />
  }

  if (!clerkAuth.isSignedIn) {
    return <AuthScreen />
  }

  if (state.authStatus !== 'authenticated') {
    return <BackendAuthIssue />
  }

  return <MainWindow />
}

function MainWindow(): JSX.Element {
  const {
    state,
    requestMicrophonePermission,
    toggleListening,
    undoCanceledRecording,
    updateLaunchAtLogin
  } = useAppState()
  const liveText = liveTranscriptText(state)
  const transcriptHistory = state.transcriptHistory ?? []
  const isProcessing = isProcessingTranscript(state)
  const microphoneBlocked =
    state.microphoneStatus === 'denied' || state.microphoneStatus === 'restricted'
  const canRequestMicrophone = state.microphoneStatus !== 'granted'
  const launchAtLoginRequiresApproval = state.launchAtLoginStatus === 'requires-approval'
  const launchAtLoginSupported = state.launchAtLoginStatus !== 'unsupported'
  const liveCardClassName = [
    'live-card',
    state.isListening ? 'recording' : null,
    isProcessing ? 'processing' : null,
    state.canceledRecordingAvailable ? 'canceled' : null
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <main className="app-shell">
      <section className="live-stage" aria-label="Live raw transcription">
        <header className="topbar">
          <div>
            <p className="eyebrow">Speakeasy</p>
            <h1>Live raw transcription</h1>
          </div>
          <div className="topbar-actions">
            <UserButton
              appearance={{
                variables: { colorPrimary: '#111316', borderRadius: '8px' }
              }}
            />
            <label className="toggle-control">
              <input
                type="checkbox"
                checked={state.launchAtLogin}
                disabled={!launchAtLoginSupported}
                onChange={(event) => void updateLaunchAtLogin(event.currentTarget.checked)}
              />
              <span>Open at login</span>
            </label>
            {canRequestMicrophone ? (
              <button className="secondary" onClick={() => void requestMicrophonePermission()}>
                <Mic size={16} />
                <span>Allow microphone</span>
              </button>
            ) : null}
            <button
              className={state.isListening ? 'primary danger' : 'primary'}
              onClick={() => void toggleListening()}
            >
              {state.isListening ? <XCircle size={18} /> : <Mic size={18} />}
              <span>{state.isListening ? 'Stop' : 'Start'}</span>
            </button>
          </div>
        </header>

        {state.lastError ||
        state.transcriptionError ||
        microphoneBlocked ||
        launchAtLoginRequiresApproval ? (
          <section className="alert-row" role="alert">
            <XCircle size={18} />
            <span>
              {state.lastError ??
                state.transcriptionError ??
                (microphoneBlocked
                  ? 'Microphone access is blocked in System Settings.'
                  : 'Open at login requires approval in System Settings.')}
            </span>
          </section>
        ) : null}

        <section className={liveCardClassName}>
          <div className="live-card-header">
            <div className="status-cluster">
              {isProcessing ? (
                <Loader2 className="status-spinner" size={14} />
              ) : (
                <span className={`status-dot ${state.isListening ? 'active' : ''}`} />
              )}
              {isProcessing ? null : <span>{liveStatusText(state)}</span>}
            </div>
            <span className="shortcut-label">{state.shortcut}</span>
          </div>
          {state.canceledRecordingAvailable ? (
            <div className="live-cancelled">
              <span>Transcription cancelled</span>
              <button
                className="secondary"
                type="button"
                onClick={() => void undoCanceledRecording()}
              >
                <Undo2 size={16} />
                <span>Undo</span>
              </button>
            </div>
          ) : (
            <div className={liveText ? 'live-transcript' : 'live-empty'}>
              {liveText || 'Start listening to see raw words here as you speak.'}
            </div>
          )}
        </section>

        <section className="history-section" aria-label="Transcription history">
          <div className="section-heading">
            <div>
              <p className="eyebrow">History</p>
              <h2>Recent transcriptions</h2>
            </div>
            <span>{transcriptHistory.length}</span>
          </div>

          {transcriptHistory.length > 0 ? (
            <div className="history-list">
              {transcriptHistory.map((entry) => (
                <HistoryItem key={entry.id} entry={entry} />
              ))}
            </div>
          ) : (
            <div className="history-empty">
              Completed recordings will appear here with both raw and cleaned text.
            </div>
          )}
        </section>
      </section>
    </main>
  )
}

function HistoryItem({ entry }: { entry: TranscriptHistoryEntry }): JSX.Element {
  const cleanedText =
    entry.cleanupError || entry.cleanedTranscript || 'Cleaned transcript pending.'
  const stepMetrics = [
    { label: 'Recording', value: formatDuration(entry.recordingDurationMs) },
    { label: 'Finalize', value: formatDuration(entry.transcriptionFinalizationDurationMs) },
    { label: 'Cleanup API', value: formatDuration(entry.cleanupRequestDurationMs) },
    { label: 'Stop to clean', value: formatDuration(entry.cleanupDurationMs) }
  ].filter((metric) => metric.value)

  return (
    <article className="history-item">
      <header className="history-item-header">
        <span>{formatHistoryTime(entry)}</span>
        <div className="history-meta">
          {entry.cleanupModel ? (
            <span className="history-model">{entry.cleanupModel}</span>
          ) : null}
          <span className={`history-engine ${entry.cleanupStatus}`}>
            {entry.cleanupStatus === 'cleaning' ? (
              <Loader2 size={13} />
            ) : entry.cleanupStatus === 'error' ? (
              <XCircle size={13} />
            ) : (
              <CheckCircle2 size={13} />
            )}
            {entry.cleanupStatus === 'cleaning' ? null : cleanupEngineLabel(entry)}
          </span>
        </div>
      </header>
      {stepMetrics.length > 0 ? (
        <dl className="history-steps">
          {stepMetrics.map((metric) => (
            <div key={metric.label}>
              <dt>{metric.label}</dt>
              <dd>{metric.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="history-columns">
        <section>
          <h3>Raw</h3>
          <p>{entry.rawTranscript}</p>
        </section>
        <section>
          <h3>Clean</h3>
          {entry.cleanupStatus === 'cleaning' ? (
            <p className="history-clean-loading" aria-label="Loading">
              <Loader2 size={16} />
            </p>
          ) : (
            <p>{cleanedText}</p>
          )}
        </section>
      </div>
    </article>
  )
}

function OverlayWidget(): JSX.Element {
  const { state, undoCanceledRecording } = useAppState()
  const isStarting = state.isListening && state.transcriptionStatus === 'starting'
  const isRecording = state.isListening && state.transcriptionStatus === 'recording'
  const isProcessing = isProcessingTranscript(state)
  const audioLevel = isRecording ? state.audioLevel : 0
  const noiseGate = 0.06
  const displayLevel = audioLevel > noiseGate ? Math.min(1, (audioLevel - noiseGate) / 0.7) : 0
  const idleBarHeight = 8
  const activeLevels = [0.24, 0.5, 0.36, 0.68, 0.44, 0.74, 0.4, 0.62]
  const statusLabel = isStarting ? 'Starting' : 'REC'
  const pillClassName = [
    'recording-pill',
    isStarting ? 'starting' : null,
    isRecording ? 'recording' : null,
    displayLevel > 0 ? 'active' : null
  ]
    .filter(Boolean)
    .join(' ')

  if (state.canceledRecordingAvailable) {
    return (
      <main className="overlay-root" aria-label="Canceled recording">
        <div className="overlay-card canceled-card">
          <span className="overlay-card-label">Transcription cancelled</span>
          <button
            className="overlay-undo-button"
            type="button"
            aria-label="Undo cancelled transcription"
            title="Undo"
            onClick={() => void undoCanceledRecording()}
          >
            <Undo2 size={14} strokeWidth={2.4} />
            <span>Undo</span>
          </button>
        </div>
      </main>
    )
  }

  if (isProcessing) {
    return (
      <main className="overlay-root" aria-label="Loading">
        <div className="overlay-card processing-card" role="status" aria-label="Loading">
          <Loader2 size={15} />
        </div>
      </main>
    )
  }

  if (!isStarting && !isRecording) {
    return <main className="overlay-root" aria-hidden="true" />
  }

  return (
    <main className="overlay-root" aria-label={isRecording ? 'Recording' : 'Starting microphone'}>
      <div className={pillClassName}>
        <span className="pill-status-dot" aria-hidden="true" />
        <span className="pill-status-label">{statusLabel}</span>
        <div className="pill-waveform" aria-hidden="true">
          {activeLevels.map((activeLevel, index) => (
            <i
              key={`${activeLevel}-${index}`}
              style={
                {
                  '--base-height': `${idleBarHeight}px`,
                  '--active-height': `${5 + Math.min(1, activeLevel + displayLevel * (0.5 + (index % 4) * 0.18)) * 12}px`,
                  '--delay': `${index * -46}ms`
                } as React.CSSProperties
              }
            />
          ))}
        </div>
      </div>
    </main>
  )
}

function App(): JSX.Element {
  const route = useRoute()

  if (route === 'overlay') {
    return <OverlayWidget />
  }

  const missing = [
    clerkPublishableKey ? null : 'VITE_CLERK_PUBLISHABLE_KEY',
    convexUrl ? null : 'VITE_CONVEX_URL'
  ].filter((value): value is string => value !== null)

  if (!clerkPublishableKey || !convexUrl) {
    return <MissingConfigurationScreen missing={missing} />
  }

  return (
    <ClerkProvider publishableKey={clerkPublishableKey}>
      <MainProcessAuthSync />
      <SettingsRoute />
    </ClerkProvider>
  )
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(<App />)
