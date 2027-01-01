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
plugin=$(realpath "$here/../../plugins/liveChannels")
node=$(dirname "$(dirname "$(realpath "$(command -v node)")")")
work=$(mktemp -d)

node --test "$here/core.test.js"

[ -d "$here/node_modules" ] || (cd "$here" && npm ci --ignore-scripts --no-audit --no-fund)

mkdir "$work/media"
# About ten minutes each, with a running counter in the picture. Number 9 needs transcoding.
ffmpeg -v error -f lavfi -i "testsrc=duration=600:size=320x240:rate=5" -f lavfi -i "sine=duration=600" \
  -c:v libx264 -preset ultrafast -g 25 -c:a aac -shortest "$work/base.mp4"
for i in $(seq 1 8); do
  ffmpeg -v error -i "$work/base.mp4" -t $((600 - i)) -c copy "$work/media/clip0$i.mp4"
done
ffmpeg -v error -i "$work/base.mp4" -c:v mpeg4 -c:a ac3 "$work/media/clip09.avi"

pids=()
for i in $(seq 0 $((shards - 1))); do
  rig="$work/rig$i"
  mkdir -p "$rig"/{media,home,generated,cache,blobs,shots,plugins/liveChannels}
  bwrap --unshare-all --die-with-parent --new-session --clearenv \
    --setenv PATH /opt/node/bin:/usr/local/bin:/usr/bin:/bin --setenv HOME /rig/home --setenv LANG C.UTF-8 \
    --setenv CHROMIUM "${CHROMIUM:-/usr/bin/chromium}" \
    --ro-bind /usr /usr --ro-bind /etc /etc --ro-bind "$node" /opt/node \
    --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/sbin /sbin \
    --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run \
    --ro-bind "$stash" /opt/stash-linux --bind "$rig" /rig --ro-bind "$here" /tests \
    --ro-bind "$work/media" /rig/media --ro-bind "$plugin" /rig/plugins/liveChannels \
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
