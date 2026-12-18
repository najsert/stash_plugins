# Tests for Tagger Save All

```
./run.sh /path/to/stash-linux [test name filter]
```

Runs the plugin in a disposable Stash with generated videos, a fake scraper and a fake stash-box. Each run is sandboxed: it has
no outside network and can't see your home folder, so an installed Stash is not affected.

Needs Linux with `bubblewrap`, `ffmpeg`, `python3`, Node 18 or later, and Chromium (`CHROMIUM=/path` if it isn't
`/usr/bin/chromium`). The first run downloads `playwright-core`. Use a Stash binary from the
[releases page](https://github.com/stashapp/stash/releases).
