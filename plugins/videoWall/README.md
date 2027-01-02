# Video Wall

Plays two or four scenes at once. Every few seconds another one takes over the big picture, and the sound with it.

Open it with **Video wall** in Stash's menu, or go to `/video-wall`. Choose these before you start:

- **Tags:** uses scenes that have any of these tags, or one of their sub-tags. Leave it empty to use your whole library.
- **Videos at once:** two or four. Two is easier on the server and browser.
- **Small pictures:** to the right or left of the big one, below it, or inside it. On an upright screen, right and left go
  below. You can change it while watching.
- **Show it on:** this page, full screen, or two monitors.
- **Sound:** on or off. You only ever hear the big picture.
- **Seconds between cuts:** 3 to 60. You can change it while watching.

| Key | |
| --- | --- |
| → | Cut now |
| L | Move the small pictures |
| W | Use two monitors, or go back to one |
| H | Hold the big picture, and let go again |
| 1 2 3 | Make that small picture the big one. Clicking it does the same |
| - + | Less or more time between cuts |
| ↑ ↓ | Volume |
| Space | Pause and play |
| M | Mute |
| F | Full screen |

The same controls are at the bottom of the picture when you move the mouse or tap.

## Two monitors

The big picture gets one monitor. The small ones get the other, in a second window where the same keys and clicks work.
Close that window to put them back.

- **In Chrome and Edge, when you open Stash with HTTPS or on `localhost`,** the browser asks once if the page may manage
  windows. If you allow it, the page goes full screen and the second window opens on the other monitor. Click its button to
  fill that screen too.
- **Otherwise** the second window opens small. Drag it to the other monitor and click its button, then press F in the first.
- If nothing opens, your browser blocked the window. Allow pop-ups for Stash and press W.

## How it cuts

- Scenes are in random order and start at a random moment, past the intro. You see every scene before one returns.
- A scene that has had the big picture is swapped for a new one. The small ones stay until it's their turn.
- The next one is picked from those that have waited longest, so the order varies.
- While a scene loads, its preview plays, without sound. If Stash hasn't generated one, you see its cover instead. If you
  pick a picture that's still loading, it becomes the big one as soon as it's ready.
- It only cuts to a picture that's already playing. If none is ready yet, the big one stays a little longer.
- Any cut, yours or its own, also ends a hold.

## Good to know

- **Four videos at once is heavy** on the server, the network and the browser. Use two if they stutter.
- **Videos your browser can't play are transcoded live** by Stash, at up to 720p where it offers that. To spare the server it
  transcodes one at a time and passes over the others, unless it can't find enough scenes that play directly.
- **It pauses when the page is out of sight**, for example in another tab.
- **Nothing is saved in Stash.** Play counts and resume times don't change. Your choices are kept in the browser.
- **Browsers may block sound** until you click. It then starts muted with a **Turn on sound** button.

It doesn't need the stash_collector server.

Tested in Chromium with Stash v0.32.0, v0.32.1 and development build v0.32.1-54-gf76747a6b. Safari and Firefox are untested.
