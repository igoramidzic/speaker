# Productionizing Speakeasy

This app can be built by anyone with macOS, Xcode command line tools, Node 22,
and pnpm. A local build is enough for development and private testing. A
release that other people can install without Gatekeeper friction needs Apple
Developer ID signing and notarization.

## Local production build

```bash
corepack enable
pnpm install
pnpm build
pnpm dist:mac
```

`pnpm dist:mac` builds the Swift helper, bundles Electron, and emits macOS
installer artifacts under `dist/`.

The app reads public renderer configuration from `env/frontend/.env.production`
and `env/frontend/.env.production.local`. For a real production build, set:

```bash
VITE_CONVEX_URL=https://your-production-deployment.convex.cloud
VITE_CONVEX_SITE_URL=https://your-production-deployment.convex.site
VITE_CLERK_PUBLISHABLE_KEY=pk_live_...
```

Do not put backend secrets in `env/frontend`. Set backend secrets on the Convex
deployment:

```bash
pnpm exec convex env set CLERK_JWT_ISSUER_DOMAIN "https://your-clerk-frontend-api-url"
pnpm exec convex env set CLERK_WEBHOOK_SECRET "whsec_..."
pnpm exec convex env set OPENAI_API_KEY "$OPENAI_API_KEY"
```

## Startup behavior

Speakeasy has an `Open at login` toggle in the app window. It registers the app
as a macOS login item through Electron. When macOS launches Speakeasy at login,
the app starts in the background with the menu bar item and hidden renderer
loaded, so Clerk can refresh the session without opening the main window.

First-run users still need to open the app once, sign in, and grant microphone
permission.

## Signed distribution

Unsigned or ad-hoc signed builds are fine for local testing, but not for a
public GitHub release. For a release build, use:

- Apple Developer Program membership.
- A `Developer ID Application` certificate exported as a password-protected
  `.p12`.
- App Store Connect API key credentials for notarization.
- A GitHub release token, usually the built-in `GITHUB_TOKEN`.

Common CI environment names:

```bash
CSC_LINK=/absolute/path/to/developer-id-certificate.p12
CSC_KEY_PASSWORD=certificate-password
APPLE_API_KEY=/absolute/path/to/AuthKey_XXXXXXXXXX.p8
APPLE_API_KEY_ID=XXXXXXXXXX
APPLE_API_ISSUER=00000000-0000-0000-0000-000000000000
APPLE_TEAM_ID=TEAMID1234
GH_TOKEN=github-token
```

Then build and publish:

```bash
pnpm release:mac
```

`release:mac` runs electron-builder with GitHub publishing enabled. The GitHub
owner/repo is inferred from the repository remote; if CI cannot infer it, add a
`repository` field to `package.json` or an explicit electron-builder GitHub
publish config.

## Suggested GitHub Actions shape

Use this as the release job once the Apple credentials are in GitHub Secrets and
the public build values are in GitHub Variables.

```yaml
name: Release macOS

on:
  workflow_dispatch:
  push:
    tags:
      - "v*"

jobs:
  release:
    runs-on: macos-15
    permissions:
      contents: write
    env:
      VITE_CONVEX_URL: ${{ vars.VITE_CONVEX_URL }}
      VITE_CONVEX_SITE_URL: ${{ vars.VITE_CONVEX_SITE_URL }}
      VITE_CLERK_PUBLISHABLE_KEY: ${{ vars.VITE_CLERK_PUBLISHABLE_KEY }}
      CSC_KEY_PASSWORD: ${{ secrets.CSC_KEY_PASSWORD }}
      APPLE_API_KEY_ID: ${{ secrets.APPLE_API_KEY_ID }}
      APPLE_API_ISSUER: ${{ secrets.APPLE_API_ISSUER }}
      APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}
      GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
      - run: corepack enable
      - run: pnpm install --frozen-lockfile
      - name: Write production renderer env
        run: |
          cat > env/frontend/.env.production.local <<EOF
          VITE_CONVEX_URL=${VITE_CONVEX_URL}
          VITE_CONVEX_SITE_URL=${VITE_CONVEX_SITE_URL}
          VITE_CLERK_PUBLISHABLE_KEY=${VITE_CLERK_PUBLISHABLE_KEY}
          EOF
      - name: Import signing certificate
        env:
          APPLE_CERTIFICATE_BASE64: ${{ secrets.APPLE_CERTIFICATE_BASE64 }}
        run: |
          CERTIFICATE_PATH="$RUNNER_TEMP/developer-id.p12"
          KEYCHAIN_PATH="$RUNNER_TEMP/build.keychain-db"
          echo "$APPLE_CERTIFICATE_BASE64" | base64 --decode > "$CERTIFICATE_PATH"
          security create-keychain -p "$CSC_KEY_PASSWORD" "$KEYCHAIN_PATH"
          security set-keychain-settings -lut 21600 "$KEYCHAIN_PATH"
          security unlock-keychain -p "$CSC_KEY_PASSWORD" "$KEYCHAIN_PATH"
          security import "$CERTIFICATE_PATH" -P "$CSC_KEY_PASSWORD" -A -t cert -f pkcs12 -k "$KEYCHAIN_PATH"
          security list-keychain -d user -s "$KEYCHAIN_PATH"
          security set-key-partition-list -S apple-tool:,apple: -s -k "$CSC_KEY_PASSWORD" "$KEYCHAIN_PATH"
          echo "CSC_LINK=$CERTIFICATE_PATH" >> "$GITHUB_ENV"
      - name: Write notarization API key
        env:
          APPLE_API_KEY_BASE64: ${{ secrets.APPLE_API_KEY_BASE64 }}
        run: |
          APPLE_API_KEY_PATH="$RUNNER_TEMP/AuthKey_${APPLE_API_KEY_ID}.p8"
          echo "$APPLE_API_KEY_BASE64" | base64 --decode > "$APPLE_API_KEY_PATH"
          echo "APPLE_API_KEY=$APPLE_API_KEY_PATH" >> "$GITHUB_ENV"
      - run: pnpm release:mac
```

## Production checklist

- Replace `com.speakeasy.desktop` with a stable bundle ID you own before the
  first public release.
- Keep `env/frontend/.env.production` free of secrets.
- Set Convex production env vars before building the app.
- Configure Clerk production instance and webhook URL:
  `https://your-convex-site.convex.site/clerk-users-webhook`.
- Build from a clean checkout with `pnpm build` and `pnpm dist:mac`.
- Sign and notarize GitHub release artifacts before sharing them publicly.
- Install the DMG on a clean macOS user account and verify sign-in, microphone
  permission, the global shortcut, menu bar behavior, and `Open at login`.
