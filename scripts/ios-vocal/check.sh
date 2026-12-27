#!/bin/bash
# 在 macOS 运行离线检查。传入已下载的固定 ONNX 路径可额外检查四档真实推理
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/splayer-vocal.XXXXXX")"
trap 'rm -rf "$work"' EXIT
package="$root/src-tauri/vendor/AudioStreaming"
native="$root/src-tauri/plugins/native-audio/ios/Sources"
swift test --package-path "$package" --scratch-path "$work/build" --filter ContinuationTests
bin="$(swift build --package-path "$package" --scratch-path "$work/build" --show-bin-path)"
swiftc -O -I "$bin" -L "$bin" -lAudioStreaming \
  "$native"/Vocal{Graph.generated,Model,Separator,Mixer,Worker,Download}.swift \
  "$root/scripts/ios-vocal/main.swift" -o "$work/check"
if [[ $# = 0 ]]; then
  "$work/check"
else
  say -v Samantha -o "$work/speech.aiff" "The signal should remain clear during playback. We are testing the sound of a voice in a noisy room."
  afconvert -f WAVE -d LEI16@44100 -c 1 "$work/speech.aiff" "$work/speech.wav"
  "$work/check" "$1" "$work/speech.wav"
fi
