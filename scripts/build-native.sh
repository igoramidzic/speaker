#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT_DIR/build/native"
APP_DIR="$OUT_DIR/SpeechTranscriber.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"
TMP_DIR="$OUT_DIR/tmp"
MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-14.0}"

rm -rf "$APP_DIR" "$OUT_DIR/speech-transcriber" "$TMP_DIR"
mkdir -p "$MACOS_DIR"
mkdir -p "$TMP_DIR"
cp "$ROOT_DIR/native/speech-transcriber/Info.plist" "$APP_DIR/Contents/Info.plist"

swiftc \
  -parse-as-library \
  -target "arm64-apple-macosx${MACOSX_DEPLOYMENT_TARGET}" \
  "$ROOT_DIR/native/speech-transcriber/SpeechTranscriber.swift" \
  -framework AVFoundation \
  -framework Foundation \
  -o "$TMP_DIR/speech-transcriber-arm64"

swiftc \
  -parse-as-library \
  -target "x86_64-apple-macosx${MACOSX_DEPLOYMENT_TARGET}" \
  "$ROOT_DIR/native/speech-transcriber/SpeechTranscriber.swift" \
  -framework AVFoundation \
  -framework Foundation \
  -o "$TMP_DIR/speech-transcriber-x86_64"

lipo -create \
  "$TMP_DIR/speech-transcriber-arm64" \
  "$TMP_DIR/speech-transcriber-x86_64" \
  -output "$MACOS_DIR/speech-transcriber"

codesign --force --deep --sign - "$APP_DIR"
rm -rf "$TMP_DIR"
