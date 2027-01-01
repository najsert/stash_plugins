# Tests for Live Channels

```
./run.sh /path/to/stash-linux [browser test name filter]
```

First runs `core.test.js` (the schedule and stream choice) in Node, then the plugin in Chromium against a disposable Stash with
generated videos. The browser tests are sandboxed: they have no outside network and can't see your home folder, so an
installed Stash is not affected.

- `SHARDS=3` changes how many run in parallel (default 2), each with its own Stash.
- `KEEP=1` keeps the logs and screenshots when everything passes.
- One test compares the saved-filter conversion with the query Stash's own front page sends. If it fails on a new Stash
  version, update `CONVERT` in `core.js`.

Needs the same tools as the [Tagger Save All tests](../taggerSaveAll/README.md), except Python.
