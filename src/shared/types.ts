export type MicrophoneStatus =
  | 'not-determined'
  | 'granted'
  | 'denied'
  | 'restricted'
  | 'unknown'
  | 'unsupported'

export type TranscriptionStatus =
  | 'idle'
  | 'recording'
  | 'transcribing'
  | 'complete'
  | 'unsupported'
  | 'error'

export type TranscriptCleanupStatus =
  | 'idle'
  | 'cleaning'
  | 'complete'
  | 'error'

export type TranscriptCleanupEngine = 'openai'

export interface TranscriptHistoryEntry {
  id: string
  rawTranscript: string
  cleanedTranscript: string
  cleanupStatus: TranscriptCleanupStatus
  cleanupEngine: TranscriptCleanupEngine | null
  cleanupError: string | null
  recordingStartedAt: string | null
  recordingStoppedAt: string | null
  createdAt: string
}

export interface AppStateSnapshot {
  isListening: boolean
  shortcut: string
  shortcutRegistered: boolean
  microphoneStatus: MicrophoneStatus
  audioLevel: number
  transcriptionStatus: TranscriptionStatus
  transcript: string
  interimTranscript: string
  transcriptionError: string | null
  recordingStartedAt: string | null
  recordingStoppedAt: string | null
  recordingDurationMs: number
  recordingSizeBytes: number
  recordingMimeType: string | null
  recordingDataUrl: string | null
  transcriptCleanupStatus: TranscriptCleanupStatus
  cleanedTranscript: string
  transcriptCleanupError: string | null
  transcriptCleanupInstructions: string
  transcriptCleanupSource: string | null
  transcriptCleanupEngine: TranscriptCleanupEngine | null
  transcriptCleanupCompletedAt: string | null
  cloudCleanupConfigured: boolean
  transcriptHistory: TranscriptHistoryEntry[]
  lastError: string | null
  launchedAt: string
}

export interface TranscriptionUpdatePayload {
  status?: TranscriptionStatus
  transcript?: string
  interimTranscript?: string
  error?: string | null
}

export interface RecordingCompletedPayload {
  transcript: string
  transcriptionSupported: boolean
  recordingStartedAt: string
  recordingStoppedAt: string
  recordingDurationMs: number
  recordingSizeBytes: number
  recordingMimeType: string | null
  recordingDataUrl: string | null
}

export interface TranscriptCleanupUpdatePayload {
  status?: TranscriptCleanupStatus
  cleanedTranscript?: string
  error?: string | null
  sourceTranscript?: string | null
  engine?: TranscriptCleanupEngine | null
  completedAt?: string | null
}

export interface SpeakeasyBridge {
  getState: () => Promise<AppStateSnapshot>
  showSettings: () => Promise<AppStateSnapshot>
  startListening: () => Promise<AppStateSnapshot>
  stopListening: () => Promise<AppStateSnapshot>
  toggleListening: () => Promise<AppStateSnapshot>
  requestMicrophonePermission: () => Promise<AppStateSnapshot>
  updateTranscriptCleanupInstructions: (instructions: string) => Promise<AppStateSnapshot>
  runTranscriptCleanup: () => Promise<AppStateSnapshot>
  updateTranscriptCleanup: (payload: TranscriptCleanupUpdatePayload) => Promise<AppStateSnapshot>
  reportCaptureError: (message: string) => void
  onStateChanged: (callback: (state: AppStateSnapshot) => void) => () => void
}
