#!/bin/bash
# Runs the tests: core.js in Node, then the plugin in Chromium against a disposable Stash.
# usage: run.sh <stash-linux binary> [browser test name filter]
#
# The browser tests run in a bubblewrap sandbox with its own network and no access to /home or /mnt,
# so an installed Stash can't be reached or changed.
set -euo pipefail

stash=$(realpath "$1")
filter=${2:-}
shards=${SHARDS:-2}
here=$(dirname "$(realpath "$0")")
plugin=$(realpath "$here/../../plugins/videoWall")
node=$(dirname "$(dirname "$(realpath "$(command -v node)")")")
work=$(mktemp -d)

node --test "$here/core.test.js"

[ -d "$here/node_modules" ] || (cd "$here" && npm ci --ignore-scripts --no-audit --no-fund)

mkdir "$work/media"
# Six of five minutes in different colours, and one (number 7) that needs transcoding. Each repeats its first 30 seconds.
for i in 1 2 3 4 5 6; do
  ffmpeg -v error -f lavfi -i "testsrc2=duration=30:size=320x180:rate=10" -f lavfi -i "sine=frequency=$((i * 110)):duration=30" \
    -vf "hue=h=$((i * 55))" -c:v libx264 -preset ultrafast -g 50 -c:a aac -shortest "$work/short.mp4" -y
  ffmpeg -v error -stream_loop 9 -i "$work/short.mp4" -c copy "$work/media/clip0$i.mp4"
done
ffmpeg -v error -i "$work/short.mp4" -c:v mpeg4 -c:a ac3 "$work/short.avi"
ffmpeg -v error -stream_loop 9 -i "$work/short.avi" -c copy "$work/media/clip07.avi"

pids=()
for i in $(seq 0 $((shards - 1))); do
  rig="$work/rig$i"
  mkdir -p "$rig"/{media,home,generated,cache,blobs,shots,plugins/videoWall}
  bwrap --unshare-all --die-with-parent --new-session --clearenv \
    --setenv PATH /opt/node/bin:/usr/local/bin:/usr/bin:/bin --setenv HOME /rig/home --setenv LANG C.UTF-8 \
    --setenv CHROMIUM "${CHROMIUM:-/usr/bin/chromium}" \
    --ro-bind /usr /usr --ro-bind /etc /etc --ro-bind "$node" /opt/node \
    --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/sbin /sbin \
    --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run \
    --ro-bind "$stash" /opt/stash-linux --bind "$rig" /rig --ro-bind "$here" /tests \
    --ro-bind "$work/media" /rig/media --ro-bind "$plugin" /rig/plugins/videoWall \
    --chdir /rig node /tests/driver.js "$filter" "$i" "$shards" >"$work/out$i" 2>&1 &
  pids+=($!)
done

status=0
for i in "${!pids[@]}"; do
  wait "${pids[$i]}" || status=1
  cat "$work/out$i"
done

if [ "$status" = 0 ] && [ -z "${KEEP:-}" ]; then
  rm -rf "$work"
else
  echo "Logs and screenshots: $work"
fi
exit "$status"
