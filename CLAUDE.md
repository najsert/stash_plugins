# CLAUDE.md

Plugins for [Stash](https://github.com/stashapp/stash), published as a plugin source index on GitHub Pages.
`README.md` is still the upstream template's text.

## Layout

- `plugins/<id>/`: one folder per plugin. Everything in it is shipped to users.
- `tests/<id>/`: that plugin's tests, kept out of `plugins/` so they aren't shipped.
- `docs/`: design notes. Read `docs/tagger-save-all-plan.md` before changing `taggerSaveAll`; it records why the
  plugin works as it does and which alternatives were rejected.
- `build_site.sh`: builds the index and one zip per plugin.

## Working with stash_collector

These plugins and the [stash_collector](https://github.com/najsert/stash_collector) server are developed together but stay
separate, loosely coupled repos:

- Each repo builds, tests, releases and runs without the other. No shared code, submodules, cross-repo imports or
  file paths, and no reading the other's database or files.
- They communicate only through the HTTP API that stash_collector provides, documented in
  [`docs/API.md` in stash_collector](https://github.com/najsert/stash_collector/blob/main/docs/API.md). Use only endpoints listed
  there. If one is missing, add and document it in stash_collector first, not here.
- A plugin that uses the API takes the server address from a plugin setting, never a hardcoded one, and handles the
  server being missing, unreachable or older without breaking Stash's page.
- Say in the plugin's `README.md` which endpoints it uses and whether it needs the server.
- A feature that needs both repos gets one PR in each: the API first, then the plugin that uses it.

Work on a branch and open a PR; don't push to `main`.

## Build and publish

```
./build_site.sh <outdir>    # default _site; deletes <outdir> first
```

- Needs `zip`. Without it the script still exits 0 but writes an index with an empty `sha256`, so check the output.
- Every `.yml` under `plugins/` becomes its own plugin, with the filename as its ID. Keep exactly one per plugin folder.
- The published version is the manifest's `version` plus the last commit that touched the plugin folder, so uncommitted
  changes are zipped under the old hash.
- `name`, `description` and `version` are read with `grep`: keep each on one line at the top level of the manifest.
- Declare plugin dependencies with a `# requires: otherPluginId` comment in the manifest.

**Pushing a change under `plugins/` to `main` publishes it to users** through `.github/workflows/deploy.yml`.
The workflow doesn't run the tests, so run them first.

## Test

Each plugin has its own `tests/<id>/run.sh`. For `liveChannels`, `mixtape` and `videoWall`, see the `README.md` there. For `taggerSaveAll`:

```
./tests/taggerSaveAll/run.sh /path/to/stash-linux [test name filter]
```

- Runs the plugin in Chromium against a disposable Stash in a `bubblewrap` sandbox with no outside network. Never test
  against a real Stash library: saves can't be undone.
- Requirements are in `tests/taggerSaveAll/README.md`.
- The filter is a case-sensitive substring. One that matches nothing still exits 0, so look for `PASS` lines.
- Tests run in 3 parallel shards, each with its own Stash. Change that with `SHARDS=1`.
- On failure, logs and screenshots are kept in the temp folder printed at the end.
- Test against both the latest Stash release and a `develop` build: they queue fingerprints differently. `CONTROL` tests
  run only on the release and `DEVELOP` tests only on `develop`.
- Tests are entries in the `T` object in `driver.js`. Each returns its page, which must have no uncaught errors.
- Some tests patch the plugin source by exact text (such as `SAVE_TIMEOUT = 60000`). Update them if you change those lines.

## Writing UI plugins

- Plain JavaScript in an IIFE: no build step, JSX, imports or CDN dependencies. Take React, Bootstrap, Apollo and the rest
  from `window.PluginApi`, and create elements with `React.createElement`.
- `PluginApi.patch.after` passes the original result as the **last** argument. `patch.before` must return the arguments.
- Stash's markup isn't a public API. Keep selectors together in one constant, and make the plugin do nothing if they
  don't match.
- Don't register a page under `/plugin/`: Stash's server handles that path itself, so reloading the page gives "Not Found".
- Never find elements by their text, because Stash is translated. Reuse Stash's own strings through `intl.formatMessage`
  where they exist.
- Judge whether a save worked from its GraphQL response, not from the page.
- Ask for confirmation before any bulk write.
- Give each plugin a `README.md` covering what it does, its limits, and the Stash versions it was tested with.
