#!/usr/bin/env bash
# One-time setup for phone hand tracking: the MediaPipe package, its wasm, and the hand model,
# all served from /public so nothing loads from a third-party host at runtime.
set -euo pipefail
cd "$(dirname "$0")/.."

npm install @mediapipe/tasks-vision

mkdir -p public/mediapipe/wasm
cp node_modules/@mediapipe/tasks-vision/wasm/* public/mediapipe/wasm/

curl -fL -o public/mediapipe/hand_landmarker.task \
  https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task

du -sh public/mediapipe
