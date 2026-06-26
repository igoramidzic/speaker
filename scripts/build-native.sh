#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT_DIR/build/native"
APP_DIR="$OUT_DIR/SpeechTranscriber.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"

rm -rf "$APP_DIR" "$OUT_DIR/speech-transcriber"
mkdir -p "$MACOS_DIR"
cp "$ROOT_DIR/native/speech-transcriber/Info.plist" "$APP_DIR/Contents/Info.plist"

swiftc \
  -parse-as-library \
  "$ROOT_DIR/native/speech-transcriber/SpeechTranscriber.swift" \
  -framework AVFoundation \
  -framework Foundation \
  -o "$MACOS_DIR/speech-transcriber"

codesign --force --deep --sign - "$APP_DIR"
