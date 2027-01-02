# Mixtape

Plays a continuous mix cut from your scene markers. Pick a few tags and a length, and press play.

Open it with **Mixtape** in Stash's menu, or go to `/mixtape`.

- **Tags:** uses markers that have any of these tags, or one of their sub-tags. Each tag gets an equal share of the mix, as
  far as its markers last. Leave it empty to use every marker. Tags on the scene itself don't count.
- **Length:** 5 to 90 minutes. The page says how much your markers add up to, and if that's less than you asked for.
- **Clip length:** the shortest and longest a clip can be. Each clip gets a random length in between. Choose the same for both
  to give every clip that length. A clip always stops where its marker ends, so it can be shorter.
- **Start after the marker:** how long after its marker a clip starts, from the earliest to the latest. Each clip gets a random
  start in between. It starts earlier when the marker is too short for that, so that the clip keeps its length.

| Key | |
| --- | --- |
| ← → | Previous and next clip |
| ↑ ↓ | Volume |
| Space | Pause and play |
| M | Mute |
| F | Full screen |

The same controls are at the bottom of the picture when you move the mouse or tap. Click the bar to jump anywhere in the mix.

## How a mix is made

- Every clip starts at its marker, unless you choose a later start.
- Clips are in random order. It uses as many different scenes as it can, and avoids two clips in a row from the same one.
- Clips never overlap: where one marker runs into the next in the same scene, its clip ends there.
- Clips under 3 seconds are left out.
- **New mix** first uses clips that weren't in the last one.

## Good to know

- **It's only as good as your markers.**
- **Nothing is saved in Stash.** Play counts and resume times don't change. Your choices are kept in the browser.
- **Videos your browser can't play are transcoded live** by Stash, at up to 1080p where it offers that. On a slow server there
  can be a pause before those clips. Clips that won't play at all are skipped.
- **Browsers may block sound** until you click. It then starts muted with a **Turn on sound** button.

It doesn't need the stash_collector server.

Tested in Chromium with Stash v0.32.0, v0.32.1 and development build v0.32.1-54-gf76747a6b. Safari and Firefox are untested.
