# Live Channels

Plays your library like old-school TV. Each channel runs on a schedule, so you tune in mid-scene and zap between them.

Open it with **Live** in Stash's menu, or go to `/live-channels`. The first time, add a few channels with **Add channels**.
Each is built from a tag (with its sub-tags), a studio (with its subsidiaries), a performer or a saved scene filter.

| Key | |
| --- | --- |
| ↑ ↓ or Page Up / Page Down | Change channel |
| 0–9 | Go to a channel by number |
| ← → | Volume |
| M | Mute |
| F | Full screen |
| G | Programme guide |
| I | Show or hide what's on |
| Space | Pause, and back to live |

The same controls, except pause, are at the bottom of the picture when you move the mouse or tap.

## Programme guide

Shows what every channel plays from now to a day ahead, while the picture keeps playing in the corner. Move with the arrow
keys or Page Up / Page Down, press Enter to watch the selected channel, and G or Esc to close. With a mouse or by touch,
click a scene to see its details and click it again to watch its channel.

Scenes shorter than 8 minutes (5 on a phone) that follow each other share a box, because they'd be too narrow to read.

## How the schedule works

- Each channel plays all its scenes in a shuffled order before any repeats, and gets a new order every day at 05:00. A scene
  that is on at 05:00 is cut off.
- The order is worked out from the channel and the date, so every device in the same time zone shows the same thing at the
  same time. Adding or removing scenes can shift what's on, and what the guide shows.
- Changes to the library are picked up within half an hour, or when you reload the page.

## Good to know

- **Channels are saved in Stash**, so they're the same in every browser. The volume and last channel are kept per browser.
- **Watching isn't recorded.** Play counts and resume times don't change.
- **Videos your browser can't play are transcoded live** by Stash, at up to 1080p where it offers that. If your server can't
  keep up, playback skips ahead to stay on schedule.
- **Browsers may block sound** until you click, for example after a reload. It then starts muted with a **Turn on sound**
  button.
- **Saved filters** are converted by the plugin, because Stash doesn't offer that to plugins. If a filter uses a criterion
  the plugin doesn't know, the channel says so instead of showing the wrong scenes.

It doesn't need the stash_collector server.

Tested in Chromium with Stash v0.32.0, v0.32.1 and development build v0.32.1-54-gf76747a6b. Safari and Firefox are untested.
