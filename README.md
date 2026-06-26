# Speakeasy

Speakeasy is scaffolded as an Electron + React + TypeScript macOS app.

## Why this stack

Electron is the fastest path for this product shape:

- Background app behavior through Electron's tray/menu bar APIs.
- A global keyboard shortcut from the main process.
- A frameless transparent always-on-top widget for listening feedback.
- A full React settings window for login, account, and configuration work.
- Convex provides the backend action for LLM transcript cleanup.

Native Swift would produce a smaller and more native app, but it raises the cost of building the settings/login UI and integrating a TypeScript-first Convex frontend. Tauri is lighter than Electron, but global shortcut, overlay, and mic behavior are less direct for this specific macOS-first scaffold.

## Commands

```bash
pnpm install
pnpm exec convex dev
pnpm dev
pnpm build
pnpm package
```

## Convex and transcript cleanup

Convex is configured for this app and the renderer reads `VITE_CONVEX_URL` from
`.env.local`. Keep `pnpm exec convex dev` running while working on backend
functions.

Live transcription uses OpenAI Realtime with `gpt-realtime-2` as the session model
and `gpt-realtime-whisper` as the streaming transcription model.
Set the OpenAI key locally for the desktop app:

```bash
OPENAI_API_KEY=...
```

You can place that value in `.env.local` while developing, or export it before
launching `pnpm dev`.

The cleanup flow uses `convex/cleanup.ts` to send the raw transcript through an
LLM and return a cleaned version. Set the OpenAI key on the Convex deployment:

```bash
pnpm exec convex env set OPENAI_API_KEY "$OPENAI_API_KEY"
```

The cleanup model is hardcoded to `gpt-5.4-mini-2026-03-17` in `convex/cleanup.ts`.
The app does not use the Convex Agent component yet because transcript cleanup is
a stateless single-pass transform rather than a multi-turn agent workflow.

## Current app surface

- `src/main/index.ts` owns desktop behavior: settings window, overlay window, tray menu, global shortcut, microphone permission prompt, and IPC.
- `src/preload/index.ts` exposes a typed `window.speakeasy` bridge.
- `src/renderer/src/main.tsx` renders both routes:
  - `#/settings` for the main app window.
  - `#/overlay` for the listening widget.
- `src/shared/types.ts` keeps the desktop state contract shared across processes.

## Recording and transcription

Live transcription is handled by a native helper:

- The Electron main process launches `SpeechTranscriber.app` when listening starts.
- The helper owns microphone capture with `AVAudioEngine`.
- Audio buffers are converted to 24 kHz mono PCM and streamed to OpenAI Realtime transcription.
- The helper writes JSONL events for audio level, partial transcript text, final transcript text, errors, and completion.
- The main process tails those events and pushes state to both renderer windows.
- The settings window shows partial text while you speak, then the raw transcript,
  cleaned transcript, and recorded audio when listening stops.

The helper is bundled as `build/native/SpeechTranscriber.app` during `pnpm build`. For production hardening, persist recordings by ID instead of keeping the latest audio as a data URL in process state.
