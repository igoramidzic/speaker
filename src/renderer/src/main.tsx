import React from 'react'
import ReactDOM from 'react-dom/client'
import { CheckCircle2, Loader2, Mic, XCircle } from 'lucide-react'
import type { AppStateSnapshot, TranscriptHistoryEntry } from '../../shared/types'
import './styles.css'

declare global {
  interface Window {
    speakeasy: import('../../shared/types').SpeakeasyBridge
  }
}

const fallbackState: AppStateSnapshot = {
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
  cloudCleanupConfigured: false,
  transcriptHistory: [],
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
  toggleListening: () => Promise<void>
} {
  const [state, setState] = React.useState<AppStateSnapshot>(fallbackState)

  const refresh = React.useCallback(async () => {
    setState(await window.speakeasy.getState())
  }, [])

  const requestMicrophonePermission = React.useCallback(async () => {
    setState(await window.speakeasy.requestMicrophonePermission())
  }, [])

  const toggleListening = React.useCallback(async () => {
    setState(await window.speakeasy.toggleListening())
  }, [])

  React.useEffect(() => {
    void refresh()
    return window.speakeasy.onStateChanged(setState)
  }, [refresh])

  return { state, requestMicrophonePermission, toggleListening }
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

function MainWindow(): JSX.Element {
  const { state, requestMicrophonePermission, toggleListening } = useAppState()
  const liveText = liveTranscriptText(state)
  const transcriptHistory = state.transcriptHistory ?? []
  const microphoneBlocked =
    state.microphoneStatus === 'denied' || state.microphoneStatus === 'restricted'
  const canRequestMicrophone = state.microphoneStatus !== 'granted'

  return (
    <main className="app-shell">
      <section className="live-stage" aria-label="Live raw transcription">
        <header className="topbar">
          <div>
            <p className="eyebrow">Speakeasy</p>
            <h1>Live raw transcription</h1>
          </div>
          <div className="topbar-actions">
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

        {state.lastError || state.transcriptionError || microphoneBlocked ? (
          <section className="alert-row" role="alert">
            <XCircle size={18} />
            <span>
              {state.lastError ??
                state.transcriptionError ??
                'Microphone access is blocked in System Settings.'}
            </span>
          </section>
        ) : null}

        <section className={`live-card ${state.isListening ? 'recording' : ''}`}>
          <div className="live-card-header">
            <div className="status-cluster">
              <span className={`status-dot ${state.isListening ? 'active' : ''}`} />
              <span>{liveStatusText(state)}</span>
            </div>
            <span className="shortcut-label">{state.shortcut}</span>
          </div>
          <div className={liveText ? 'live-transcript' : 'live-empty'}>
            {liveText || 'Start listening to see raw words here as you speak.'}
          </div>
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
    entry.cleanupStatus === 'cleaning'
      ? 'Cleaning transcript...'
      : entry.cleanupError || entry.cleanedTranscript || 'Cleaned transcript pending.'

  return (
    <article className="history-item">
      <header className="history-item-header">
        <span>{formatHistoryTime(entry)}</span>
        <span className={`history-engine ${entry.cleanupStatus}`}>
          {entry.cleanupStatus === 'cleaning' ? (
            <Loader2 size={13} />
          ) : entry.cleanupStatus === 'error' ? (
            <XCircle size={13} />
          ) : (
            <CheckCircle2 size={13} />
          )}
          {cleanupEngineLabel(entry)}
        </span>
      </header>
      <div className="history-columns">
        <section>
          <h3>Raw</h3>
          <p>{entry.rawTranscript}</p>
        </section>
        <section>
          <h3>Clean</h3>
          <p>{cleanedText}</p>
        </section>
      </div>
    </article>
  )
}

function OverlayWidget(): JSX.Element {
  const { state } = useAppState()
  const audioLevel = state.isListening ? state.audioLevel : 0
  const meterScale = 0.85 + audioLevel * 0.35

  return (
    <main className="overlay-root" aria-label="Listening status">
      <div className="pulse-field" style={{ '--meter-scale': meterScale } as React.CSSProperties}>
        <div className="pulse-ring ring-one" />
        <div className="pulse-ring ring-two" />
        <div className="listen-core">
          <Mic size={34} strokeWidth={2.2} />
          <span>{state.isListening ? 'Listening' : 'Ready'}</span>
        </div>
        <div className="audio-bars" aria-hidden="true">
          <i style={{ '--level': 0.42 + audioLevel } as React.CSSProperties} />
          <i style={{ '--level': 0.64 + audioLevel * 0.8 } as React.CSSProperties} />
          <i style={{ '--level': 0.5 + audioLevel * 1.1 } as React.CSSProperties} />
          <i style={{ '--level': 0.76 + audioLevel * 0.6 } as React.CSSProperties} />
        </div>
      </div>
    </main>
  )
}

function App(): JSX.Element {
  return useRoute() === 'overlay' ? <OverlayWidget /> : <MainWindow />
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(<App />)
