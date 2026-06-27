# Speakeasy

Speakeasy is scaffolded as an Electron + React + TypeScript macOS app.

## Why this stack

Electron is the fastest path for this product shape:

- Background app behavior through Electron's tray/menu bar APIs.
- A global keyboard shortcut from the main process.
- A frameless transparent always-on-top widget for listening feedback.
- A full React settings window for login, account, and configuration work.
- Convex provides backend actions for realtime transcription credentials and LLM transcript cleanup.

Native Swift would produce a smaller and more native app, but it raises the cost of building the settings/login UI and integrating a TypeScript-first Convex frontend. Tauri is lighter than Electron, but global shortcut, overlay, and mic behavior are less direct for this specific macOS-first scaffold.

## Commands

```bash
pnpm install
pnpm exec convex dev
pnpm dev
pnpm build
pnpm package
pnpm dist:mac
```

For release-oriented setup, signing/notarization, GitHub publishing, and
startup behavior, see [docs/production.md](docs/production.md).

## Convex and OpenAI

Convex is configured for this app. Keep `pnpm exec convex dev` running while
working on backend functions.

Frontend and backend environment are intentionally split:

- `env/frontend/.env.development` and `env/frontend/.env.production` are checked
  in public Vite/Electron renderer config. Only put `VITE_*` values here.
- Root `.env.local` is ignored and reserved for local Convex CLI/backend state,
  such as `CONVEX_DEPLOYMENT`. Do not put renderer `VITE_*` values there.
- Backend secrets must be set on the Convex deployment with
  `pnpm exec convex env set ...`, not committed to the repo.

## Clerk auth

Speakeasy uses Clerk for sign-up and sign-in. The Clerk publishable key is a
public frontend value and belongs in the checked-in frontend env files:

```bash
VITE_CLERK_PUBLISHABLE_KEY=pk_test_...
```

Activate the Clerk Convex integration in the Clerk dashboard, then set the
Clerk Frontend API URL on the Convex deployment:

```bash
pnpm exec convex env set CLERK_JWT_ISSUER_DOMAIN "https://your-clerk-frontend-api-url"
```

Convex validates Clerk JWTs in `convex/auth.config.ts`. User documents are
created from the authenticated Clerk identity in `convex/users.ts`, and
conversation history is scoped to the current user in `convex/conversations.ts`.

Do not check in real root `.env.local` files. `VITE_*` values are public once
bundled, but backend values such as `OPENAI_API_KEY` and
`CLERK_JWT_ISSUER_DOMAIN` are not. `.env.example` documents the backend/Convex
contract. In GitHub Actions, pass public build-time values through
repository/environment variables and secret values through GitHub Secrets, for
example:

```yaml
env:
  VITE_CONVEX_URL: ${{ vars.VITE_CONVEX_URL }}
  VITE_CONVEX_SITE_URL: ${{ vars.VITE_CONVEX_SITE_URL }}
  VITE_CLERK_PUBLISHABLE_KEY: ${{ vars.VITE_CLERK_PUBLISHABLE_KEY }}
  CONVEX_DEPLOY_KEY: ${{ secrets.CONVEX_DEPLOY_KEY }}
```

Live transcription uses OpenAI Realtime transcription sessions with
`gpt-realtime-whisper` as the streaming transcription model.
The desktop app asks Convex for a short-lived Realtime client secret, then the
native helper streams microphone audio directly to OpenAI with that temporary
secret. Do not put `OPENAI_API_KEY` in frontend env files or root `.env.local`
for the desktop app.

The cleanup flow uses `convex/cleanup.ts` to send the raw transcript through an
LLM and return a cleaned version. Set the OpenAI key on the Convex deployment so
both transcription credential minting and cleanup can use it:

```bash
pnpm exec convex env set OPENAI_API_KEY "$OPENAI_API_KEY"
```

The cleanup model is hardcoded to `gpt-5.4-nano` in `convex/cleanup.ts`.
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
- Convex mints a short-lived OpenAI Realtime client secret before each listening session.
- The helper owns microphone capture with `AVAudioEngine`.
- Audio buffers are converted to 24 kHz mono PCM and streamed to OpenAI Realtime transcription.
- The helper writes JSONL events for audio level, partial transcript text, final transcript text, errors, and completion.
- The main process tails those events and pushes state to both renderer windows.
- The settings window shows partial text while you speak, then the raw transcript,
  cleaned transcript, and recorded audio when listening stops.

The helper is bundled as `build/native/SpeechTranscriber.app` during `pnpm build`. For production hardening, persist recordings by ID instead of keeping the latest audio as a data URL in process state.
# speaker
