# Tests for Mixtape

```
./run.sh /path/to/stash-linux [browser test name filter]
```

First runs `core.test.js` (cutting clips and making the mix) in Node, then the plugin in Chromium against a disposable Stash
with generated videos. The browser tests are sandboxed: they have no outside network and can't see your home folder, so an
installed Stash is not affected.

- `SHARDS=3` changes how many run in parallel (default 2), each with its own Stash.
- `KEEP=1` keeps the logs and screenshots when everything passes.
- "plays the whole mix without stopping" measures real time, so it can fail on an overloaded computer.

Needs the same tools as the [Tagger Save All tests](../taggerSaveAll/README.md), except Python.
