# Implementation plan: Tagger "Save all.." plugin

Adds a **Save all..** button to the scene Tagger. After confirmation, it saves every scene on the
current page that has a selected scrape result, exactly as if the user had clicked each row's **Save**.
If any scenes are checked, the button becomes **Save selected..** and saves only the checked ones.

Based on Stash `v0.32.1` (latest release) and `develop` at `1f8b896`.

## Approach

The plugin clicks each row's own Save button, one at a time. It does not build `sceneUpdate` inputs itself.

| Option | Verdict |
|---|---|
| **Drive the existing Save buttons** | **Chosen.** Keeps all per-row choices and Stash's own save rules. Depends on Tagger markup. |
| Call `sceneUpdate` / `scenesUpdate` directly | Rejected. Scrape results and per-row choices live in private React state that `PluginApi` does not expose. Re-scraping would discard the user's choices, and the save rules would have to be copied and maintained. |
| Add the button to Stash itself | Cleanest long term, but not a plugin. Worth proposing upstream. |

Why the GraphQL route loses: `handleSave` in `Tagger/scenes/StashSearchResult.tsx` merges excluded fields,
chosen performers/studio/tags, the cover image, URLs and stash IDs, and (on `develop`) locked fields.
`saveScene` in `Tagger/context.tsx` then applies "mark as organized" and queues the fingerprint.

### GraphQL involved (sent by Stash, not by the plugin)

- `sceneUpdate(input: SceneUpdateInput!)` with `id`, `title`, `code`, `details`, `director`, `urls`, `date`,
  `production_date`, `studio_id`, `performer_ids`, `tag_ids`, `cover_image`, `stash_ids`, `organized`.
- Fingerprint queue: `configureUISetting` (key `taggerConfig`) on v0.32.1; `queueStashBoxFingerprints` on `develop`.

`scenesUpdate` accepts a list, but using it would mean rebuilding the inputs, so it is not used.

## User experience

1. **Button.** It sits in the Tagger header beside "Scrape All" and is disabled when nothing in scope is
   saveable or the Tagger is busy. Like Stash's own scrape button, it follows the checkboxes:

   | Checked scenes | Label | Saves |
   |---|---|---|
   | None | Save all.. | Every saveable scene shown |
   | One or more | Save selected.. | Checked, saveable scenes shown. Never falls back to all. |
2. **Confirmation.** Nothing is written before the user confirms. Cancel is the default focus.
   > **Save all scenes?**
   > This will save scraped metadata to 18 scenes on this page. This can't be undone.
   > - 3 scenes have more than one match. The selected match will be used.
   > - 4 scenes have performers or a studio set to Skip. Those won't be added.
   >
   > [Cancel] [Save 18 scenes]

   With scenes checked, the title is "Save selected scenes?" and the counts cover only those scenes. If some checked
   scenes can't be saved, it adds: "2 selected scenes have no match here and won't be saved."
3. **Progress.** A modal that can't be dismissed shows "Saving 7 of 18" and a **Stop** button. Stop takes effect after the
   current scene. Blocking the page matters: changing source mid-run clears every result, leaving nothing to save on the remaining scenes.
4. **Summary.** "Saved 17 of 18", with links to any scenes that failed, weren't confirmed, or left the page.

### With "Hide unmatched scenes" on

The feature works in this mode, with three rules:

- **Same scenes are saved.** Hidden scenes have no results, so there was nothing to save on them.
- **Saved rows vanish during the run.** Saving clears a row's results, so Stash then hides the row. The runner must
  not use the row's presence or contents to judge success (see step 3).
- **Checked scenes can be hidden.** If every checked scene is hidden, the button stays "Save selected.." and is
  disabled. Reading only the visible checkboxes would wrongly switch to "Save all".

If every scene matched and was saved, the list ends up empty, and Stash also removes the "Show unmatched scenes" button.
Manual saves already do this; scraping again brings the rows back. The summary therefore stays open until dismissed.

Scope: the current page only, since the Tagger only holds results for loaded scenes. Missing performers,
studios and tags are never created automatically.

## Files

```
plugins/taggerSaveAll/
  taggerSaveAll.yml
  taggerSaveAll.js     plain JS, no build step
  taggerSaveAll.css
  README.md
tests/taggerSaveAll/   outside plugins/, because build_site.sh zips the whole plugin folder
```

```yaml
name: Tagger Save All
description: Adds a "Save all.." button to the scene Tagger.
version: 0.1.0
url: <repository URL>
ui:
  javascript:
    - taggerSaveAll.js
  css:
    - taggerSaveAll.css
```

Keep exactly one `.yml` file in the folder: `build_site.sh` treats every `.yml` as a separate plugin.

## Implementation steps

### 1. Mount the UI

- No scene Tagger list, row or header component is patchable. Use `PluginApi.patch.after("FilteredSceneList", ...)`, which wraps
  the Tagger and stays mounted during saves. Return the original result plus a `SaveAll` component.
- The original result is the **last** argument passed to the patch function.
- `SaveAll` uses a `MutationObserver` to find the header, then `ReactDOM.createPortal` to place the button.
  A portal, unlike a separate `createRoot`, keeps Stash's toast and translation contexts.
- Also use `PluginApi.patch.before("SceneList", ...)` to read its `selectedIds` and `scenes` props, pass them
  to `SaveAll` through a small shared store, and return the arguments unchanged. `selectedIds.size > 0` decides the mode,
  as in Stash's `SceneTagger.tsx`. Publish to the store after render, not during it.
- Stash adds and removes header buttons as results change. Keep the portal's container just before the settings button.
- Render nothing if the header isn't found (other display modes).

### 2. Find saveable rows

Keep every selector in one constant block:

| Purpose | Selector |
|---|---|
| Header button group | `.tagger-container-header .d-flex > .d-flex` |
| Scene row | `.tagger-container .search-item` |
| Any result | `.search-result` |
| Selected result's Save | `.search-result.selected-result .row.no-gutters.mt-2.justify-content-end > button` |
| Scene ID | `:scope > .row a.scene-link` `href`, matching `/scenes/<id>` (scrape results also contain `a.scene-link`) |
| Tagger busy | `.tagger-container-header select.input-control:disabled` |

- Never match on button text, which is translated.
- A row is saveable only if it has a Save button. Name-search results that haven't been opened have none,
  so they are left out.
- With a selection, keep only rows whose scene ID is in `selectedIds`. The set can also hold hidden scenes and
  scenes from other pages; those are never saved.
- Collect rows when the dialog opens and save exactly those, so the confirmed count is accurate. Hold element
  references, not indexes.

### 3. Run the saves

Detect outcomes from the GraphQL response, not from the page. For the duration of the run, wrap the link of
`PluginApi.utils.StashService.getClient()` using `setLink`, and observe operations without changing them.

For each row, in order:

1. Stop if requested. If the row is detached or no longer has a Save button, record it as skipped.
2. Click Save, then wait for the `SceneUpdate` operation whose `input.id` is this scene's ID:
   - **Saved:** it returns `sceneUpdate` without errors.
   - **Failed:** it returns GraphQL errors or a network error.
   - **Unconfirmed:** nothing within 60 seconds. The save may still finish, so don't report it as failed.
3. If the saved input contained `stash_ids`, wait for the fingerprint to be queued, for at most 2 seconds:
   - v0.32.1: until the scene ID appears in the *rendered* `taggerConfig.fingerprintQueue`, read in `SaveAll` with
     `StashService.useConfiguration()`. The next save reads the rendered copy, so a finished request isn't enough.
   - `develop`: until `QueueStashBoxFingerprints` finishes.
4. Yield with `setTimeout(0)` before the next click. Don't use `requestAnimationFrame`: it stops in background tabs.

Continue after individual failures. Pause Stash's keyboard shortcuts with `MousetrapPause` during the run. In a `finally`
block, restore the shortcuts and the original link, and close the progress modal.

### 4. Dialogs, text and documentation

- Focus Cancel in the modal's `onEntered`. `autoFocus` doesn't work, because the dialog takes focus while opening.
- Build the modals from `PluginApi.libraries.Bootstrap`, and report the result with `PluginApi.hooks.useToast`.
- Reuse Stash's translated strings where they exist (`actions.save`, `actions.cancel`, `actions.stop`); the rest is English in v1.
- README: installation, page-only scope, skipped performers, supported versions.

### 5. Test and release

Run the tests below, then merge to `main`. The existing workflow publishes the plugin index.

## Risks

| Risk | Evidence | Handling |
|---|---|---|
| **Fingerprints lost on v0.32.1.** Each save rewrites the whole queue from a copy that can be out of date. | Reproduced on v0.32.1: without the wait, only 5 of 10 were queued. With it, 10 of 10. | Wait for the write before the next save (step 3). `develop` queues on the server and has no such race. |
| **Edits on other rows lost when the list refetches after each save.** | Tested in isolation with Apollo 3.14.1 and React 18.3.1: rows stay mounted. `useInitialState` also preserves values the user has changed. | No workaround needed. Confirmed on v0.32.1. |
| **Successful saves misreported when unmatched scenes are hidden.** | Tested in isolation: the removed row still contains its results | Use the GraphQL response (step 3). In the same test, link wrapping reported success, GraphQL errors and network errors correctly. |
| **Rows leave the page mid-run**, e.g. when filtering on "not organized" with "mark as organized" on. | Follows from the refetch | Record as skipped and list in the summary. |
| **Save button spins forever** if the cover image download throws. | `OperationButton` has no `finally` | The 60-second limit moves on. Re-scraping the row resets it. |
| **Markup changes in a future Stash release.** | Selectors aren't a public API | Central selectors. If they don't match, the button is hidden or disabled; nothing is saved by mistake. |
| **Wrong match saved in bulk.** | Stash selects the top match automatically | The confirmation shows how many scenes have several matches. |

## Test plan

Use a disposable Stash instance with generated videos and a fake scraper, never a real library. Run on v0.32.1 and `develop`.

1. Cancel and Escape send no `sceneUpdate`.
2. Confirm sends exactly one `sceneUpdate` per saveable row, never two at once.
3. Exclude a title and pick a performer on row 3, save all, and check both choices were respected.
4. Rows with no result, or an unopened name-search result, are untouched.
5. Force one `sceneUpdate` to fail: the rest still save and the summary names the failure.
6. Stop mid-run: the current scene finishes and no more start.
7. Filter on "not organized" with "mark as organized" on: the summary accounts for every scene.
8. Save 10 or more scenes from a stash-box source: every scene is in the fingerprint queue.
9. The button appears once, only in the Tagger, after switching views, changing page and returning. Repeat in a
   non-English language.
10. The Tagger in a performer's or studio's Scenes tab works too.
11. Check 2 of 5 matched scenes: only those 2 are saved, and the label and counts match.
12. Check only unmatched scenes, then hide unmatched: the button reads "Save selected.." and is disabled.
13. Check a scene, then change page: nothing on the new page is saved unless it is checked there.
14. Save all with "Hide unmatched scenes" on: every scene is saved and reported as saved, including when the list ends up empty.
15. `./build_site.sh` produces one index entry and a zip without test files.

### Results

Implemented in `plugins/taggerSaveAll`, with tests in `tests/taggerSaveAll` (`./run.sh <stash binary>`). 21 browser checks pass
on v0.32.1, and 21 on development build `v0.32.1-46-g1f8b89651`. They also cover cover images, a failed cover download, no
answer from Stash, performers and studios that already match, unopened search results, and locked fields (`develop`).

`build_site.sh` produces one index entry and a zip with only the four plugin files. It was run with a stand-in for `zip`,
which wasn't installed on the test machine.

Not tested: real stash-box data, and installing from the published index.

## Comparison with stashBatchSave

Compared with [stashBatchSave 0.5.9](https://github.com/7dJx1qP/stash-plugins/tree/main/plugins/stashBatchSave)
(repository last updated September 2024), by reading its source. It was not run.

It uses the same core approach: confirm, then click each row's Save button in turn. That supports our choice.

| Topic | stashBatchSave | This plan |
|---|---|---|
| Detecting a save | Watches GraphQL responses for the scene ID | **Adopted**, through the Apollo client instead of replacing `window.fetch` |
| A save fails | Never moves on, because it waits for a successful response with that ID | Records the failure and continues |
| Checked scenes | Ignored. The button is also placed by finding the text "Scrape All", which becomes "Scrape Selected" | Limits the save to checked scenes |
| Finding buttons | English text "Save", across the whole page | Structure, within Tagger rows, in any language |
| Confirmation | "Are you sure you want to batch save?" | Adds counts and warnings |
| Progress and stop | Progress bar, and the button becomes Stop | Progress window with Stop, then a summary |
| Order | Bottom to top | Top to bottom |
| Fingerprints | Batch-saved scenes are left out of submission unless a setting is on | Queued as with a normal save (see below) |
| Dependencies | Its shared library, plus `localforage` from a CDN | None |
| Removing a row from the batch | "Remove" button on each row | Covered by checkboxes |

Its fingerprint filter edits browser storage (`localforage`), but v0.32.1 keeps that queue in Stash's server-side UI settings.
That part is probably ineffective on current versions.

## Open decision

**Should batch-saved scenes be queued for fingerprint submission?** stashBatchSave excludes them by default, presumably because
bulk matches are less carefully reviewed and wrong ones would pollute stash-box. v1 keeps Stash's normal behaviour: they are
queued, but nothing is sent until the user clicks Submit. The confirmation should say so when the source is a stash-box.
