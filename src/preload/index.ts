import { contextBridge, ipcRenderer } from 'electron'
import type { AppStateSnapshot, SpeakeasyBridge } from '../shared/types'

const invokeState = (channel: string): Promise<AppStateSnapshot> => ipcRenderer.invoke(channel)

const bridge: SpeakeasyBridge = {
  getState: () => invokeState('app:get-state'),
  showSettings: () => invokeState('app:show-settings'),
  startListening: () => invokeState('listening:start'),
  stopListening: () => invokeState('listening:stop'),
  cancelListening: () => invokeState('listening:cancel'),
  undoCanceledRecording: () => invokeState('listening:undo-canceled'),
  toggleListening: () => invokeState('listening:toggle'),
  requestMicrophonePermission: () => invokeState('permissions:request-microphone'),
  updateLaunchAtLogin: (enabled) => ipcRenderer.invoke('app:update-launch-at-login', enabled),
  updateTranscriptCleanupInstructions: (instructions) =>
    ipcRenderer.invoke('cleanup:update-instructions', instructions),
  runTranscriptCleanup: () => ipcRenderer.invoke('cleanup:run'),
  updateTranscriptCleanup: (payload) => ipcRenderer.invoke('cleanup:update', payload),
  updateAuthToken: (token) => ipcRenderer.invoke('auth:update-token', token),
  reportCaptureError: (message) => ipcRenderer.send('listening:capture-error', message),
  onStateChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, state: AppStateSnapshot): void => {
      callback(state)
    }

    ipcRenderer.on('app:state-changed', listener)
    return () => ipcRenderer.removeListener('app:state-changed', listener)
  }
}

contextBridge.exposeInMainWorld('speakeasy', bridge)
