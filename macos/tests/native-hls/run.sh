#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../../.." && pwd)"
work="$(mktemp -d)"
server_pid=
cleanup() {
  if [[ -n "$server_pid" ]]; then kill "$server_pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

if command -v ffmpeg >/dev/null 2>&1; then
  encoder="$(command -v ffmpeg)"
else
  python3 -m venv "$work/venv"
  "$work/venv/bin/python" -m pip --disable-pip-version-check -q install --only-binary=:all: imageio-ffmpeg==0.6.0
  encoder="$("$work/venv/bin/python" -c 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())')"
fi

swiftc -O "$root/macos/Sources/Playback.swift" "$root/macos/Sources/NativeLivePlayback.swift" \
  "$root/macos/tests/native-hls/main.swift" -o "$work/probe"

for profile in long short; do
  seconds=10
  if [[ "$profile" == short ]]; then seconds=2; fi
  media="$work/$profile"
  mkdir -p "$media"
  "$encoder" -hide_banner -loglevel error -f lavfi -i testsrc2=size=320x180:rate=24 \
    -f lavfi -i sine=frequency=440:sample_rate=48000 -t 130 \
    -c:v libx264 -threads 2 -pix_fmt yuv420p -preset ultrafast -b:v 240k \
    -g "$((seconds * 24))" -sc_threshold 0 -c:a aac -b:a 48k \
    -f hls -hls_time "$seconds" -hls_list_size 0 -hls_segment_filename "$media/video-%03d.ts" "$media/fixture.m3u8"
  python3 "$root/macos/tests/native-hls/server.py" "$media" "$media/port" "$seconds" &
  server_pid=$!
  # A cold Python on a hosted runner can take several seconds to bind. Waiting
  # five used to race it, and the probe then failed with a bare "Could not
  # connect to the server" that said nothing about the cause.
  for ((i=0; i<300; i++)); do
    if [[ -s "$media/port" ]]; then break; fi
    if ! kill -0 "$server_pid" 2>/dev/null; then echo "fixture server exited early" >&2; exit 1; fi
    sleep 0.1
  done
  if [[ ! -s "$media/port" ]]; then echo "fixture server did not report a port within 30s" >&2; exit 1; fi
  "$work/probe" "http://127.0.0.1:$(cat "$media/port")/index.m3u8" "$profile"
  kill "$server_pid"
  wait "$server_pid" 2>/dev/null || true
  server_pid=
done

if [[ "${1:-}" == "--public" ]]; then
  for feed in asia phoenix-us; do
    if ! "$work/probe" "https://www.bloomberg.com/media-manifest/streams/$feed.m3u8" "public-$feed"; then
      printf 'PUBLIC %s unavailable from this runner\n' "$feed"
    fi
  done
fi
