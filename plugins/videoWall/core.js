// The parts with no page or network access: which scene comes next, where it starts, and who gets the big picture.
(function () {
  "use strict";

  // Goes through the scenes in random order, and all of them before one returns.
  // scenes: [{ id, duration }]
  function createPicker(scenes, random = Math.random) {
    let all = [...scenes];
    let queue = [];

    function refill() {
      queue = [...all];
      for (let i = queue.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [queue[i], queue[j]] = [queue[j], queue[i]];
      }
    }

    return {
      // onWall: the IDs to avoid, and last: the one that just left. They're only used when there's nothing else.
      // Returns null when there are no scenes left.
      next(onWall = new Set(), last = null) {
        if (!all.length) return null;
        const find = () => queue.findIndex((s) => !onWall.has(s.id) && s.id !== last);
        let index = find();
        if (index < 0) {
          refill();
          index = find();
        }
        if (index < 0) index = queue.findIndex((s) => !onWall.has(s.id));
        return queue.splice(Math.max(0, index), 1)[0];
      },
      // Never return this one again.
      drop(id) {
        all = all.filter((s) => s.id !== id);
        queue = queue.filter((s) => s.id !== id);
      },
    };
  }

  // A random moment to start at: past the intro, and with a few minutes left where the scene is long enough.
  function startAt(duration, random = Math.random) {
    const latest = Math.max(0, Math.min(duration * 0.85, duration - 180));
    const earliest = Math.min(duration * 0.1, latest);
    return earliest + random() * (latest - earliest);
  }

  // Who gets the big picture next: one of those that have waited longest, but not in a fixed order.
  // waiting: [{ index, since }], the small pictures that are playing. Returns an index, or -1 if there are none.
  function pickTurn(waiting, random = Math.random) {
    if (!waiting.length) return -1;
    const sorted = [...waiting].sort((a, b) => a.since - b.since);
    const choices = Math.max(1, sorted.length - 1); // Not the newest, which has only just come on.
    return sorted[Math.floor(random() * choices)].index;
  }

  // Places a number of 16:9 pictures as large as they fit in the given area, in rows from the top and centred.
  function arrange(count, width, height) {
    let best = { size: 0 };
    for (let columns = 1; columns <= count; columns++) {
      const rows = Math.ceil(count / columns);
      const size = Math.min(width / columns, ((height / rows) * 16) / 9);
      if (size > best.size) best = { size, columns, rows };
    }
    const { size, columns, rows } = best;
    const tall = (size * 9) / 16;
    return Array.from({ length: count }, (_, i) => {
      const row = Math.floor(i / columns);
      const inRow = Math.min(columns, count - row * columns);
      return {
        x: (width - inRow * size) / 2 + (i % columns) * size,
        y: (height - rows * tall) / 2 + row * tall,
        width: size,
        height: tall,
      };
    });
  }

  // The order to try a scene's streams in. live: Stash transcodes it while it plays, which is heavy on the server.
  // Most live transcodes can't be seeked, so they start at an offset instead.
  function pickStreams(streams, safari) {
    const path = (s) => new URL(s.url, "http://localhost").pathname;
    const transcode = (ext) => {
      const all = streams.filter((s) => path(s).endsWith(ext));
      // Several play at once, so this takes less than full HD where Stash offers it.
      return all.find((s) => /[?&]resolution=STANDARD_HD\b/.test(s.url)) || all[0];
    };
    const direct = streams.find((s) => path(s).endsWith("/stream"));
    const live = (s, seekable) => s && { url: s.url, seekable, live: true };
    // Safari only plays live transcodes as HLS, and no other browser needs it.
    const rest = safari
      ? [live(transcode(".m3u8"), true)]
      : [".mkv", ".mp4", ".webm"].map((ext) => live(transcode(ext), false));
    return [direct && { url: direct.url, seekable: true, live: false }, ...rest].filter(Boolean);
  }

  window.VideoWallCore = { createPicker, startAt, pickTurn, arrange, pickStreams };
})();
