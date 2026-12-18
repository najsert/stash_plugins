#!/bin/bash
# Runs the browser tests against a disposable Stash.
# usage: run.sh <stash-linux binary> [test name filter]
#
# Everything runs in a bubblewrap sandbox with its own network and no access to /home or /mnt,
# so an installed Stash can't be reached or changed.
set -euo pipefail

stash=$(realpath "$1")
filter=${2:-}
shards=${SHARDS:-3}
here=$(dirname "$(realpath "$0")")
plugin=$(realpath "$here/../../plugins/taggerSaveAll")
work=$(mktemp -d)

[ -d "$here/node_modules" ] || (cd "$here" && npm ci --ignore-scripts --no-audit --no-fund)

mkdir "$work/media"
seq 1 12 | xargs -P4 -I{} sh -c 'ffmpeg -v error -f lavfi -i "testsrc=duration=2:size=160x120:rate=$((5+{}))" \
  -c:v libx264 -threads 1 "$0/media/$(printf clip%02d {}).mp4"' "$work"
ffmpeg -v error -f lavfi -i "testsrc2=size=1280x720,noise=alls=60" -frames:v 1 "$work/cover.jpg"

pids=()
for i in $(seq 0 $((shards - 1))); do
  rig="$work/rig$i"
  mkdir -p "$rig"/{home,generated,cache,blobs,shots,media,plugins/taggerSaveAll}
  cp -r "$here/scrapers" "$rig/scrapers"
  bwrap --unshare-all --die-with-parent --new-session --clearenv \
    --setenv PATH /usr/local/bin:/usr/bin:/bin --setenv HOME /rig/home --setenv LANG C.UTF-8 \
    --setenv CHROMIUM "${CHROMIUM:-/usr/bin/chromium}" \
    --ro-bind /usr /usr --ro-bind /etc /etc \
    --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/sbin /sbin \
    --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run \
    --ro-bind "$stash" /opt/stash-linux --bind "$rig" /rig --ro-bind "$here" /tests \
    --ro-bind "$work/media" /rig/media --ro-bind "$work/cover.jpg" /rig/cover.jpg \
    --ro-bind "$plugin" /rig/plugins/taggerSaveAll \
    --chdir /rig node /tests/driver.js "$filter" "$i" "$shards" >"$work/out$i" 2>&1 &
  pids+=($!)
done

status=0
for i in "${!pids[@]}"; do
  wait "${pids[$i]}" || status=1
  cat "$work/out$i"
done

if [ "$status" = 0 ]; then
  rm -rf "$work"
else
  echo "Failed. Logs and screenshots: $work"
fi
exit "$status"
